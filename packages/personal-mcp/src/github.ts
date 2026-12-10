import type { GitHubUser } from "./tool.js";

const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";

/** Signing in with GitHub failed. */
export class GitHubSignInError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitHubSignInError";
	}
}

/**
 * URL of GitHub's sign-in page. No scopes are requested:
 * the server only needs the public profile of the account that signs in.
 */
export function githubAuthorizeUrl(params: {
	clientId: string;
	redirectUri: string;
	state: string;
	codeChallenge: string;
}): string {
	const url = new URL(AUTHORIZE_URL);
	url.searchParams.set("client_id", params.clientId);
	url.searchParams.set("redirect_uri", params.redirectUri);
	url.searchParams.set("state", params.state);
	url.searchParams.set("code_challenge", params.codeChallenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("allow_signup", "false");
	return url.href;
}

/** Exchanges GitHub's authorization code for an access token. */
export async function exchangeGithubCode(params: {
	clientId: string;
	clientSecret: string;
	code: string;
	codeVerifier: string;
	redirectUri: string;
}): Promise<string> {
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
	const body = (await response.json().catch(() => null)) as { access_token?: unknown; error?: unknown } | null;
	if (!response.ok || typeof body?.access_token !== "string") {
		console.error("GitHub token exchange failed:", response.status, body?.error);
		throw new GitHubSignInError("Signing in with GitHub failed.");
	}
	return body.access_token;
}

/** Reads the account the access token belongs to. */
export async function fetchGithubUser(accessToken: string): Promise<GitHubUser> {
	const response = await fetch(USER_URL, {
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${accessToken}`,
			"User-Agent": "personal-mcp",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	const user = (await response.json().catch(() => null)) as { login?: unknown; name?: unknown } | null;
	if (!response.ok || typeof user?.login !== "string" || user.login === "") {
		console.error("GitHub user lookup failed:", response.status);
		throw new GitHubSignInError("Reading the GitHub account failed.");
	}
	return {
		login: user.login,
		name: typeof user.name === "string" && user.name !== "" ? user.name : user.login,
	};
}

/** Random PKCE verifier and its S256 challenge. */
export async function createPkce(): Promise<{ verifier: string; challenge: string }> {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const verifier = base64Url(bytes);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

function base64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}
