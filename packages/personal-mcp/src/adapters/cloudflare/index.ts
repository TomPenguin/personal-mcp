import OAuthProvider from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { type PersonalMcpConfig, resolveConfig } from "../../config";
import { isAllowedLogin } from "../../core/allowlist";
import { createAuthApp } from "../../core/auth-app";
import { ServerMisconfiguredError } from "../../errors";
import type { AuthenticatedUser, ToolContext } from "../../types";
import type { AuthSecrets, StateStore } from "../types";

/** Bindings, variables and secrets the Worker needs. */
export interface PersonalMcpEnv {
	/** KV namespace for OAuth clients, grants, tokens and state. */
	OAUTH_KV: KVNamespace;
	/** Durable Object namespace that holds MCP sessions. */
	MCP_OBJECT: DurableObjectNamespace;
	GITHUB_CLIENT_ID?: string;
	GITHUB_CLIENT_SECRET?: string;
	/** Random string of at least 32 characters, e.g. `openssl rand -hex 32`. */
	COOKIE_ENCRYPTION_KEY?: string;
	/** Public URL of the MCP endpoint. Defaults to `<request origin>/mcp`. */
	MCP_RESOURCE?: string;
}

/** Durable Object class that hosts MCP sessions. */
export type PersonalMcpAgentClass<Env extends PersonalMcpEnv> = new (
	ctx: DurableObjectState,
	env: Env,
) => McpAgent<Env, Record<string, never>, AuthenticatedUser>;

export interface PersonalMcp<Env extends PersonalMcpEnv> {
	/** Use as the Worker's default export. */
	worker: { fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> };
	/** Export from the Worker entry point under the class name set in wrangler.jsonc. */
	McpAgent: PersonalMcpAgentClass<Env>;
}

const MCP_PATH = "/mcp";
const MIN_COOKIE_KEY_LENGTH = 32;

function kvStateStore(kv: KVNamespace): StateStore {
	return {
		put: (key, value, ttlSeconds) => kv.put(key, value, { expirationTtl: ttlSeconds }),
		get: (key) => kv.get(key),
		delete: (key) => kv.delete(key),
	};
}

function readSecrets(env: PersonalMcpEnv): AuthSecrets {
	const missing = (["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "COOKIE_ENCRYPTION_KEY"] as const).filter(
		(name) => !env[name],
	);
	if (missing.length > 0) {
		throw new ServerMisconfiguredError(`Missing secret(s): ${missing.join(", ")}`);
	}
	if ((env.COOKIE_ENCRYPTION_KEY as string).length < MIN_COOKIE_KEY_LENGTH) {
		throw new ServerMisconfiguredError(
			`COOKIE_ENCRYPTION_KEY must be at least ${MIN_COOKIE_KEY_LENGTH} characters`,
		);
	}
	return {
		githubClientId: env.GITHUB_CLIENT_ID as string,
		githubClientSecret: env.GITHUB_CLIENT_SECRET as string,
		cookieEncryptionKey: env.COOKIE_ENCRYPTION_KEY as string,
	};
}

/**
 * Builds a Cloudflare Worker that serves an MCP server at `/mcp`,
 * protected by OAuth 2.1 (with dynamic client registration), GitHub sign-in and an allowlist.
 *
 * Throws `PersonalMcpConfigError` at startup when the configuration is invalid,
 * for example when the allowlist is empty.
 */
export function createPersonalMcp<Env extends PersonalMcpEnv = PersonalMcpEnv>(
	config: PersonalMcpConfig<Env>,
): PersonalMcp<Env> {
	const resolved = resolveConfig(config);

	class PersonalMcpAgent extends McpAgent<Env, Record<string, never>, AuthenticatedUser> {
		server = new McpServer({ name: resolved.name, version: resolved.version });

		async init() {
			const agent = this;
			const context: ToolContext<Env> = {
				get user() {
					if (!agent.props) {
						throw new Error("No signed-in user for this session");
					}
					return agent.props;
				},
				get env() {
					return agent.env;
				},
			};
			for (const register of resolved.tools) {
				register(this.server, context);
			}
		}
	}

	const mcpHandler = PersonalMcpAgent.serve(MCP_PATH, { binding: "MCP_OBJECT" });

	// Checked on every request too, so removing someone from the allowlist
	// takes effect on redeploy even if they still hold a valid token.
	const apiHandler = {
		fetch(request: Request, env: Env, ctx: ExecutionContext) {
			const login = (ctx as ExecutionContext & { props?: Partial<AuthenticatedUser> }).props?.login;
			if (!isAllowedLogin(login, resolved.allowlist)) {
				return Response.json(
					{ error: "access_denied", error_description: "This account is not allowed" },
					{ status: 403 },
				);
			}
			return mcpHandler.fetch(request, env, ctx);
		},
	};

	const authApp = createAuthApp<Env & { OAUTH_PROVIDER: OAuthHelpers }>({
		server: { name: resolved.name, description: resolved.description },
		allowlist: resolved.allowlist,
		githubScopes: resolved.githubScopes,
		runtime: (env) => ({
			oauth: env.OAUTH_PROVIDER,
			store: kvStateStore(env.OAUTH_KV),
			secrets: readSecrets(env),
		}),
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
				resourceMetadata: { resource },
			});
			providers.set(resource, provider);
		}
		return provider;
	}

	const worker = {
		fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
			const resource = env.MCP_RESOURCE || new URL(MCP_PATH, request.url).href;
			return providerFor(resource).fetch(request, env, ctx);
		},
	} satisfies ExportedHandler<Env>;

	return { worker, McpAgent: PersonalMcpAgent };
}
