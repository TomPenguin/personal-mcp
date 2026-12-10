import { createMcpHandler } from "agents/mcp/server";
import { ADMIN_MCP_PATH, adminTools } from "./admin.js";
import { type ApiKeyStore, apiKeyStoreFor } from "./api-keys.js";
import { approvalStoreFor } from "./approval.js";
import { callLogFor, monitorToolCalls } from "./calls.js";
import { type ClientDirectory } from "./clients.js";
import { type ResolvedConfig } from "./config.js";
import { confirmCalls } from "./confirm.js";
import { type Effects } from "./effects.js";
import { type RateLimiter } from "./rate-limit.js";
import { buildServer, type AnyToolDefinition, type ToolContext } from "./tool.js";

/** Path of the MCP endpoint. */
export const MCP_PATH = "/mcp";

/** One authenticated MCP request. */
export interface McpRequest<Env> {
	readonly request: Request;
	readonly env: Env;
	readonly ctx: ExecutionContext;
	readonly config: ResolvedConfig<Env>;
	readonly context: ToolContext<Env>;
	/** The OAuth client making the request. */
	readonly clientId: string;
	readonly clients: ClientDirectory;
	readonly effects: Effects;
	/** The key that signs approval requests for tools that need a person's approval. */
	readonly signingKey: string;
	/** The origin of the approval page that approval links point to, for example `https://mcp.example.com`. */
	readonly origin: string;
	/** Whether tool calls that need approval must use the approval page, even when the client can ask. */
	readonly linksOnly?: boolean;
	/** Extra values for the MCP handler's auth context. */
	readonly props?: Readonly<Record<string, unknown>>;
}

const apiKeyAdmin = (store: ApiKeyStore | undefined, effects: Effects) => (store ? { store, effects } : undefined);

const notFound = () => new Response("404 Not Found", { status: 404 });

/**
 * Serves the MCP endpoint at `/mcp` with your tools, or the admin endpoint at `/mcp/admin`
 * with the built-in admin tools. Every tool call is rate limited and recorded, and tools that
 * require approval run only after a person approves them.
 */
export function serveMcp<Env>(options: McpRequest<Env>): Promise<Response> {
	const { request, env, ctx, config, context, effects } = options;
	const path = new URL(request.url).pathname;
	const isAdmin = path === ADMIN_MCP_PATH;
	if ((isAdmin && !config.adminMcp) || (!isAdmin && path !== MCP_PATH)) {
		return Promise.resolve(notFound());
	}
	const calls = callLogFor(env, effects.now);
	const limiter = (env as { readonly TOOL_CALL_LIMITER?: RateLimiter }).TOOL_CALL_LIMITER;
	const invoke = monitorToolCalls({
		login: context.user.login,
		clientId: options.clientId,
		log: calls,
		limiter,
		settings: config.rateLimit,
		now: effects.now,
		waitUntil: (promise) => {
			ctx.waitUntil(promise);
		},
		logger: effects.log,
	});
	const tools: readonly AnyToolDefinition<Env>[] = isAdmin
		? adminTools({
				clients: options.clients,
				apiKeys: config.apiKeys ? apiKeyAdmin(apiKeyStoreFor(env), effects) : undefined,
				calls,
				rateLimit: { settings: config.rateLimit, enforced: limiter !== undefined },
				currentClientId: options.clientId,
			})
		: config.tools;
	const store = approvalStoreFor(env, effects.now);
	const links = store && { store, origin: options.origin, clientId: options.clientId };
	const handler = createMcpHandler(
		() =>
			buildServer({
				name: isAdmin ? `${config.name} admin` : config.name,
				version: config.version,
				tools,
				context,
				invoke,
				confirm: confirmCalls({ key: options.signingKey, effects, links, linksOnly: options.linksOnly }),
			}),
		{ route: isAdmin ? ADMIN_MCP_PATH : MCP_PATH, authContext: { props: { ...context.user, ...options.props } } },
	);
	return handler(request, env, ctx);
}
