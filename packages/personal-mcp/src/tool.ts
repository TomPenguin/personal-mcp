import {
	type CallToolResult,
	type InputRequiredResult,
	McpServer,
	type ServerContext,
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
	/**
	 * Returns a link to one of your routes that identifies the signed-in user to it.
	 * The link is valid for 10 minutes and only for that path.
	 */
	readonly link: (path: string, params?: Readonly<Record<string, string>>) => Promise<string>;
}

/**
 * What a tool returns. A string becomes a text result, a `CallToolResult` is sent as is,
 * and any other value is sent as JSON text.
 */
export type ToolOutput = string | CallToolResult | Record<string, unknown> | unknown[];

type ToolInput<Input> = Input extends StandardSchemaWithJSON ? StandardSchemaWithJSON.InferOutput<Input> : undefined;

/**
 * What a tool does to the data it reaches.
 *
 * - `"read"`: only reads. It changes nothing.
 * - `"write"`: creates or changes data, and the change can be undone or repeated safely.
 * - `"destructive"`: deletes or overwrites data, sends something, or does anything else that cannot be undone.
 *
 * MCP clients use this to ask the user before a tool changes or deletes something.
 * Choose it by what the tool really does. It is a hint to the client, not a permission:
 * to keep a tool read-only, give it credentials that can only read.
 */
export type ToolEffect = "read" | "write" | "destructive";

/**
 * Further hints for MCP clients. Each is optional.
 * Whether the tool reads, writes or destroys comes from `effect` and cannot be set here.
 */
export interface ToolHints {
	/** `true` when calling the tool again with the same input has no further effect. Default: `false`. */
	readonly idempotentHint?: boolean;
	/** `true` when the tool reaches services outside this server, such as a web API. Default: `true`. */
	readonly openWorldHint?: boolean;
}

/** Returns the text a person reads before approving a call. Receives the validated input and the context. */
export type ConfirmationText<Env = Cloudflare.Env, Input extends StandardSchemaWithJSON | undefined = undefined> = {
	// Method syntax keeps tools with specific inputs assignable to `AnyToolDefinition`.
	text(input: ToolInput<Input>, context: ToolContext<Env>): string | Promise<string>;
}["text"];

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
	/**
	 * Required. Whether the tool only reads (`"read"`), changes data (`"write"`) or does something that
	 * cannot be undone (`"destructive"`). Sent to MCP clients as tool annotations.
	 */
	effect: ToolEffect;
	/** Optional hints for MCP clients, such as `{ idempotentHint: true }`. */
	annotations?: ToolHints;
	/**
	 * Whether a person must approve each call before `run` starts.
	 *
	 * - A function: asks for approval and shows the text it returns, for example
	 *   `({ id }) => \`Delete note ${id}? This cannot be undone.\``. It receives the validated input and the context.
	 * - `true`: asks for approval with a generic text that names the tool.
	 * - `false`: never asks.
	 *
	 * Default: asked for `"destructive"` tools, not asked for `"read"` and `"write"` tools.
	 *
	 * The server asks the person through the MCP client (MCP elicitation), so the model and the
	 * client's auto-approve settings cannot answer for them. The tool runs only when the person approves.
	 * When they decline, the result says that nothing was done. When the client cannot ask
	 * (it does not support elicitation), the tool does not run: the result holds an approval link
	 * for the person to open in their browser, signed in with the same GitHub account. Once they
	 * approve, the same call with the same input runs once.
	 */
	confirm?: boolean | ConfirmationText<Env, Input>;
	/** Runs the tool. Input has already been validated against `input`. */
	run(input: ToolInput<Input>, context: ToolContext<Env>): ToolOutput | Promise<ToolOutput>;
}

/** A tool definition of any input type. */
export type AnyToolDefinition<Env = Cloudflare.Env> = ToolDefinition<Env, StandardSchemaWithJSON | undefined>;

/**
 * Declares a tool. The input type is inferred from `input`.
 * `env` is typed as `Env` from `cf workers types`; annotate the context as `ToolContext<YourEnv>` to use another type.
 * @example
 * ```ts
 * import { defineTool } from "personal-mcp";
 * import { z } from "zod";
 *
 * export const greet = defineTool({
 *   name: "greet",
 *   description: "Greets someone by name.",
 *   input: z.object({ name: z.string() }),
 *   effect: "read",
 *   run: ({ name }, { user }) => `Hello, ${name}. You are signed in as ${user.login}.`,
 * });
 * ```
 */
export function defineTool<Input extends StandardSchemaWithJSON | undefined = undefined, Env = Cloudflare.Env>(
	definition: ToolDefinition<Env, Input>,
): ToolDefinition<Env, Input> {
	return definition;
}

/**
 * The MCP tool annotations sent in `tools/list`: `readOnlyHint` and `destructiveHint` from `effect`,
 * the optional `annotations`, and `title`.
 */
export function toolAnnotations(tool: {
	readonly title?: string;
	readonly effect: ToolEffect;
	readonly annotations?: ToolHints;
}): ToolAnnotations {
	return {
		...(tool.title !== undefined && { title: tool.title }),
		...tool.annotations,
		readOnlyHint: tool.effect === "read",
		destructiveHint: tool.effect === "destructive",
	};
}

/** Whether a tool returned a ready-made MCP result, which has a `content` array. */
const isCallToolResult = (output: ToolOutput): output is CallToolResult =>
	!Array.isArray(output) && Array.isArray((output as { content?: unknown } | null | undefined)?.content);

/** Turns what a tool returned into the result sent to the MCP client. */
export function toCallToolResult(output: ToolOutput): CallToolResult {
	if (typeof output === "string") {
		return { content: [{ type: "text", text: output }] };
	}
	if (isCallToolResult(output)) {
		return output;
	}
	return { content: [{ type: "text", text: JSON.stringify(output, undefined, 2) }] };
}

/** What the MCP client receives for a tool call: a result, or a request for the person's approval. */
export type ToolCallReply = CallToolResult | InputRequiredResult;

/**
 * Why a tool call stopped before the tool ran.
 *
 * - `"confirmation_requested"`: the server asked the person to approve the call through the MCP client.
 * - `"approval_link_issued"`: the MCP client cannot ask the person, so the server returned an approval link instead.
 * - `"approval_pending"`: the call was repeated before the person answered the approval link.
 * - `"declined"`: the person declined or cancelled, or the approval was invalid or expired.
 * - `"unsupported"`: the MCP client cannot ask the person and the server cannot offer an approval link, so the call was refused.
 */
export type ConfirmationOutcome =
	| "confirmation_requested"
	| "approval_link_issued"
	| "approval_pending"
	| "declined"
	| "unsupported";

/** What one tool call produced, and why it stopped when the tool did not run. */
export interface ToolRun {
	readonly reply: ToolCallReply;
	/** Set when the tool did not run because of the approval step. */
	readonly outcome?: ConfirmationOutcome;
}

/** Runs one tool call: `run` runs the tool. Used to apply limits and record calls around it. */
export type InvokeTool = (
	tool: { readonly name: string; readonly effect: ToolEffect },
	run: () => Promise<ToolRun>,
) => Promise<ToolCallReply>;

const runDirectly: InvokeTool = async (_tool, run) => {
	const { reply } = await run();
	return reply;
};

/** The parts of an MCP request that the approval step reads. */
export interface ConfirmationRequest {
	/** The client capabilities sent with the request, or `undefined` when the client sent none. */
	readonly capabilities: unknown;
	/** The answers the client sent back for earlier input requests, if any. */
	readonly responses: Readonly<Record<string, unknown>> | undefined;
	/** The request state the client sent back, if any. */
	readonly state: unknown;
}

/** Whether a call may run: `ok: true`, or the reply to send instead and why. */
export type ConfirmationCheck =
	| { readonly ok: true }
	| { readonly ok: false; readonly reply: ToolCallReply; readonly outcome: ConfirmationOutcome };

/** Decides whether a call may run, asking the person for approval when the tool requires it. */
export type ConfirmCall<Env> = (
	tool: AnyToolDefinition<Env>,
	input: unknown,
	context: ToolContext<Env>,
	request: ConfirmationRequest,
) => Promise<ConfirmationCheck>;

/** Whether a tool requires a person's approval before it runs: its `confirm` option, or `true` for destructive tools. */
export const requiresConfirmation = (tool: { readonly effect: ToolEffect; readonly confirm?: unknown }): boolean =>
	tool.confirm === undefined ? tool.effect === "destructive" : tool.confirm !== false;

/** The parts of an MCP request that the approval step reads. */
const confirmationRequest = (ctx: ServerContext): ConfirmationRequest => {
	const envelope: Readonly<Record<string, unknown>> = ctx.mcpReq.envelope ?? {};
	return {
		capabilities: envelope["io.modelcontextprotocol/clientCapabilities"],
		responses: ctx.mcpReq.inputResponses,
		state: ctx.mcpReq.requestState(),
	};
};

/** Builds an MCP server with the given tools for one signed-in user. */
export function buildServer<Env>(options: {
	readonly name: string;
	readonly version: string;
	readonly tools: readonly AnyToolDefinition<Env>[];
	readonly context: ToolContext<Env>;
	/** Wraps every tool call. Defaults to running the tool directly. */
	readonly invoke?: InvokeTool;
	/** Asks for the person's approval before tools that require it run. */
	readonly confirm: ConfirmCall<Env>;
}): McpServer {
	const server = new McpServer({ name: options.name, version: options.version });
	const invoke = options.invoke ?? runDirectly;
	const handle = (tool: AnyToolDefinition<Env>, input: unknown, ctx: ServerContext) =>
		invoke(tool, async () => {
			const check = await options.confirm(tool, input, options.context, confirmationRequest(ctx));
			return check.ok ? { reply: toCallToolResult(await tool.run(input, options.context)) } : check;
		});
	// eslint-disable-next-line unicorn/no-for-each -- registering tools is a side effect on the server, and functional/no-loop-statements bans for…of
	options.tools.forEach((tool) => {
		const config = {
			title: tool.title,
			description: tool.description,
			annotations: toolAnnotations(tool),
		};
		if (tool.input) {
			server.registerTool(tool.name, { ...config, inputSchema: tool.input }, (input: unknown, ctx) => handle(tool, input, ctx));
		} else {
			server.registerTool(tool.name, config, (ctx) => handle(tool, undefined, ctx));
		}
	});
	return server;
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, expectTypeOf, it, vi } = import.meta.vitest;
	const { createMcpHandler } = await import("agents/mcp/server");
	const { z } = await import("zod");

	interface TestEnv {
		readonly PREFIX: string;
	}

	/** The part of a JSON-RPC response that the tests read. */
	interface RpcResponse {
		readonly id?: number;
		readonly result?: {
			readonly serverInfo?: unknown;
			readonly tools?: Record<string, unknown>[];
			readonly content?: { readonly type: string; readonly text: string }[];
			readonly isError?: boolean;
		};
		readonly error?: unknown;
	}

	const context: ToolContext<TestEnv> = {
		user: { login: "octocat", name: "The Octocat" },
		env: { PREFIX: ">" },
		link: (path) => Promise.resolve(`https://example.com${path}`),
	};

	/** Sends one JSON-RPC request to a server built from `tools`. */
	async function call<E>(tools: readonly AnyToolDefinition<E>[], method: string, params: unknown): Promise<RpcResponse> {
		const handler = createMcpHandler(() =>
			buildServer({
				name: "Unit MCP",
				version: "1.2.3",
				tools,
				context: context as unknown as ToolContext<E>,
				confirm: () => Promise.resolve({ ok: true }),
			}),
		);
		const response = await handler(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					Host: "localhost",
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "2025-06-18",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
			{},
			{
				waitUntil() {
					// The tests do not wait for background work.
				},
				passThroughOnException() {
					// The tests have no origin to fall back to.
				},
			} as unknown as ExecutionContext,
		);
		const text = await response.text();
		if (!response.headers.get("Content-Type")?.includes("text/event-stream")) {
			return JSON.parse(text) as RpcResponse;
		}
		const messages = text
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)) as RpcResponse);
		return messages.find((message) => message.id === 1) ?? {};
	}

	const echo = defineTool({
		name: "echo",
		title: "Echo",
		description: "Returns the text with the configured prefix.",
		input: z.object({ text: z.string(), times: z.number().int().min(1).default(1) }),
		effect: "read",
		annotations: { idempotentHint: true, openWorldHint: false },
		run: ({ text, times }, { env }: ToolContext<TestEnv>) => `${env.PREFIX}${text.repeat(times)}`,
	});

	const ping = defineTool<undefined, unknown>({
		name: "ping",
		title: "Ping",
		description: "Answers pong.",
		effect: "read",
		annotations: { openWorldHint: false },
		run: () => "pong",
	});

	describe("toCallToolResult", () => {
		it("turns a string into a text result", () => {
			expect(toCallToolResult("hi")).toEqual({ content: [{ type: "text", text: "hi" }] });
		});

		it("passes a CallToolResult through unchanged", () => {
			const result = { content: [{ type: "text" as const, text: "x" }], isError: true };
			expect(toCallToolResult(result)).toBe(result);
		});

		it("sends other values as JSON text", () => {
			expect(toCallToolResult({ a: 1 })).toEqual({ content: [{ type: "text", text: '{\n  "a": 1\n}' }] });
			expect(toCallToolResult([1, 2])).toEqual({ content: [{ type: "text", text: "[\n  1,\n  2\n]" }] });
			expect(toCallToolResult({ content: "not an array" }).content[0]).toMatchObject({ type: "text" });
		});
	});

	describe("toolAnnotations", () => {
		it.each([
			["read", { readOnlyHint: true, destructiveHint: false }],
			["write", { readOnlyHint: false, destructiveHint: false }],
			["destructive", { readOnlyHint: false, destructiveHint: true }],
		] as const)("maps %s to the read-only and destructive hints", (effect, hints) => {
			expect(toolAnnotations({ effect })).toEqual(hints);
		});

		it("adds the title and the optional hints, which cannot override the effect", () => {
			const annotations = { idempotentHint: true, readOnlyHint: true } as ToolHints;
			expect(toolAnnotations({ title: "Delete", effect: "destructive", annotations })).toEqual({
				title: "Delete",
				idempotentHint: true,
				readOnlyHint: false,
				destructiveHint: true,
			});
		});
	});

	describe("defineTool", () => {
		it("returns the definition unchanged", () => {
			const definition = { name: "t", description: "d", effect: "read", run: () => "x" } as const;
			expect(defineTool(definition)).toBe(definition);
		});
	});

	describe("buildServer", () => {
		it("reports its name and version", async () => {
			const message = await call([], "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "unit", version: "1.0.0" },
			});
			expect(message.result?.serverInfo).toMatchObject({ name: "Unit MCP", version: "1.2.3" });
		});

		it("lists every tool with its title, description, input schema and annotations", async () => {
			const message = await call([ping, echo], "tools/list", {});
			const tools = message.result?.tools ?? [];
			expect(tools.map((tool) => tool.name)).toEqual(["ping", "echo"]);
			const listed = tools[1] as { title: string; description: string; inputSchema: { properties: object; required: string[] }; annotations: object };
			expect(listed.title).toBe("Echo");
			expect(listed.description).toBe("Returns the text with the configured prefix.");
			expect(Object.keys(listed.inputSchema.properties)).toEqual(["text", "times"]);
			expect(listed.inputSchema.required).toContain("text");
			expect(listed.annotations).toEqual({
				title: "Echo",
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			});
			expect((tools[0] as { annotations: object }).annotations).toEqual({
				title: "Ping",
				readOnlyHint: true,
				destructiveHint: false,
				openWorldHint: false,
			});
		});

		it("passes validated input and the context to run", async () => {
			const message = await call([echo], "tools/call", { name: "echo", arguments: { text: "ab", times: 2 } });
			expect(message.result?.content).toEqual([{ type: "text", text: ">abab" }]);
		});

		it("applies schema defaults", async () => {
			const message = await call([echo], "tools/call", { name: "echo", arguments: { text: "ab" } });
			expect(message.result?.content?.[0]?.text).toBe(">ab");
		});

		it("calls a tool without input with undefined", async () => {
			const run = vi.fn(() => "done");
			const noInput = defineTool({ name: "no_input", description: "No input.", effect: "write", run });
			const message = await call([noInput], "tools/call", { name: "no_input", arguments: {} });
			expect(message.result?.content?.[0]?.text).toBe("done");
			expect(run).toHaveBeenCalledWith(undefined, context);
		});

		it("requires the effect of every tool", () => {
			// @ts-expect-error A tool without an effect does not type-check.
			defineTool({ name: "t", description: "d", run: () => "x" });
		});

		it("sends an object returned by a tool as JSON text", async () => {
			const user = defineTool<undefined, unknown>({
				name: "user",
				description: "Returns the signed-in user.",
				effect: "read",
				run: (_input, { user: signedIn }) => ({ login: signedIn.login, name: signedIn.name }),
			});
			const message = await call([user], "tools/call", { name: "user", arguments: {} });
			expect(JSON.parse(message.result?.content?.[0]?.text ?? "")).toEqual({ login: "octocat", name: "The Octocat" });
		});

		it("reports invalid input as an error without running the tool", async () => {
			const run = vi.fn(() => "never");
			const strict = defineTool({
				name: "strict",
				description: "Strict.",
				effect: "read",
				input: z.object({ n: z.number() }),
				run,
			});
			const messages = await Promise.all(
				[{}, { n: "1" }].map((args) => call([strict], "tools/call", { name: "strict", arguments: args })),
			);
			expect(messages.map((message) => message.result?.isError ?? Boolean(message.error))).toEqual([true, true]);
			expect(run).not.toHaveBeenCalled();
		});

		it("reports a thrown error as an error result", async () => {
			const failing = defineTool({
				name: "failing",
				description: "Fails.",
				effect: "destructive",
				run: () => Promise.reject(new Error("upstream unavailable")),
			});
			const message = await call([failing], "tools/call", { name: "failing", arguments: {} });
			expect(message.result?.isError).toBe(true);
			expect(message.result?.content?.[0]?.text).toContain("upstream unavailable");
		});
	});

	// Checked by `pnpm typecheck`: wrong types fail the build, and `@ts-expect-error` fails when the error disappears.
	describe("defineTool types", () => {
		it("types the input from the schema after validation, without annotations", () => {
			defineTool({
				name: "typed",
				description: "Typed input.",
				effect: "read",
				input: z.object({
					text: z.string(),
					count: z.number().optional(),
					times: z.number().default(1),
					tags: z.string().transform((value) => value.split(",")),
				}),
				run: (input) => {
					expectTypeOf(input).toEqualTypeOf<{ text: string; count?: number | undefined; times: number; tags: string[] }>();
					// @ts-expect-error The schema has no `missing` field.
					expectTypeOf(input.missing).toBeUnknown();
					return input.text;
				},
			});
		});

		it("passes undefined to tools without input", () => {
			defineTool({
				name: "plain",
				description: "No input.",
				effect: "read",
				run: (input) => {
					expectTypeOf(input).toBeUndefined();
					return "ok";
				},
			});
		});

		it("types env from the Env type argument", () => {
			defineTool<undefined, TestEnv>({
				name: "env",
				description: "Reads env.",
				effect: "read",
				run: (_input, { env, user }) => {
					expectTypeOf(env.PREFIX).toBeString();
					expectTypeOf(user).toEqualTypeOf<GitHubUser>();
					// @ts-expect-error TestEnv has no `MISSING` binding.
					return env.MISSING as string;
				},
			});
		});

		it("rejects an unknown effect and run results of the wrong type", () => {
			// @ts-expect-error `effect` is "read", "write" or "destructive".
			defineTool({ name: "x", description: "x", effect: "delete", run: () => "x" });
			// @ts-expect-error `run` returns text, JSON values or a CallToolResult.
			defineTool({ name: "x", description: "x", effect: "read", run: () => 42 });
		});
	});
}
