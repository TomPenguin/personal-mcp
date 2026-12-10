import { err, ok, type Result } from "./result.js";
import { type RateLimitSettings, validateRateLimit } from "./rate-limit.js";
import { type RouteDefinition, validateRoutes } from "./routes.js";
import { type AnyToolDefinition } from "./tool.js";

/**
 * What `createPersonalMcp` serves: the server's name and its tools, plus optional routes, rate limit and admin tools.
 * `createPersonalMcp` throws a `PersonalMcpConfigError` when a field is missing or invalid.
 */
export interface PersonalMcpConfig<Env = Cloudflare.Env> {
	/** Server name shown to MCP clients and on the approval page. */
	readonly name: string;
	/** Server version reported to MCP clients. Defaults to "0.0.0". */
	readonly version?: string;
	/** One-line description shown on the approval page. */
	readonly description?: string;
	/** Tools exposed by the server. */
	readonly tools: readonly AnyToolDefinition<Env>[];
	/** Your own HTTP routes, for example to connect another service with OAuth. */
	readonly routes?: readonly RouteDefinition<Env>[];
	/**
	 * Tool calls allowed per MCP client and user. Default: 60 per 60 seconds.
	 * Applied by the `TOOL_CALL_LIMITER` Rate Limiting binding; set the same values there.
	 */
	readonly rateLimit?: RateLimitSettings;
	/** Serve the built-in admin tools at `/mcp/admin`. Default: `true`. */
	readonly adminMcp?: boolean;
	/**
	 * Accept personal API keys (`Authorization: Bearer pmk_...`) at `/mcp`, for MCP clients that cannot
	 * sign in with OAuth. Keys are created and revoked with the admin tools. A leaked key gives full
	 * access to your tools as its account until it is revoked or expires. Default: `false`.
	 */
	readonly apiKeys?: boolean;
	/**
	 * OAuth client IDs whose tool calls are always approved on the approval page in the browser,
	 * even when the client can ask the person itself. Calls with an API key are always approved this way.
	 * Default: none.
	 */
	readonly linkApprovalClients?: readonly string[];
}

/** A checked configuration with every default filled in. */
export interface ResolvedConfig<Env = unknown> {
	readonly name: string;
	readonly version: string;
	readonly description: string | undefined;
	readonly tools: readonly AnyToolDefinition<Env>[];
	readonly routes: readonly RouteDefinition<Env>[];
	readonly rateLimit: RateLimitSettings;
	readonly adminMcp: boolean;
	readonly apiKeys: boolean;
	readonly linkApprovalClients: readonly string[];
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

function checkTool(tool: unknown, index: number, tools: readonly unknown[]): string | undefined {
	const candidate = tool as Partial<AnyToolDefinition> | null;
	if (!candidate || typeof candidate !== "object" || typeof candidate.run !== "function") {
		return "Each entry in `tools` must be created with `defineTool`.";
	}
	if (typeof candidate.name !== "string" || !TOOL_NAME.test(candidate.name)) {
		return `Invalid tool name ${JSON.stringify(candidate.name)}. Use 1-128 letters, digits, "_", "-" or ".".`;
	}
	const firstWithName = tools.findIndex((other) => (other as { name?: unknown } | null)?.name === candidate.name);
	return firstWithName < index ? `Two tools are named "${candidate.name}". Tool names must be unique.` : undefined;
}

const isOptionalBoolean = (value: unknown): boolean => value === undefined || typeof value === "boolean";

/** Returns what is wrong with the admin, API key and approval link settings, or `undefined` when they are valid. */
function checkOptions(config: Partial<Record<keyof PersonalMcpConfig, unknown>>): string | undefined {
	if (!isOptionalBoolean(config.adminMcp)) {
		return "`adminMcp` must be true or false.";
	}
	if (!isOptionalBoolean(config.apiKeys)) {
		return "`apiKeys` must be true or false.";
	}
	const clients = config.linkApprovalClients;
	return clients === undefined || (Array.isArray(clients) && clients.every((id) => typeof id === "string"))
		? undefined
		: "`linkApprovalClients` must be an array of OAuth client IDs.";
}

/** Returns what is wrong with the name, tools and admin setting of a configuration, or `undefined` when they are valid. */
function checkFields(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) {
		return "A configuration object is required.";
	}
	const config = input as Partial<Record<keyof PersonalMcpConfig, unknown>>;
	if (typeof config.name !== "string" || config.name.trim() === "") {
		return "`name` is required.";
	}
	if (!Array.isArray(config.tools)) {
		return "`tools` must be an array of tool definitions.";
	}
	const tools: readonly unknown[] = config.tools;
	const toolError = tools.map((tool, index) => checkTool(tool, index, tools)).find((error) => error !== undefined);
	return toolError ?? checkOptions(config);
}

/** Validates the configuration and fills in defaults. */
export function resolveConfig<Env>(config: PersonalMcpConfig<Env>): Result<ResolvedConfig<Env>> {
	const fieldError = checkFields(config);
	if (fieldError !== undefined) {
		return err(fieldError);
	}
	const routes = validateRoutes<Env>(config.routes);
	if (!routes.ok) {
		return routes;
	}
	const rateLimit = validateRateLimit(config.rateLimit);
	if (!rateLimit.ok) {
		return rateLimit;
	}
	return ok({
		name: config.name.trim(),
		version: config.version ?? "0.0.0",
		description: config.description,
		tools: [...config.tools],
		routes: [...routes.value],
		rateLimit: rateLimit.value,
		adminMcp: config.adminMcp ?? true,
		apiKeys: config.apiKeys ?? false,
		linkApprovalClients: [...(config.linkApprovalClients ?? [])],
	});
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { z } = await import("zod");
	const { defineTool } = await import("./tool.js");
	const { whoami } = await import("./tools/whoami.js");

	const resolved = <Env>(config: PersonalMcpConfig<Env>) => {
		const result = resolveConfig(config);
		return result.ok ? result.value : expect.unreachable(result.error);
	};
	const failure = (config: unknown) => {
		const result = resolveConfig(config as PersonalMcpConfig);
		return result.ok ? undefined : result.error;
	};

	describe("resolveConfig", () => {
		it("applies defaults", () => {
			const config = resolved({ name: " My MCP ", tools: [whoami] });
			expect(config.name).toBe("My MCP");
			expect(config.version).toBe("0.0.0");
			expect(config.tools.map((tool) => tool.name)).toEqual(["whoami"]);
			expect(config.rateLimit).toEqual({ limit: 60, period: 60 });
			expect(config.adminMcp).toBe(true);
			expect(config.apiKeys).toBe(false);
			expect(config.linkApprovalClients).toEqual([]);
		});

		it("checks the API key and approval link settings", () => {
			expect(failure({ name: "x", tools: [], apiKeys: "yes" })).toMatch(/`apiKeys`/);
			expect(failure({ name: "x", tools: [], linkApprovalClients: "c" })).toMatch(/`linkApprovalClients`/);
			expect(failure({ name: "x", tools: [], linkApprovalClients: [1] })).toMatch(/`linkApprovalClients`/);
			expect(resolved({ name: "x", tools: [], apiKeys: true, linkApprovalClients: ["c1"] })).toMatchObject({
				apiKeys: true,
				linkApprovalClients: ["c1"],
			});
		});

		it("keeps the given version and description", () => {
			expect(resolved({ name: "x", version: "1.2.3", description: "d", tools: [] })).toMatchObject({
				version: "1.2.3",
				description: "d",
			});
		});

		it("requires a configuration, a name and valid, uniquely named tools", () => {
			expect(failure(undefined)).toMatch(/configuration object/);
			expect(failure({ name: "", tools: [] })).toMatch(/`name`/);
			expect(failure({ name: "x", tools: "nope" })).toMatch(/`tools`/);
			expect(failure({ name: "x", tools: [{ name: "a" }] })).toMatch(/defineTool/);
			expect(failure({ name: "x", tools: [JSON.parse("null")] })).toMatch(/defineTool/);
			const bad = defineTool({ name: "has space", description: "x", effect: "read", run: () => "x" });
			expect(failure({ name: "x", tools: [bad] })).toMatch(/Invalid tool name/);
			expect(failure({ name: "x", tools: [whoami, whoami] })).toMatch(/unique/);
			expect(failure({ name: "x", tools: [], rateLimit: { limit: 0, period: 60 } })).toMatch(/`rateLimit`/);
			expect(failure({ name: "x", tools: [], adminMcp: "no" })).toMatch(/`adminMcp`/);
			expect(resolved({ name: "x", tools: [], adminMcp: false, rateLimit: { limit: 5, period: 10 } })).toMatchObject({
				adminMcp: false,
				rateLimit: { limit: 5, period: 10 },
			});
		});

		it("does not change the given tools array", () => {
			const tools = [whoami];
			expect(resolved({ name: "x", tools }).tools).not.toBe(tools);
		});

		it("infers tool input types from the schema", () => {
			const echo = defineTool({
				name: "echo",
				description: "Echo",
				effect: "read",
				input: z.object({ text: z.string() }),
				run: ({ text }) => text.toUpperCase(),
			});
			expect(resolved({ name: "x", tools: [echo, whoami] }).tools).toHaveLength(2);
		});
	});
}
