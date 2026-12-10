import { normalizeAllowlist } from "./allowlist.js";
import { PersonalMcpConfigError } from "./errors.js";
import type { AnyToolDefinition } from "./tool.js";

export interface PersonalMcpConfig<Env = Cloudflare.Env> {
	/** Server name shown to MCP clients and on the approval page. */
	name: string;
	/** Server version reported to MCP clients. Defaults to "0.0.0". */
	version?: string;
	/** One-line description shown on the approval page. */
	description?: string;
	/** GitHub usernames allowed to connect. Required: the server does not start without at least one. */
	allowlist: readonly string[];
	/** Tools exposed by the server. */
	tools: readonly AnyToolDefinition<Env>[];
}

export interface ResolvedConfig<Env = unknown> {
	name: string;
	version: string;
	description: string | undefined;
	allowlist: readonly string[];
	tools: readonly AnyToolDefinition<Env>[];
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** Validates the configuration. Throws `PersonalMcpConfigError` when it is invalid. */
export function resolveConfig<Env>(config: PersonalMcpConfig<Env>): ResolvedConfig<Env> {
	if (!config || typeof config !== "object") {
		throw new PersonalMcpConfigError("A configuration object is required.");
	}
	if (typeof config.name !== "string" || config.name.trim() === "") {
		throw new PersonalMcpConfigError("`name` is required.");
	}
	const allowlist = normalizeAllowlist(config.allowlist);
	if (!Array.isArray(config.tools)) {
		throw new PersonalMcpConfigError("`tools` must be an array of tool definitions.");
	}
	const names = new Set<string>();
	for (const tool of config.tools) {
		if (!tool || typeof tool !== "object" || typeof tool.run !== "function") {
			throw new PersonalMcpConfigError("Each entry in `tools` must be created with `defineTool`.");
		}
		if (typeof tool.name !== "string" || !TOOL_NAME.test(tool.name)) {
			throw new PersonalMcpConfigError(
				`Invalid tool name ${JSON.stringify(tool.name)}. Use 1-128 letters, digits, "_", "-" or ".".`,
			);
		}
		if (names.has(tool.name)) {
			throw new PersonalMcpConfigError(`Two tools are named "${tool.name}". Tool names must be unique.`);
		}
		names.add(tool.name);
	}
	return {
		name: config.name.trim(),
		version: config.version ?? "0.0.0",
		description: config.description,
		allowlist,
		tools: [...config.tools],
	};
}
