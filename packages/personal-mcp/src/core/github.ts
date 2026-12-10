import type { AuthenticatedUser } from "../types";
import { OAuthError } from "./security";

const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";

export function githubAuthorizeUrl(params: {
	clientId: string;
	redirectUri: string;
	scopes: readonly string[];
	state: string;
}): string {
	const url = new URL(AUTHORIZE_URL);
	url.searchParams.set("client_id", params.clientId);
	url.searchParams.set("redirect_uri", params.redirectUri);
	url.searchParams.set("scope", params.scopes.join(" "));
	url.searchParams.set("state", params.state);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("allow_signup", "false");
	return url.href;
}

/** Exchanges the authorization code for a GitHub access token. */
export async function exchangeGithubCode(params: {
	clientId: string;
	clientSecret: string;
	code: string;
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
			redirect_uri: params.redirectUri,
		}),
	});
	const body = (await response.json().catch(() => null)) as { access_token?: string; error?: string } | null;
	if (!response.ok || !body?.access_token) {
		console.error("GitHub token exchange failed:", response.status, body?.error);
		throw new OAuthError("server_error", "Failed to sign in with GitHub", 502);
	}
	return body.access_token;
}

/** Fetches the signed-in GitHub account. */
export async function fetchGithubUser(accessToken: string): Promise<AuthenticatedUser> {
	const response = await fetch(USER_URL, {
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${accessToken}`,
			"User-Agent": "personal-mcp",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	if (!response.ok) {
		console.error("GitHub user lookup failed:", response.status);
		throw new OAuthError("server_error", "Failed to read the GitHub account", 502);
	}
	const user = (await response.json()) as { login?: unknown; name?: unknown };
	if (typeof user.login !== "string") {
		throw new OAuthError("server_error", "Failed to read the GitHub account", 502);
	}
	return { login: user.login, name: typeof user.name === "string" && user.name ? user.name : user.login };
}
