import { type PersonalMcpConfig, resolveConfig } from "./config.js";
import { runtimeEffects } from "./effects.js";
import { configError } from "./errors.js";
import { findRoute, runRoute } from "./routes.js";
import { emptyClientDirectory } from "./clients.js";
import { serveMcp } from "./serve.js";
import { buildLink } from "./signing.js";
import { type GitHubUser } from "./tool.js";
import { type PersonalMcpWorker } from "./worker.js";

/** Identifies this module in bundles. The production build is checked to contain no copy of it. */
export const DEV_MARKER = "personal-mcp/dev: local development only, never deploy";

/** The account the local server signs in as unless you pass another one. */
export const DEV_USER: GitHubUser = { login: "local-developer", name: "Local developer" };

/** The client ID tool calls are recorded under on the local server. */
export const DEV_CLIENT_ID = "local-development";

/** Signs local links when `COOKIE_ENCRYPTION_KEY` is not set. Only used by the local server. */
const DEV_SIGNING_KEY = "personal-mcp-local-development-signing-key";

/** Options for `createDevMcp`. */
export interface DevMcpOptions {
	/** The account the tools see. Defaults to `DEV_USER`. */
	readonly user?: GitHubUser;
}

/**
 * Builds a Worker for local development that serves the same tools and routes
 * without OAuth, GitHub sign-in or the allowlist. Every request runs as `options.user`.
 *
 * Use it only from a separate entry point that only local development starts.
 * Never import it from the entry point you deploy.
 *
 * Throws `PersonalMcpConfigError` when the configuration is invalid.
 * @example
 * ```ts
 * // src/dev.ts, started with `cf dev --mode local-dev`
 * import { createDevMcp } from "personal-mcp/dev";
 * import { tools } from "./tools/index.js";
 *
 * export default createDevMcp({ name: "my-mcp", tools });
 * ```
 */
export function createDevMcp<Env = Cloudflare.Env>(
	config: PersonalMcpConfig<Env>,
	options: DevMcpOptions = {},
): PersonalMcpWorker<Env> {
	const resolved = resolveConfig(config);
	if (!resolved.ok) {
		// eslint-disable-next-line functional/no-throw-statements -- the public API reports an invalid configuration by throwing PersonalMcpConfigError
		throw configError(resolved.error);
	}
	const user = options.user ?? DEV_USER;
	const { routes } = resolved.value;
	const keyOf = (env: Env): string => {
		const key = (env as { readonly COOKIE_ENCRYPTION_KEY?: string }).COOKIE_ENCRYPTION_KEY;
		return key === undefined || key === "" ? DEV_SIGNING_KEY : key;
	};
	return {
		fetch: (request, env, ctx) => {
			const route = findRoute(routes, request);
			if (route) {
				return runRoute(route, request, env, { key: keyOf(env), effects: runtimeEffects });
			}
			const origin = new URL(request.url).origin;
			const link = (path: string, params?: Readonly<Record<string, string>>) =>
				buildLink(runtimeEffects, { key: keyOf(env), origin, user, path, params });
			return serveMcp({
				request,
				env,
				ctx,
				config: resolved.value,
				context: { user, env, link },
				clientId: DEV_CLIENT_ID,
				clients: emptyClientDirectory,
				effects: runtimeEffects,
				signingKey: keyOf(env),
				props: { note: DEV_MARKER },
			});
		},
	};
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { whoami } = await import("./tools/whoami.js");

	const ignore = (): void => {
		// The local server runs no background work that the tests wait for.
	};
	const ctx = { waitUntil: ignore, passThroughOnException: ignore } as unknown as ExecutionContext;

	interface RpcResult {
		readonly tools: readonly { readonly name: string }[];
		readonly content: readonly { readonly text: string }[];
	}

	const rpc = async (worker: PersonalMcpWorker<object>, method: string, params: unknown) => {
		const response = await worker.fetch(
			new Request("http://localhost:8787/mcp", {
				method: "POST",
				headers: {
					Host: "localhost:8787",
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "2025-06-18",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
			{},
			ctx,
		);
		const text = await response.text();
		const line = text.split("\n").find((candidate) => candidate.startsWith("data:"));
		return { status: response.status, json: JSON.parse(line ? line.slice(5) : text) as { result: RpcResult } };
	};
	const firstText = (response: { readonly json: { readonly result: RpcResult } }): string => response.json.result.content.at(0)?.text ?? "";

	describe("createDevMcp", () => {
		it("serves the tools without signing in, as the local developer", async () => {
			const worker = createDevMcp<object>({ name: "Dev MCP", tools: [whoami] });
			const list = await rpc(worker, "tools/list", {});
			expect(list.status).toBe(200);
			expect(list.json.result.tools.map((tool) => tool.name)).toEqual(["whoami"]);
			const me = await rpc(worker, "tools/call", { name: "whoami", arguments: {} });
			expect(JSON.parse(firstText(me))).toEqual(DEV_USER);
		});

		it("uses the given user", async () => {
			const user = { login: "monalisa", name: "Mona" };
			const worker = createDevMcp<object>({ name: "Dev MCP", tools: [whoami] }, { user });
			const me = await rpc(worker, "tools/call", { name: "whoami", arguments: {} });
			expect(JSON.parse(firstText(me))).toEqual(user);
		});

		it("serves routes to links from tools, signed with the local key", async () => {
			const { defineTool } = await import("./tool.js");
			const { defineRoute } = await import("./routes.js");
			const connect = defineTool({ name: "connect", description: "Link", effect: "read", run: (_input, { link }) => link("/start") });
			const start = defineRoute<object>({ method: "GET", path: "/start", handler: ({ user }) => Response.json(user) });
			const worker = createDevMcp<object>({ name: "Dev MCP", tools: [connect], routes: [start] });
			const result = await rpc(worker, "tools/call", { name: "connect", arguments: {} });
			const link = firstText(result);
			expect(link.startsWith("http://localhost:8787/start?link=")).toBe(true);
			const viaLink = await worker.fetch(new Request(link), {}, ctx);
			expect(await viaLink.json()).toEqual(DEV_USER);
			const withKey = await worker.fetch(new Request(link), { COOKIE_ENCRYPTION_KEY: "another-key" }, ctx);
			expect(withKey.status).toBe(403);
		});

		it("refuses an invalid configuration", () => {
			expect(() => createDevMcp({ name: "", tools: [] })).toThrow(/`name` is required/);
		});
	});
}
