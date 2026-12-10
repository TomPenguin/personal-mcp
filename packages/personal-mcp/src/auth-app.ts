import {
	type AuthRequest,
	AuthorizationError,
	authorizationErrorRedirect,
	CimdFetchError,
	type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { isAllowedLogin } from "./allowlist.js";
import { type Effects } from "./effects.js";
import { createPkce, exchangeGithubCode, fetchGithubUser, githubAuthorizeUrl } from "./github.js";
import { accessDeniedPage, consentPage, errorPage } from "./pages.js";
import { type Result } from "./result.js";
import { type GitHubUser } from "./tool.js";

/** Secrets the sign-in flow needs. */
export interface AuthSecrets {
	readonly githubClientId: string;
	readonly githubClientSecret: string;
	/** Signs the cookie that remembers approved MCP clients. At least 32 characters. */
	readonly cookieEncryptionKey: string;
}

/** What the sign-in flow needs: the server shown on the approval page, the allowlist, the secrets and the side effects. */
export interface AuthAppOptions<Env> {
	readonly server: { readonly name: string; readonly description?: string };
	/** The allowlist for the environment of the current request. */
	readonly allowlist: (env: Env) => readonly string[];
	/** The secrets for the environment of the current request, or why they are missing. */
	readonly secrets: (env: Env) => Result<AuthSecrets>;
	readonly effects: Effects;
}

/** Handles one request to the sign-in flow. `env` carries the helpers the OAuth provider adds. */
export type AuthHandler<Env> = (request: Request, env: Env & { readonly OAUTH_PROVIDER: OAuthHelpers }) => Promise<Response>;

interface Step<Env> {
	readonly request: Request;
	readonly env: Env;
	readonly oauth: OAuthHelpers;
	readonly secrets: AuthSecrets;
}

/** Returns a copy of `headers` with `Location` set to `location`. */
export function withLocation(headers: Headers, location: string): Headers {
	return new Headers([...[...headers].filter(([name]) => name.toLowerCase() !== "location"), ["Location", location]]);
}

const redirect = (headers: Headers, location: string): Response =>
	new Response(undefined, { status: 302, headers: withLocation(headers, location) });

/** Turns an error thrown during the sign-in flow into the page the user sees. */
export function errorResponse(error: unknown, log: Effects["log"]): Response {
	if (error instanceof AuthorizationError) {
		return error.redirectTo ? Response.redirect(error.redirectTo, 302) : errorPage(error.description, 400);
	}
	if (error instanceof CimdFetchError) {
		return errorPage("This app could not be verified.", 400);
	}
	log.error("Unexpected error:", error);
	return errorPage("Something went wrong.", 500);
}

/**
 * The interactive part of the OAuth flow: approval page, GitHub sign-in and allowlist check.
 * A token is issued only after the user approves the client and signs in with an allowed account.
 */
export function createAuthApp<Env>(options: AuthAppOptions<Env>): AuthHandler<Env> {
	const { effects } = options;

	const redirectToGithub = async (step: Step<Env>, authRequest: AuthRequest, headers: Headers) => {
		const pkce = await createPkce(effects);
		const upstream = await step.oauth.beginUpstream(authRequest, { data: { verifier: pkce.verifier }, headers });
		return redirect(
			upstream.headers,
			githubAuthorizeUrl({
				clientId: step.secrets.githubClientId,
				redirectUri: new URL("/callback", step.request.url).href,
				state: upstream.state,
				codeChallenge: pkce.challenge,
			}),
		);
	};

	const showConsent = async (step: Step<Env>) => {
		const { request, oauth, secrets } = step;
		const authRequest = await oauth.parseAuthRequest(request);
		if (await oauth.isConsentRemembered(request, authRequest, { secret: secrets.cookieEncryptionKey })) {
			return redirectToGithub(step, authRequest, new Headers());
		}
		const details = await oauth.describeConsent(authRequest);
		const consent = await oauth.beginConsent(authRequest);
		return consentPage({ server: options.server, details, handle: consent.handle, headers: consent.headers });
	};

	const decideConsent = async (step: Step<Env>) => {
		const { request, oauth, secrets } = step;
		const form = await request.formData();
		const handleValue = form.get("handle");
		const handle = typeof handleValue === "string" ? handleValue : "";
		if (form.get("decision") !== "approve") {
			const denied = await oauth.denyConsent(request, handle);
			return new Response(undefined, { status: 302, headers: denied.headers });
		}
		const approved = await oauth.approveConsent(request, handle, {
			remember: { secret: secrets.cookieEncryptionKey },
		});
		return redirectToGithub(step, approved.request, approved.headers);
	};

	const finishSignIn = async (step: Step<Env>) => {
		const { request, oauth, secrets } = step;
		const { request: authRequest, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
		const query = new URL(request.url).searchParams;
		const code = query.get("code");
		if (!code || query.get("error")) {
			return redirect(headers, authorizationErrorRedirect(authRequest, "access_denied"));
		}

		const accessToken = await exchangeGithubCode(effects.fetch, {
			clientId: secrets.githubClientId,
			clientSecret: secrets.githubClientSecret,
			code,
			codeVerifier: data.verifier,
			redirectUri: new URL("/callback", request.url).href,
		});
		const user = accessToken.ok ? await fetchGithubUser(effects.fetch, accessToken.value) : accessToken;
		if (!user.ok) {
			effects.log.error(user.error.detail);
			return errorPage(user.error.message, 502);
		}

		if (!isAllowedLogin(user.value.login, options.allowlist(step.env))) {
			effects.log.warn(`Denied GitHub account that is not on the allowlist: ${user.value.login}`);
			return accessDeniedPage(user.value.login, headers);
		}

		const { redirectTo } = await oauth.completeAuthorization({
			request: authRequest,
			userId: user.value.login,
			metadata: { label: user.value.name },
			scope: authRequest.scope,
			props: user.value satisfies GitHubUser,
		});
		return redirect(headers, redirectTo);
	};

	const routes: Readonly<Record<string, (step: Step<Env>) => Promise<Response>>> = {
		"GET /authorize": showConsent,
		"POST /authorize": decideConsent,
		"GET /callback": finishSignIn,
	};

	return async (request, env) => {
		const route = routes[`${request.method} ${new URL(request.url).pathname}`];
		if (!route) {
			return new Response("404 Not Found", { status: 404 });
		}
		const secrets = options.secrets(env);
		if (!secrets.ok) {
			effects.log.error(secrets.error);
			return errorPage("The server is not configured correctly. Check its logs.", 500);
		}
		try {
			return await route({ request, env, oauth: env.OAUTH_PROVIDER, secrets: secrets.value });
		} catch (error) {
			return errorResponse(error, effects.log);
		}
	};
}
