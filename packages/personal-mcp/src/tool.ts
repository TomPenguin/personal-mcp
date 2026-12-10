import {
	type CallToolResult,
	McpServer,
	type StandardSchemaWithJSON,
	type ToolAnnotations,
} from "@modelcontextprotocol/server";

/** The GitHub account that signed in. */
export interface GitHubUser {
	/** GitHub username. */
	login: string;
	/** Display name, or the username when none is set. */
	name: string;
}

/** What every tool receives besides its input. */
export interface ToolContext<Env = Cloudflare.Env> {
	/** The signed-in GitHub account. It is always on the allowlist. */
	readonly user: GitHubUser;
	/** The Worker environment: bindings, variables and secrets (for example API keys). */
	readonly env: Env;
}

/**
 * What a tool returns. A string becomes a text result, a `CallToolResult` is sent as is,
 * and any other value is sent as JSON text.
 */
export type ToolOutput = string | CallToolResult | Record<string, unknown> | unknown[];

type ToolInput<Input> = Input extends StandardSchemaWithJSON ? StandardSchemaWithJSON.InferOutput<Input> : undefined;

/** One tool exposed by the MCP server. */
export interface ToolDefinition<Env = Cloudflare.Env, Input extends StandardSchemaWithJSON | undefined = undefined> {
	/** Unique name, for example `search_notes`. */
	name: string;
	/** Short human-readable name. */
	title?: string;
	/** What the tool does. MCP clients show this to the model. */
	description: string;
	/** Schema of the input, for example `z.object({ query: z.string() })`. Omit when the tool takes no input. */
	input?: Input;
	/** Hints for clients, such as `{ readOnlyHint: true }`. */
	annotations?: ToolAnnotations;
	/** Runs the tool. Input has already been validated against `input`. */
	run(input: ToolInput<Input>, context: ToolContext<Env>): ToolOutput | Promise<ToolOutput>;
}

/** A tool definition of any input type. */
export type AnyToolDefinition<Env = Cloudflare.Env> = ToolDefinition<Env, any>;

/**
 * Declares a tool. The input type is inferred from `input`.
 * `env` is typed as `Env` from `wrangler types`; annotate the context as `ToolContext<YourEnv>` to use another type.
 */
export function defineTool<Input extends StandardSchemaWithJSON | undefined = undefined, Env = Cloudflare.Env>(
	definition: ToolDefinition<Env, Input>,
): ToolDefinition<Env, Input> {
	return definition;
}

export function toCallToolResult(output: ToolOutput): CallToolResult {
	if (typeof output === "string") {
		return { content: [{ type: "text", text: output }] };
	}
	if (
		output !== null &&
		typeof output === "object" &&
		!Array.isArray(output) &&
		Array.isArray((output as { content?: unknown }).content)
	) {
		return output as CallToolResult;
	}
	return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] };
}

/** Builds an MCP server with the given tools for one signed-in user. */
export function buildServer<Env>(options: {
	name: string;
	version: string;
	tools: readonly AnyToolDefinition<Env>[];
	context: ToolContext<Env>;
}): McpServer {
	const server = new McpServer({ name: options.name, version: options.version });
	for (const tool of options.tools) {
		const config = {
			title: tool.title,
			description: tool.description,
			annotations: tool.annotations,
		};
		if (tool.input) {
			server.registerTool(tool.name, { ...config, inputSchema: tool.input }, async (input: unknown) =>
				toCallToolResult(await tool.run(input, options.context)),
			);
		} else {
			server.registerTool(tool.name, config, async () =>
				toCallToolResult(await tool.run(undefined, options.context)),
			);
		}
	}
	return server;
}
