import { type Effects, type Fetch } from "./effects.js";
import { err, ok, type Result } from "./result.js";
import { type GitHubUser } from "./tool.js";

const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";

/** A failed call to GitHub: the message for the user and the details for the logs. */
export interface GitHubFailure {
	readonly message: string;
	readonly detail: string;
}

/**
 * URL of GitHub's sign-in page. No scopes are requested:
 * the server only needs the public profile of the account that signs in.
 */
export function githubAuthorizeUrl(params: {
	readonly clientId: string;
	readonly redirectUri: string;
	readonly state: string;
	readonly codeChallenge: string;
}): string {
	const query = new URLSearchParams({
		client_id: params.clientId,
		redirect_uri: params.redirectUri,
		state: params.state,
		code_challenge: params.codeChallenge,
		code_challenge_method: "S256",
		allow_signup: "false",
	});
	return `${AUTHORIZE_URL}?${query.toString()}`;
}

const readJson = async (response: Response): Promise<Record<string, unknown> | undefined> => {
	try {
		const body: unknown = await response.json();
		return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
};

/** Exchanges GitHub's authorization code for an access token. */
export async function exchangeGithubCode(
	fetch: Fetch,
	params: {
		readonly clientId: string;
		readonly clientSecret: string;
		readonly code: string;
		readonly codeVerifier: string;
		readonly redirectUri: string;
	},
): Promise<Result<string, GitHubFailure>> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			client_id: params.clientId,
			client_secret: params.clientSecret,
			code: params.code,
			code_verifier: params.codeVerifier,
			redirect_uri: params.redirectUri,
		}),
	});
	const body = await readJson(response);
	if (response.ok && typeof body?.access_token === "string") {
		return ok(body.access_token);
	}
	const reason = typeof body?.error === "string" ? body.error : "";
	return err({
		message: "Signing in with GitHub failed.",
		detail: `GitHub token exchange failed: ${response.status} ${reason}`.trim(),
	});
}

/** Reads the account the access token belongs to. */
export async function fetchGithubUser(fetch: Fetch, accessToken: string): Promise<Result<GitHubUser, GitHubFailure>> {
	const response = await fetch(USER_URL, {
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${accessToken}`,
			"User-Agent": "personal-mcp",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	const user = await readJson(response);
	if (!response.ok || typeof user?.login !== "string" || user.login === "") {
		return err({
			message: "Reading the GitHub account failed.",
			detail: `GitHub user lookup failed: ${response.status}`,
		});
	}
	return ok({
		login: user.login,
		name: typeof user.name === "string" && user.name !== "" ? user.name : user.login,
	});
}

/** Encodes bytes as unpadded base64url. */
export const base64Url = (bytes: Uint8Array): string =>
	btoa(String.fromCodePoint(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

/** Random PKCE verifier and its S256 challenge. */
export async function createPkce(
	effects: Pick<Effects, "randomBytes" | "sha256">,
): Promise<{ readonly verifier: string; readonly challenge: string }> {
	const verifier = base64Url(effects.randomBytes(32));
	const digest = await effects.sha256(new TextEncoder().encode(verifier));
	return { verifier, challenge: base64Url(digest) };
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");

	/** A fake `fetch` that answers every call with `response` and records the calls. */
	const fakeFetch = (response: Response) => {
		const fetch = vi.fn<Fetch>(() => Promise.resolve(response.clone()));
		return fetch;
	};

	describe("githubAuthorizeUrl", () => {
		it("builds the sign-in URL with PKCE and without scopes", () => {
			const url = new URL(
				githubAuthorizeUrl({
					clientId: "client",
					redirectUri: "https://mcp.example.com/callback",
					state: "state-1",
					codeChallenge: "challenge-1",
				}),
			);
			expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
			expect(Object.fromEntries(url.searchParams)).toEqual({
				client_id: "client",
				redirect_uri: "https://mcp.example.com/callback",
				state: "state-1",
				code_challenge: "challenge-1",
				code_challenge_method: "S256",
				allow_signup: "false",
			});
		});
	});

	describe("exchangeGithubCode", () => {
		const params = {
			clientId: "client",
			clientSecret: "secret",
			code: "code-1",
			codeVerifier: "verifier-1",
			redirectUri: "https://mcp.example.com/callback",
		};

		it("posts the code and verifier and returns the access token", async () => {
			const fetch = fakeFetch(Response.json({ access_token: "token-1" }));
			expect(await exchangeGithubCode(fetch, params)).toEqual({ ok: true, value: "token-1" });
			const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
			expect(url).toBe("https://github.com/login/oauth/access_token");
			expect(init.method).toBe("POST");
			const body = init.body as URLSearchParams;
			expect(Object.fromEntries(body)).toEqual({
				client_id: "client",
				client_secret: "secret",
				code: "code-1",
				code_verifier: "verifier-1",
				redirect_uri: "https://mcp.example.com/callback",
			});
		});

		it("fails when GitHub returns an error", async () => {
			const result = await exchangeGithubCode(fakeFetch(Response.json({ error: "bad_verification_code" })), params);
			expect(result).toEqual({
				ok: false,
				error: {
					message: "Signing in with GitHub failed.",
					detail: "GitHub token exchange failed: 200 bad_verification_code",
				},
			});
		});

		it("fails on a non-JSON or failed response", async () => {
			const result = await exchangeGithubCode(fakeFetch(new Response("oops", { status: 500 })), params);
			expect(result).toMatchObject({ ok: false, error: { detail: "GitHub token exchange failed: 500" } });
			const notObject = await exchangeGithubCode(fakeFetch(Response.json("token")), params);
			expect(notObject.ok).toBe(false);
		});
	});

	describe("fetchGithubUser", () => {
		it("returns the login and name", async () => {
			const fetch = fakeFetch(Response.json({ login: "octocat", name: "The Octocat" }));
			expect(await fetchGithubUser(fetch, "token-1")).toEqual({ ok: true, value: { login: "octocat", name: "The Octocat" } });
			const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
			expect(url).toBe("https://api.github.com/user");
			expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token-1");
		});

		it("uses the login as the name when none is set", async () => {
			const fetch = fakeFetch(new Response('{"login":"octocat","name":null}'));
			expect(await fetchGithubUser(fetch, "token-1")).toEqual({ ok: true, value: { login: "octocat", name: "octocat" } });
		});

		it("fails when the account cannot be read", async () => {
			const unauthorized = fakeFetch(Response.json({ message: "Bad credentials" }, { status: 401 }));
			expect(await fetchGithubUser(unauthorized, "bad")).toEqual({
				ok: false,
				error: { message: "Reading the GitHub account failed.", detail: "GitHub user lookup failed: 401" },
			});
			const withoutLogin = await fetchGithubUser(fakeFetch(Response.json({ name: "No login" })), "token");
			expect(withoutLogin.ok).toBe(false);
		});
	});

	describe("createPkce", () => {
		it("derives the verifier from the random bytes and the challenge from its digest", async () => {
			const effects = {
				randomBytes: (length: number) => new Uint8Array(length).fill(255),
				sha256: (data: Uint8Array) => Promise.resolve(new Uint8Array([data.length, 251, 255])),
			};
			expect(await createPkce(effects)).toEqual({ verifier: `${"_".repeat(42)}8`, challenge: "K_v_" });
		});

		it("returns a random verifier and its S256 challenge", async () => {
			const { verifier, challenge } = await createPkce(runtimeEffects);
			expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
			const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
			expect(challenge).toBe(base64Url(new Uint8Array(digest)));
			const another = await createPkce(runtimeEffects);
			expect(another.verifier).not.toBe(verifier);
		});
	});

	describe("base64Url", () => {
		it("encodes without padding and with URL-safe characters", () => {
			expect(base64Url(new Uint8Array([251, 255]))).toBe("-_8");
			expect(base64Url(new Uint8Array([]))).toBe("");
		});
	});
}
