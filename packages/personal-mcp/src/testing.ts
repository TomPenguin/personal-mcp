import { type CallToolResult, type StandardSchemaWithJSON, type ToolAnnotations } from "@modelcontextprotocol/server";
import { type AnyToolDefinition, type GitHubUser, toCallToolResult, toolAnnotations } from "./tool.js";

/** The account `callTool` signs in as unless you pass another one. */
export const TEST_USER: GitHubUser = { login: "octocat", name: "The Octocat" };

/** Options for `callTool`. */
export interface CallToolOptions<Env> {
	/** The signed-in account the tool sees. Defaults to `TEST_USER`. */
	readonly user?: GitHubUser;
	/** The Worker environment the tool sees, for example fake API keys. Defaults to `{}`. */
	readonly env?: Env;
	/** Base URL of the links the tool creates with `link`. Defaults to `https://localhost:8788`. */
	readonly origin?: string;
}

const errorResult = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

type Validation = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

/** Validates the input against the tool's schema. A tool without a schema receives `undefined`. */
const validateInput = async (schema: StandardSchemaWithJSON | undefined, input: unknown): Promise<Validation> => {
	if (!schema) return { ok: true, value: undefined };
	const result = await schema["~standard"].validate(input);
	return result.issues
		? { ok: false, error: result.issues.map((issue) => issue.message).join("; ") }
		: { ok: true, value: result.value };
};

/**
 * Calls a tool the way the MCP server does, without signing in or starting a Worker.
 *
 * The input is validated against the tool's `input` schema first. Invalid input and errors thrown
 * by the tool come back as a result with `isError: true`, as an MCP client would see them.
 * @example
 * ```ts
 * import { callTool } from "personal-mcp/testing";
 *
 * const result = await callTool(forecast, { city: "Tokyo" }, { env: { WEATHER_API_KEY: "test" } });
 * expect(result.isError).toBeUndefined();
 * ```
 */
export async function callTool<Env>(
	tool: AnyToolDefinition<Env>,
	// eslint-disable-next-line unicorn/prefer-options-parameter -- the public signature is callTool(tool, input, options), and tools without input are called as callTool(tool)
	input?: unknown,
	options: CallToolOptions<Env> = {},
): Promise<CallToolResult> {
	const origin = options.origin ?? "https://localhost:8788";
	const context = {
		user: options.user ?? TEST_USER,
		env: options.env ?? ({} as Env),
		link: (path: string, params?: Readonly<Record<string, string>>) => {
			const query: Record<string, string> = { ...params, link: "test-link" };
			return Promise.resolve(`${new URL(path, origin).href}?${new URLSearchParams(query).toString()}`);
		},
	};
	const validated = await validateInput(tool.input, input);
	if (!validated.ok) {
		return errorResult(`Invalid input for tool ${tool.name}: ${validated.error}`);
	}
	try {
		return toCallToolResult(await tool.run(validated.value, context));
	} catch (error) {
		return errorResult(error instanceof Error ? error.message : String(error));
	}
}

/** How a tool appears to MCP clients in `tools/list`, without its input schema. */
export interface ListedTool {
	readonly name: string;
	readonly title?: string;
	readonly description: string;
	readonly annotations: ToolAnnotations;
}

/**
 * Returns how a tool appears to MCP clients in `tools/list`, including the annotations made from its `effect`.
 * @example
 * ```ts
 * import { listTool } from "personal-mcp/testing";
 *
 * expect(listTool(deleteNote).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
 * ```
 */
export function listTool(tool: AnyToolDefinition<never>): ListedTool {
	return {
		name: tool.name,
		...(tool.title !== undefined && { title: tool.title }),
		description: tool.description,
		annotations: toolAnnotations(tool),
	};
}

/** The text of a tool result, with all text parts joined by newlines. */
export function resultText(result: CallToolResult): string {
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { z } = await import("zod");
	const { defineTool } = await import("./tool.js");
	const { whoami } = await import("./tools/whoami.js");

	interface TestEnv {
		readonly GREETING: string;
	}

	const greet = defineTool({
		name: "greet",
		description: "Greets someone.",
		effect: "read",
		input: z.object({ name: z.string().min(1) }),
		run: ({ name }, { env, user }: { readonly env: TestEnv; readonly user: GitHubUser }) =>
			`${env.GREETING}, ${name}! (from ${user.login})`,
	});

	describe("callTool", () => {
		it("runs the tool as the test user by default", async () => {
			const result = await callTool(whoami);
			expect(JSON.parse(resultText(result))).toEqual(TEST_USER);
		});

		it("passes the given user and env and validated input", async () => {
			const result = await callTool(greet, { name: "Mona" }, {
				user: { login: "monalisa", name: "Mona" },
				env: { GREETING: "Hi" },
			});
			expect(result).toEqual({ content: [{ type: "text", text: "Hi, Mona! (from monalisa)" }] });
		});

		it("returns an error result for invalid input without running the tool", async () => {
			const result = await callTool(greet, { name: "" }, { env: { GREETING: "Hi" } });
			expect(result.isError).toBe(true);
			expect(resultText(result)).toMatch(/^Invalid input for tool greet: /);
		});

		it("returns an error result when the tool throws", async () => {
			const fail = defineTool({
				name: "fail",
				description: "Fails.",
				effect: "write",
				run: () => Promise.reject(new Error("boom")),
			});
			expect(await callTool(fail)).toEqual({ isError: true, content: [{ type: "text", text: "boom" }] });
			const failWithValue = defineTool({
				name: "fail_value",
				description: "Fails with a value.",
				effect: "write",
				// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the test checks how a rejection that is not an Error is reported
				run: () => Promise.reject("plain"),
			});
			expect(resultText(await callTool(failWithValue))).toBe("plain");
		});
	});

	describe("listTool", () => {
		it("shows the annotations clients receive", () => {
			expect(listTool(whoami)).toEqual({
				name: "whoami",
				title: "Who am I",
				description: "Returns the GitHub username and display name of the signed-in user.",
				annotations: { title: "Who am I", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
			});
			expect(listTool(greet)).toEqual({
				name: "greet",
				description: "Greets someone.",
				annotations: { readOnlyHint: true, destructiveHint: false },
			});
		});
	});

	describe("resultText", () => {
		it("joins the text parts and skips others", () => {
			expect(
				resultText({
					content: [
						{ type: "text", text: "a" },
						{ type: "image", data: "", mimeType: "image/png" },
						{ type: "text", text: "b" },
					],
				}),
			).toBe("a\nb");
		});
	});
}
