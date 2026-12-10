import { afterEach, describe, expect, it, vi } from "vitest";
import { createPkce, exchangeGithubCode, fetchGithubUser, GitHubSignInError, githubAuthorizeUrl } from "../src/github.js";

afterEach(() => {
	vi.restoreAllMocks();
});

function mockFetch(response: Response) {
	return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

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
		const spy = mockFetch(Response.json({ access_token: "token-1" }));
		expect(await exchangeGithubCode(params)).toBe("token-1");
		const [url, init] = spy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://github.com/login/oauth/access_token");
		expect(init.method).toBe("POST");
		expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
			client_id: "client",
			client_secret: "secret",
			code: "code-1",
			code_verifier: "verifier-1",
			redirect_uri: "https://mcp.example.com/callback",
		});
	});

	it("throws when GitHub returns an error", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mockFetch(Response.json({ error: "bad_verification_code" }));
		await expect(exchangeGithubCode(params)).rejects.toThrow(GitHubSignInError);
	});

	it("throws on a non-JSON or failed response", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mockFetch(new Response("oops", { status: 500 }));
		await expect(exchangeGithubCode(params)).rejects.toThrow(GitHubSignInError);
	});
});

describe("fetchGithubUser", () => {
	it("returns the login and name", async () => {
		const spy = mockFetch(Response.json({ login: "octocat", name: "The Octocat" }));
		expect(await fetchGithubUser("token-1")).toEqual({ login: "octocat", name: "The Octocat" });
		const [url, init] = spy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://api.github.com/user");
		expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token-1");
	});

	it("uses the login as the name when none is set", async () => {
		mockFetch(Response.json({ login: "octocat", name: null }));
		expect(await fetchGithubUser("token-1")).toEqual({ login: "octocat", name: "octocat" });
	});

	it("throws when the account cannot be read", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		mockFetch(Response.json({ message: "Bad credentials" }, { status: 401 }));
		await expect(fetchGithubUser("bad")).rejects.toThrow(GitHubSignInError);
		mockFetch(Response.json({ name: "No login" }));
		await expect(fetchGithubUser("token")).rejects.toThrow(GitHubSignInError);
	});
});

describe("createPkce", () => {
	it("returns a random verifier and its S256 challenge", async () => {
		const { verifier, challenge } = await createPkce();
		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
		const expected = Buffer.from(digest).toString("base64url");
		expect(challenge).toBe(expected);
		expect((await createPkce()).verifier).not.toBe(verifier);
	});
});
