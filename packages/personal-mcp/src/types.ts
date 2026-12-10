import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** The GitHub account that signed in. Available to every tool. */
export type AuthenticatedUser = {
	login: string;
	name: string;
};

export interface ToolContext<Env = unknown> {
	/** The signed-in GitHub account. */
	readonly user: AuthenticatedUser;
	/** The Worker environment (bindings, variables and secrets). */
	readonly env: Env;
}

/** Registers one or more tools on the MCP server. */
export type ToolRegistrar<Env = unknown> = (server: McpServer, context: ToolContext<Env>) => void;

/** Helper that gives a tool definition full type inference. */
export function defineTool<Env = unknown>(registrar: ToolRegistrar<Env>): ToolRegistrar<Env> {
	return registrar;
}
