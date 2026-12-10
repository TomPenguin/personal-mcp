import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import type { AuthSecrets, StateStore } from "../adapters/types";
import { ServerMisconfiguredError } from "../errors";
import type { AuthenticatedUser } from "../types";
import { isAllowedLogin } from "./allowlist";
import { exchangeGithubCode, fetchGithubUser, githubAuthorizeUrl } from "./github";
import { renderApprovalPage, renderForbiddenPage } from "./html";
import {
	addApprovedClient,
	createOAuthState,
	generateCsrfProtection,
	isClientApproved,
	OAuthError,
	sign,
	validateCsrfToken,
	validateOAuthState,
	verify,
} from "./security";

/** What the auth app needs from the hosting environment for each request. */
export interface AuthRuntime {
	oauth: OAuthHelpers;
	store: StateStore;
	secrets: AuthSecrets;
}

export interface AuthAppOptions<Env> {
	server: { name: string; description?: string };
	allowlist: readonly string[];
	githubScopes: readonly string[];
	runtime: (env: Env) => AuthRuntime;
}

/**
 * The interactive part of the OAuth flow: approval page, GitHub sign-in and allowlist check.
 * Tokens are only issued after the user approves the client and signs in with an allowed account.
 */
export function createAuthApp<Env extends object>(options: AuthAppOptions<Env>) {
	const app = new Hono<{ Bindings: Env }>();

	app.get("/authorize", async (c) => {
		const { oauth, store, secrets } = options.runtime(c.env);
		let oauthReqInfo: AuthRequest;
		try {
			oauthReqInfo = await oauth.parseAuthRequest(c.req.raw);
		} catch (error) {
			console.warn("Rejected authorization request:", error);
			return c.text("Invalid authorization request", 400);
		}
		if (!oauthReqInfo.clientId) {
			return c.text("Invalid authorization request", 400);
		}

		if (await isClientApproved(c.req.raw, oauthReqInfo.clientId, secrets.cookieEncryptionKey)) {
			const { stateToken, setCookie } = await createOAuthState(oauthReqInfo, store);
			return redirectToGithub(c.req.raw, secrets, options.githubScopes, stateToken, [setCookie]);
		}

		const { token: csrfToken, setCookie } = generateCsrfProtection();
		return renderApprovalPage(c.req.raw, {
			client: await oauth.lookupClient(oauthReqInfo.clientId),
			server: options.server,
			state: await sign(JSON.stringify(oauthReqInfo), secrets.cookieEncryptionKey),
			csrfToken,
			setCookie,
		});
	});

	app.post("/authorize", async (c) => {
		const { store, secrets } = options.runtime(c.env);
		const formData = await c.req.raw.formData();
		const { clearCookie: clearCsrfCookie } = validateCsrfToken(formData, c.req.raw);

		const signedState = formData.get("state");
		const payload =
			typeof signedState === "string" ? await verify(signedState, secrets.cookieEncryptionKey) : null;
		if (payload === null) {
			return c.text("Invalid or tampered state", 400);
		}
		const oauthReqInfo = JSON.parse(payload) as AuthRequest;
		if (!oauthReqInfo.clientId) {
			return c.text("Invalid authorization request", 400);
		}

		const approvedCookie = await addApprovedClient(
			c.req.raw,
			oauthReqInfo.clientId,
			secrets.cookieEncryptionKey,
		);
		const { stateToken, setCookie } = await createOAuthState(oauthReqInfo, store);
		return redirectToGithub(c.req.raw, secrets, options.githubScopes, stateToken, [
			clearCsrfCookie,
			approvedCookie,
			setCookie,
		]);
	});

	app.get("/callback", async (c) => {
		const { oauth, store, secrets } = options.runtime(c.env);
		const { oauthReqInfo, clearCookie } = await validateOAuthState(c.req.raw, store);
		const code = c.req.query("code");
		if (!code) {
			return c.text("Missing code", 400);
		}

		const accessToken = await exchangeGithubCode({
			clientId: secrets.githubClientId,
			clientSecret: secrets.githubClientSecret,
			code,
			redirectUri: new URL("/callback", c.req.url).href,
		});
		const user = await fetchGithubUser(accessToken);

		if (!isAllowedLogin(user.login, options.allowlist)) {
			console.warn(`Denied GitHub account not on the allowlist: ${user.login}`);
			return renderForbiddenPage(user.login, clearCookie);
		}

		const { redirectTo } = await oauth.completeAuthorization({
			request: oauthReqInfo,
			userId: user.login,
			metadata: { label: user.name },
			scope: oauthReqInfo.scope,
			props: user satisfies AuthenticatedUser,
		});
		const headers = new Headers({ Location: redirectTo });
		headers.append("Set-Cookie", clearCookie);
		return new Response(null, { status: 302, headers });
	});

	app.onError((error, c) => {
		if (error instanceof OAuthError) {
			return error.toResponse();
		}
		if (error instanceof ServerMisconfiguredError) {
			console.error(error.message);
			return c.text(error.message, 500);
		}
		console.error("Unexpected error:", error);
		return c.text("Internal server error", 500);
	});

	return app;
}

function redirectToGithub(
	request: Request,
	secrets: AuthSecrets,
	scopes: readonly string[],
	stateToken: string,
	cookies: string[],
): Response {
	// Headers.append keeps every Set-Cookie; a plain object would keep only one.
	const headers = new Headers({
		Location: githubAuthorizeUrl({
			clientId: secrets.githubClientId,
			redirectUri: new URL("/callback", request.url).href,
			scopes,
			state: stateToken,
		}),
	});
	for (const value of cookies) headers.append("Set-Cookie", value);
	return new Response(null, { status: 302, headers });
}
