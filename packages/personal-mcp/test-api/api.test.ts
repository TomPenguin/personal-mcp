import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import mcpWorker from "./worker.js";

const ORIGIN = "http://localhost:8788";
const RESOURCE = `${ORIGIN}/mcp`;
const CLIENT_REDIRECT = "http://localhost:9999/callback";

/** Sends a request to the Worker through the runtime without following redirects. */
const worker = {
	fetch: (request: Request): Promise<Response> => exports.default.fetch(new Request(request, { redirect: "manual" })),
};

/** Keeps cookies between requests, like a browser. */
class CookieJar {
	private readonly cookies = new Map<string, string>();
	store(response: Response): void {
		for (const header of response.headers.getSetCookie()) {
			const [pair = "", ...attributes] = header.split(";");
			const index = pair.indexOf("=");
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			if (value === "" || attributes.some((a) => /^\s*max-age=0\b/i.test(a))) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
	}
	header(): string {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	}
}

async function pkcePair() {
	const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	return { verifier, challenge };
}

function mockGithub(login: string) {
	const realFetch = globalThis.fetch;
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.href === "https://github.com/login/oauth/access_token") {
			const body = new URLSearchParams(String(init?.body ?? ""));
			if (body.get("code") !== "github-code" || !body.get("code_verifier")) {
				return Response.json({ error: "bad_verification_code" });
			}
			return Response.json({ access_token: "github-token", token_type: "bearer" });
		}
		if (url.href === "https://api.github.com/user") {
			return Response.json({ login, name: "The Octocat" });
		}
		return realFetch(input, init);
	});
}

async function registerClient(): Promise<string> {
	const response = await worker.fetch(
		new Request(`${ORIGIN}/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "API Test Client",
				redirect_uris: [CLIENT_REDIRECT],
				token_endpoint_auth_method: "none",
			}),
		}),
	);
	expect(response.status).toBe(201);
	const body = (await response.json()) as { client_id: string; redirect_uris: string[] };
	expect(body.redirect_uris).toEqual([CLIENT_REDIRECT]);
	return body.client_id;
}

async function openConsent(clientId: string, jar: CookieJar) {
	const pkce = await pkcePair();
	const url = new URL(`${ORIGIN}/authorize`);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: CLIENT_REDIRECT,
		state: "client-state",
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		resource: RESOURCE,
	}).toString();
	const response = await worker.fetch(new Request(url));
	jar.store(response);
	const html = await response.text();
	const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
	return { response, html, handle, verifier: pkce.verifier };
}

function postDecision(jar: CookieJar, handle: string, decision: "approve" | "deny") {
	return worker.fetch(
		new Request(`${ORIGIN}/authorize`, {
			method: "POST",
			headers: { Cookie: jar.header(), "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ handle, decision }),
		}),
	);
}

/** Runs the sign-in flow up to the response of the GitHub callback. */
async function signIn(login: string) {
	const jar = new CookieJar();
	const clientId = await registerClient();
	const consent = await openConsent(clientId, jar);
	const approve = await postDecision(jar, consent.handle, "approve");
	jar.store(approve);
	const state = new URL(approve.headers.get("Location") ?? "").searchParams.get("state") ?? "";

	const spy = mockGithub(login);
	try {
		const callback = new URL(`${ORIGIN}/callback`);
		callback.search = new URLSearchParams({ code: "github-code", state }).toString();
		const response = await worker.fetch(new Request(callback, { headers: { Cookie: jar.header() } }));
		return { response, clientId, verifier: consent.verifier };
	} finally {
		spy.mockRestore();
	}
}

async function issueToken(login = "octocat"): Promise<string> {
	const { response, clientId, verifier } = await signIn(login);
	expect(response.status).toBe(302);
	const code = new URL(response.headers.get("Location") ?? "").searchParams.get("code") ?? "";
	const token = await worker.fetch(
		new Request(`${ORIGIN}/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: CLIENT_REDIRECT,
				client_id: clientId,
				code_verifier: verifier,
				resource: RESOURCE,
			}),
		}),
	);
	expect(token.status).toBe(200);
	const body = (await token.json()) as { access_token: string; token_type: string };
	expect(body.token_type.toLowerCase()).toBe("bearer");
	return body.access_token;
}

function mcpRequest(token: string, id: number, method: string, params: unknown): Request {
	return new Request(RESOURCE, {
		method: "POST",
		headers: {
			// Real HTTP requests always carry Host; requests sent through the runtime binding do not.
			Host: new URL(ORIGIN).host,
			Authorization: `Bearer ${token}`,
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
}

async function readRpc(response: Response, id: number) {
	const text = await response.text();
	if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
		return text
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)))
			.find((message) => message.id === id);
	}
	return text ? JSON.parse(text) : undefined;
}

async function rpc(token: string, id: number, method: string, params: unknown) {
	const response = await worker.fetch(mcpRequest(token, id, method, params));
	return { status: response.status, body: await readRpc(response, id) };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuth metadata", () => {
	it("publishes the protected resource metadata", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			resource: RESOURCE,
			authorization_servers: [ORIGIN],
			resource_name: "API Test MCP",
		});
	});

	it("publishes the authorization server metadata", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			issuer: ORIGIN,
			authorization_endpoint: `${ORIGIN}/authorize`,
			token_endpoint: `${ORIGIN}/token`,
			registration_endpoint: `${ORIGIN}/register`,
		});
		expect(body.code_challenge_methods_supported).toContain("S256");
	});
});

describe("client registration", () => {
	it("registers a public client", async () => {
		expect(await registerClient()).toMatch(/\S+/);
	});

	it("rejects a registration without redirect URIs", async () => {
		const response = await worker.fetch(
			new Request(`${ORIGIN}/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ client_name: "No redirect" }),
			}),
		);
		expect(response.status).toBe(400);
	});
});

describe("approval page", () => {
	it("shows the client, where access goes, and cannot be framed", async () => {
		const jar = new CookieJar();
		const { response, html, handle } = await openConsent(await registerClient(), jar);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
		expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
		expect(html).toContain("API Test Client");
		expect(html).toContain("API Test MCP");
		expect(html).toContain("app on your computer");
		expect(handle).not.toBe("");
	});

	it("sends the browser to GitHub after approval", async () => {
		const jar = new CookieJar();
		const { handle } = await openConsent(await registerClient(), jar);
		const response = await postDecision(jar, handle, "approve");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe("https://github.com/login/oauth/authorize");
		expect(location.searchParams.get("client_id")).toBe("test-github-client-id");
		expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
		expect(location.searchParams.get("code_challenge_method")).toBe("S256");
		expect(location.searchParams.get("scope")).toBeNull();
	});

	it("returns access_denied to the client when the user denies", async () => {
		const jar = new CookieJar();
		const { handle } = await openConsent(await registerClient(), jar);
		const response = await postDecision(jar, handle, "deny");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("state")).toBe("client-state");
	});

	it("refuses an approval without the browser binding cookie", async () => {
		const { handle } = await openConsent(await registerClient(), new CookieJar());
		const response = await postDecision(new CookieJar(), handle, "approve");
		expect(response.status).toBe(400);
		expect(response.headers.get("Location")).toBeNull();
	});

	it("refuses to reuse an approval", async () => {
		const jar = new CookieJar();
		const { handle } = await openConsent(await registerClient(), jar);
		expect((await postDecision(jar, handle, "approve")).status).toBe(302);
		expect((await postDecision(jar, handle, "approve")).status).toBe(400);
	});
});

describe("GitHub callback", () => {
	it("returns an authorization code to the client for an allowed account", async () => {
		const { response } = await signIn("OctoCat");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
		expect(location.searchParams.get("code")).toBeTruthy();
		expect(location.searchParams.get("state")).toBe("client-state");
	});

	it("denies an account that is not on the allowlist", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { response } = await signIn("intruder");
		expect(response.status).toBe(403);
		expect(response.headers.get("Location")).toBeNull();
		expect(await response.text()).toContain("is not allowed to use this server");
	});

	it("rejects a callback without a valid state", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/callback?code=github-code&state=forged`));
		expect(response.status).toBe(400);
	});
});

describe("token endpoint", () => {
	it("issues an access token for a valid code", async () => {
		expect(await issueToken()).toMatch(/\S+/);
	});

	it("rejects an invalid code", async () => {
		const response = await worker.fetch(
			new Request(`${ORIGIN}/token`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: "invalid",
					redirect_uri: CLIENT_REDIRECT,
					client_id: await registerClient(),
					code_verifier: "x".repeat(43),
				}),
			}),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: "invalid_grant" });
	});
});

describe("MCP endpoint", () => {
	it("answers unauthenticated requests with 401 and a challenge", async () => {
		const response = await worker.fetch(new Request(RESOURCE, { method: "POST" }));
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toContain(
			`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
		);
	});

	it("rejects an unknown token", async () => {
		const response = await worker.fetch(mcpRequest("not-a-token", 1, "tools/list", {}));
		expect(response.status).toBe(401);
	});

	it("serves initialize, tools/list and tools/call to an allowed account", async () => {
		const token = await issueToken();

		const init = await rpc(token, 1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "api-test", version: "1.0.0" },
		});
		expect(init.status, JSON.stringify(init.body)).toBe(200);
		expect(init.body.result.serverInfo.name).toBe("API Test MCP");

		const list = await rpc(token, 2, "tools/list", {});
		const tools = list.body.result.tools as { name: string; inputSchema: { properties?: object } }[];
		expect(tools.map((tool) => tool.name).sort()).toEqual(["greet", "whoami"]);
		expect(tools.find((tool) => tool.name === "greet")?.inputSchema.properties).toHaveProperty("name");

		const me = await rpc(token, 3, "tools/call", { name: "whoami", arguments: {} });
		expect(JSON.parse(me.body.result.content[0].text)).toEqual({ login: "octocat", name: "The Octocat" });

		const hello = await rpc(token, 4, "tools/call", { name: "greet", arguments: { name: "Mona" } });
		expect(hello.body.result.content[0].text).toBe("Hello, Mona! (from octocat)");
	});

	it("reports invalid tool input as an error", async () => {
		const token = await issueToken();
		const missing = await rpc(token, 1, "tools/call", { name: "greet", arguments: {} });
		expect(missing.body.result?.isError ?? Boolean(missing.body.error)).toBe(true);
		const wrongType = await rpc(token, 2, "tools/call", { name: "greet", arguments: { name: 42 } });
		expect(wrongType.body.result?.isError ?? Boolean(wrongType.body.error)).toBe(true);
	});

	it("reports an unknown tool as an error", async () => {
		const token = await issueToken();
		const unknown = await rpc(token, 1, "tools/call", { name: "nope", arguments: {} });
		expect(unknown.body.result?.isError ?? Boolean(unknown.body.error)).toBe(true);
	});

	it("stops serving an account once it is removed from the allowlist", async () => {
		const token = await issueToken();
		const removed = { ...env, ALLOWED_GITHUB_USERS: "monalisa" };
		const response = await mcpWorker.fetch(mcpRequest(token, 1, "tools/list", {}), removed, createExecutionContext());
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ error: "access_denied" });

		const restored = { ...env, ALLOWED_GITHUB_USERS: "OCTOCAT" };
		const again = await mcpWorker.fetch(mcpRequest(token, 2, "tools/list", {}), restored, createExecutionContext());
		expect(again.status).toBe(200);
	});

	it("refuses every request while ALLOWED_GITHUB_USERS is empty", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const token = await issueToken();
		for (const value of ["", " , "]) {
			const broken = { ...env, ALLOWED_GITHUB_USERS: value };
			const mcpResponse = await mcpWorker.fetch(mcpRequest(token, 1, "tools/list", {}), broken, createExecutionContext());
			expect(mcpResponse.status).toBe(500);
			const metadata = await mcpWorker.fetch(
				new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
				broken,
				createExecutionContext(),
			);
			expect(metadata.status).toBe(500);
			expect(await metadata.text()).toContain("ALLOWED_GITHUB_USERS");
		}
	});
});
