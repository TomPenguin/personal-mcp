import {
	type AuthRequest,
	AuthorizationError,
	authorizationErrorRedirect,
	CimdFetchError,
	type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { isAllowedLogin } from "./allowlist.js";
import { ServerMisconfiguredError } from "./errors.js";
import { createPkce, exchangeGithubCode, fetchGithubUser, GitHubSignInError, githubAuthorizeUrl } from "./github.js";
import { accessDeniedPage, consentPage, errorPage } from "./pages.js";
import type { GitHubUser } from "./tool.js";

/** Secrets the sign-in flow needs. */
export interface AuthSecrets {
	githubClientId: string;
	githubClientSecret: string;
	/** Signs the cookie that remembers approved MCP clients. At least 32 characters. */
	cookieEncryptionKey: string;
}

export interface AuthAppOptions<Env> {
	server: { name: string; description?: string };
	/** Reads the allowlist from the environment of the current request. */
	allowlist: (env: Env) => readonly string[];
	secrets: (env: Env) => AuthSecrets;
}

type Bindings<Env> = Env & { OAUTH_PROVIDER: OAuthHelpers };

/**
 * The interactive part of the OAuth flow: approval page, GitHub sign-in and allowlist check.
 * A token is issued only after the user approves the client and signs in with an allowed account.
 */
export function createAuthApp<Env extends object>(options: AuthAppOptions<Env>) {
	const app = new Hono<{ Bindings: Bindings<Env> }>();

	app.get("/authorize", async (c) => {
		const oauth = c.env.OAUTH_PROVIDER;
		const secrets = options.secrets(c.env);
		const authRequest = await oauth.parseAuthRequest(c.req.raw);
		const remember = { secret: secrets.cookieEncryptionKey };
		if (await oauth.isConsentRemembered(c.req.raw, authRequest, remember)) {
			return redirectToGithub(c.req.raw, oauth, secrets, authRequest, new Headers());
		}
		const details = await oauth.describeConsent(authRequest);
		const consent = await oauth.beginConsent(authRequest);
		return consentPage({ server: options.server, details, handle: consent.handle, headers: consent.headers });
	});

	app.post("/authorize", async (c) => {
		const oauth = c.env.OAUTH_PROVIDER;
		const secrets = options.secrets(c.env);
		const form = await c.req.raw.formData();
		const handle = String(form.get("handle") ?? "");
		if (form.get("decision") !== "approve") {
			const denied = await oauth.denyConsent(c.req.raw, handle);
			return new Response(null, { status: 302, headers: denied.headers });
		}
		const approved = await oauth.approveConsent(c.req.raw, handle, {
			remember: { secret: secrets.cookieEncryptionKey },
		});
		return redirectToGithub(c.req.raw, oauth, secrets, approved.request, approved.headers);
	});

	app.get("/callback", async (c) => {
		const oauth = c.env.OAUTH_PROVIDER;
		const secrets = options.secrets(c.env);
		const { request: authRequest, data, headers } = await oauth.finishUpstream<{ verifier: string }>(c.req.raw);
		const code = c.req.query("code");
		if (c.req.query("error") || !code) {
			headers.set("Location", authorizationErrorRedirect(authRequest, "access_denied"));
			return new Response(null, { status: 302, headers });
		}

		const accessToken = await exchangeGithubCode({
			clientId: secrets.githubClientId,
			clientSecret: secrets.githubClientSecret,
			code,
			codeVerifier: data.verifier,
			redirectUri: new URL("/callback", c.req.url).href,
		});
		const user = await fetchGithubUser(accessToken);

		if (!isAllowedLogin(user.login, options.allowlist(c.env))) {
			console.warn(`Denied GitHub account that is not on the allowlist: ${user.login}`);
			return accessDeniedPage(user.login, headers);
		}

		const { redirectTo } = await oauth.completeAuthorization({
			request: authRequest,
			userId: user.login,
			metadata: { label: user.name },
			scope: authRequest.scope,
			props: user satisfies GitHubUser,
		});
		headers.set("Location", redirectTo);
		return new Response(null, { status: 302, headers });
	});

	app.onError((error) => {
		if (error instanceof AuthorizationError) {
			if (error.redirectTo) {
				return Response.redirect(error.redirectTo, 302);
			}
			return errorPage(error.description, 400);
		}
		if (error instanceof CimdFetchError) {
			return errorPage("This app could not be verified.", 400);
		}
		if (error instanceof GitHubSignInError) {
			return errorPage(error.message, 502);
		}
		if (error instanceof ServerMisconfiguredError) {
			console.error(error.message);
			return errorPage("The server is not configured correctly. Check its logs.", 500);
		}
		console.error("Unexpected error:", error);
		return errorPage("Something went wrong.", 500);
	});

	return app;
}

async function redirectToGithub(
	request: Request,
	oauth: OAuthHelpers,
	secrets: AuthSecrets,
	authRequest: AuthRequest,
	headers: Headers,
): Promise<Response> {
	const pkce = await createPkce();
	const upstream = await oauth.beginUpstream(authRequest, { data: { verifier: pkce.verifier }, headers });
	upstream.headers.set(
		"Location",
		githubAuthorizeUrl({
			clientId: secrets.githubClientId,
			redirectUri: new URL("/callback", request.url).href,
			state: upstream.state,
			codeChallenge: pkce.challenge,
		}),
	);
	return new Response(null, { status: 302, headers: upstream.headers });
}
