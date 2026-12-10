import { normalizeAllowlist } from "./core/allowlist";
import { PersonalMcpConfigError } from "./errors";
import type { ToolRegistrar } from "./types";

export interface PersonalMcpConfig<Env = unknown> {
	/** Server name shown to MCP clients and on the approval page. */
	name: string;
	/** Server version reported to MCP clients. Defaults to "0.0.0". */
	version?: string;
	/** One-line description shown on the approval page. */
	description?: string;
	/** GitHub usernames allowed to connect. Required and must not be empty. */
	allowlist: readonly string[];
	/** GitHub OAuth settings. */
	github?: {
		/** OAuth scopes requested from GitHub. Defaults to ["read:user"]. */
		scopes?: readonly string[];
	};
	/** Tools exposed by the server. */
	tools: readonly ToolRegistrar<Env>[];
}

export interface ResolvedConfig<Env = unknown> {
	name: string;
	version: string;
	description: string | undefined;
	allowlist: readonly string[];
	githubScopes: readonly string[];
	tools: readonly ToolRegistrar<Env>[];
}

/** Validates the configuration. Throws `PersonalMcpConfigError` when it is invalid. */
export function resolveConfig<Env>(config: PersonalMcpConfig<Env>): ResolvedConfig<Env> {
	if (!config || typeof config !== "object") {
		throw new PersonalMcpConfigError("A configuration object is required.");
	}
	if (typeof config.name !== "string" || config.name.trim() === "") {
		throw new PersonalMcpConfigError("`name` is required.");
	}
	const allowlist = normalizeAllowlist(config.allowlist);
	if (!Array.isArray(config.tools) || config.tools.some((tool) => typeof tool !== "function")) {
		throw new PersonalMcpConfigError("`tools` must be an array of tool definitions.");
	}
	const githubScopes = config.github?.scopes ?? ["read:user"];
	if (githubScopes.some((scope) => typeof scope !== "string" || scope.trim() === "")) {
		throw new PersonalMcpConfigError("`github.scopes` must be non-empty strings.");
	}
	return {
		name: config.name.trim(),
		version: config.version ?? "0.0.0",
		description: config.description,
		allowlist,
		githubScopes: [...githubScopes],
		tools: [...config.tools],
	};
}
