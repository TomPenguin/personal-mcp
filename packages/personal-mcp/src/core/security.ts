// Adapted from cloudflare/ai demos/remote-mcp-github-oauth (MIT License).
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { StateStore } from "../adapters/types";

const CSRF_COOKIE = "__Host-CSRF_TOKEN";
const CONSENTED_STATE_COOKIE = "__Host-CONSENTED_STATE";
const APPROVED_CLIENTS_COOKIE = "__Host-APPROVED_CLIENTS";
const STATE_KEY_PREFIX = "oauth:state:";
const STATE_TTL_SECONDS = 600;
const APPROVAL_TTL_SECONDS = 30 * 24 * 60 * 60;

/** OAuth 2.1 error that renders as a JSON error response. */
export class OAuthError extends Error {
	constructor(
		public code: string,
		public description: string,
		public statusCode = 400,
	) {
		super(description);
		this.name = "OAuthError";
	}

	toResponse(): Response {
		return Response.json(
			{ error: this.code, error_description: this.description },
			{ status: this.statusCode },
		);
	}
}

function getCookie(request: Request, name: string): string | null {
	const header = request.headers.get("Cookie") ?? "";
	for (const part of header.split(";")) {
		const cookie = part.trim();
		if (cookie.startsWith(`${name}=`)) {
			return cookie.substring(name.length + 1);
		}
	}
	return null;
}

function cookie(name: string, value: string, maxAge: number): string {
	return `${name}=${value}; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
}

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return toHex(new Uint8Array(digest));
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array | null {
	if (!/^(?:[\da-f]{2})+$/i.test(hex)) return null;
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

function importKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ hash: "SHA-256", name: "HMAC" },
		false,
		["sign", "verify"],
	);
}

function encodeBase64(text: string): string {
	return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}

function decodeBase64(base64: string): string | null {
	try {
		return new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
	} catch {
		return null;
	}
}

/** Signs `payload` and returns `<hmac>.<base64 payload>`. */
export async function sign(payload: string, secret: string): Promise<string> {
	const key = await importKey(secret);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
	return `${toHex(new Uint8Array(signature))}.${encodeBase64(payload)}`;
}

/** Verifies a value produced by `sign` and returns the payload, or null. */
export async function verify(signed: string, secret: string): Promise<string | null> {
	const [signatureHex, base64Payload, ...rest] = signed.split(".");
	if (!signatureHex || !base64Payload || rest.length > 0) return null;
	const signature = fromHex(signatureHex);
	const payload = decodeBase64(base64Payload);
	if (!signature || payload === null) return null;
	const key = await importKey(secret);
	const ok = await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(payload));
	return ok ? payload : null;
}

// --- CSRF protection for the approval form (one-time token, RFC 9700) ---

export function generateCsrfProtection(): { token: string; setCookie: string } {
	const token = crypto.randomUUID();
	return { token, setCookie: cookie(CSRF_COOKIE, token, STATE_TTL_SECONDS) };
}

export function validateCsrfToken(formData: FormData, request: Request): { clearCookie: string } {
	const fromForm = formData.get("csrf_token");
	if (typeof fromForm !== "string" || fromForm === "") {
		throw new OAuthError("invalid_request", "Missing CSRF token in form data");
	}
	const fromCookie = getCookie(request, CSRF_COOKIE);
	if (!fromCookie) {
		throw new OAuthError("invalid_request", "Missing CSRF token cookie");
	}
	if (fromForm !== fromCookie) {
		throw new OAuthError("invalid_request", "CSRF token mismatch");
	}
	return { clearCookie: cookie(CSRF_COOKIE, "", 0) };
}

// --- OAuth state: stored server-side and bound to the browser that consented ---

export async function createOAuthState(
	oauthReqInfo: AuthRequest,
	store: StateStore,
): Promise<{ stateToken: string; setCookie: string }> {
	const stateToken = crypto.randomUUID();
	await store.put(`${STATE_KEY_PREFIX}${stateToken}`, JSON.stringify(oauthReqInfo), STATE_TTL_SECONDS);
	const setCookie = cookie(CONSENTED_STATE_COOKIE, await sha256Hex(stateToken), STATE_TTL_SECONDS);
	return { stateToken, setCookie };
}

export async function validateOAuthState(
	request: Request,
	store: StateStore,
): Promise<{ oauthReqInfo: AuthRequest; clearCookie: string }> {
	const stateToken = new URL(request.url).searchParams.get("state");
	if (!stateToken) {
		throw new OAuthError("invalid_request", "Missing state parameter");
	}
	const stored = await store.get(`${STATE_KEY_PREFIX}${stateToken}`);
	if (!stored) {
		throw new OAuthError("invalid_request", "Invalid or expired state");
	}
	const consentedHash = getCookie(request, CONSENTED_STATE_COOKIE);
	if (!consentedHash) {
		throw new OAuthError(
			"invalid_request",
			"Missing session binding cookie - authorization flow must be restarted",
		);
	}
	if ((await sha256Hex(stateToken)) !== consentedHash) {
		throw new OAuthError("invalid_request", "State token does not match this browser session");
	}
	let oauthReqInfo: AuthRequest;
	try {
		oauthReqInfo = JSON.parse(stored) as AuthRequest;
	} catch {
		throw new OAuthError("server_error", "Invalid state data", 500);
	}
	await store.delete(`${STATE_KEY_PREFIX}${stateToken}`);
	return { oauthReqInfo, clearCookie: cookie(CONSENTED_STATE_COOKIE, "", 0) };
}

// --- Clients this browser has already approved (signed cookie) ---

async function getApprovedClients(request: Request, secret: string): Promise<string[]> {
	const value = getCookie(request, APPROVED_CLIENTS_COOKIE);
	if (!value) return [];
	const payload = await verify(value, secret);
	if (payload === null) return [];
	try {
		const parsed: unknown = JSON.parse(payload);
		return Array.isArray(parsed) && parsed.every((id) => typeof id === "string") ? parsed : [];
	} catch {
		return [];
	}
}

export async function isClientApproved(
	request: Request,
	clientId: string,
	secret: string,
): Promise<boolean> {
	return (await getApprovedClients(request, secret)).includes(clientId);
}

export async function addApprovedClient(
	request: Request,
	clientId: string,
	secret: string,
): Promise<string> {
	const clients = new Set(await getApprovedClients(request, secret));
	clients.add(clientId);
	const value = await sign(JSON.stringify([...clients]), secret);
	return cookie(APPROVED_CLIENTS_COOKIE, value, APPROVAL_TTL_SECONDS);
}
