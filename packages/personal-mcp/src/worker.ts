import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { isAllowedLogin } from "./allowlist.js";
import { type AuthSecrets, createAuthApp } from "./auth-app.js";
import { type PersonalMcpConfig, resolveConfig } from "./config.js";
import { ServerMisconfiguredError } from "./errors.js";
import { buildServer, type GitHubUser } from "./tool.js";

/** Bindings, variables and secrets the Worker needs. */
export interface PersonalMcpEnv {
	/** KV namespace for OAuth clients, grants and tokens. */
	OAUTH_KV: KVNamespace;
	/** Client ID of your GitHub OAuth app. */
	GITHUB_CLIENT_ID?: string;
	/** Client secret of your GitHub OAuth app. */
	GITHUB_CLIENT_SECRET?: string;
	/** Random string of at least 32 characters, for example from `openssl rand -hex 32`. */
	COOKIE_ENCRYPTION_KEY?: string;
	/** Public URL of the MCP endpoint. Defaults to `<request origin>/mcp`. */
	MCP_RESOURCE?: string;
}

/** The Worker. Use it as the default export of your entry point. */
export interface PersonalMcpWorker<Env = Cloudflare.Env> {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}

/** Path of the MCP endpoint. */
export const MCP_PATH = "/mcp";
const MIN_COOKIE_KEY_LENGTH = 32;

function readSecrets(env: PersonalMcpEnv): AuthSecrets {
	const missing = (["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "COOKIE_ENCRYPTION_KEY"] as const).filter(
		(name) => !env[name],
	);
	if (missing.length > 0) {
		throw new ServerMisconfiguredError(`Missing secret(s): ${missing.join(", ")}`);
	}
	if ((env.COOKIE_ENCRYPTION_KEY as string).length < MIN_COOKIE_KEY_LENGTH) {
		throw new ServerMisconfiguredError(`COOKIE_ENCRYPTION_KEY must be at least ${MIN_COOKIE_KEY_LENGTH} characters`);
	}
	return {
		githubClientId: env.GITHUB_CLIENT_ID as string,
		githubClientSecret: env.GITHUB_CLIENT_SECRET as string,
		cookieEncryptionKey: env.COOKIE_ENCRYPTION_KEY as string,
	};
}

/**
 * Builds a Cloudflare Worker that serves an MCP server at `/mcp`,
 * protected by OAuth 2.1, GitHub sign-in and an allowlist of GitHub usernames.
 *
 * Throws `PersonalMcpConfigError` when the configuration is invalid,
 * for example when the allowlist is empty, so the Worker does not start.
 */
export function createPersonalMcp<Env = Cloudflare.Env>(
	config: PersonalMcpConfig<Env>,
): PersonalMcpWorker<Env> {
	const resolved = resolveConfig(config);

	const apiHandler = {
		fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
			// Checked on every request, so removing an account from the allowlist
			// takes effect on the next deploy, even for tokens issued earlier.
			const user = (ctx as ExecutionContext & { props?: Partial<GitHubUser> }).props;
			if (!user || !isAllowedLogin(user.login, resolved.allowlist)) {
				return Promise.resolve(
					Response.json(
						{ error: "access_denied", error_description: "This account is not allowed to use this server." },
						{ status: 403 },
					),
				);
			}
			const signedIn: GitHubUser = { login: String(user.login), name: String(user.name ?? user.login) };
			const handler = createMcpHandler(
				() =>
					buildServer({
						name: resolved.name,
						version: resolved.version,
						tools: resolved.tools,
						context: { user: signedIn, env },
					}),
				{ route: MCP_PATH, authContext: { props: { ...signedIn } } },
			);
			return handler(request, env, ctx);
		},
	};

	const authApp = createAuthApp<Env & object>({
		server: { name: resolved.name, description: resolved.description },
		allowlist: resolved.allowlist,
		secrets: (env) => readSecrets(env as unknown as PersonalMcpEnv),
	});

	const providers = new Map<string, OAuthProvider<Env>>();
	function providerFor(resource: string): OAuthProvider<Env> {
		let provider = providers.get(resource);
		if (!provider) {
			provider = new OAuthProvider<Env>({
				apiRoute: MCP_PATH,
				apiHandler,
				defaultHandler: authApp as unknown as ExportedHandler<Env>,
				authorizeEndpoint: "/authorize",
				tokenEndpoint: "/token",
				clientRegistrationEndpoint: "/register",
				clientIdMetadataDocumentEnabled: true,
				resourceMetadata: { resource, resource_name: resolved.name },
			});
			providers.set(resource, provider);
		}
		return provider;
	}

	return {
		fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
			const resource = (env as unknown as PersonalMcpEnv).MCP_RESOURCE || new URL(MCP_PATH, request.url).href;
			return providerFor(resource).fetch(request, env, ctx);
		},
	};
}
