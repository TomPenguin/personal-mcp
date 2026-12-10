import {
	type CallToolResult,
	isInputRequiredResult,
	type StandardSchemaWithJSON,
	type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { decideApproval, memoryApprovalStore } from "./approval.js";
import { CONFIRMATION_KEY, confirmationText, confirmCalls } from "./confirm.js";
import { runtimeEffects } from "./effects.js";
import {
	type AnyToolDefinition,
	type ConfirmationCheck,
	type GitHubUser,
	requiresConfirmation,
	toCallToolResult,
	type ToolContext,
	toolAnnotations,
} from "./tool.js";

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
	/**
	 * How the person answers when the tool asks for approval (see `confirm` in `defineTool`).
	 * Required for tools that ask; ignored for the others.
	 *
	 * Through an MCP client that can ask the person:
	 * - `"accept"`: the person approves, and the tool runs.
	 * - `"decline"` or `"cancel"`: the person declines or closes the question. The tool does not run.
	 *
	 * Through an MCP client that cannot ask, which gets an approval link:
	 * - `"link"`: the person has not answered yet. The result holds the approval link, and the tool does not run.
	 * - `"link-approve"`: the person approves on the approval page, and the repeated call runs the tool.
	 * - `"link-decline"`: the person declines on the approval page. The repeated call does not run the tool.
	 *
	 * - `"unsupported"`: the MCP client cannot ask and the server cannot offer a link. The tool does not run.
	 */
	readonly confirm?: SimulatedAnswer;
}

/** How the person answers an approval question in `callTool`. */
export type SimulatedAnswer = "accept" | "decline" | "cancel" | "link" | "link-approve" | "link-decline" | "unsupported";

/** The MCP client that tool calls in tests come from. */
const TEST_CLIENT_ID = "test-client";

/** Signs approval requests in tests. It is not a secret. */
const TEST_SIGNING_KEY = "personal-mcp-testing-key";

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

const originOf = (options: { readonly origin?: string }): string => options.origin ?? "https://localhost:8788";

/** The context a tool receives in tests. */
const testContext = <Env>(options: CallToolOptions<Env>): ToolContext<Env> => {
	const origin = originOf(options);
	return {
		user: options.user ?? TEST_USER,
		env: options.env ?? ({} as Env),
		link: (path: string, params?: Readonly<Record<string, string>>) => {
			const query: Record<string, string> = { ...params, link: "test-link" };
			return Promise.resolve(`${new URL(path, origin).href}?${new URLSearchParams(query).toString()}`);
		},
	};
};

const answerFor = (answer: SimulatedAnswer) =>
	answer === "accept" ? { action: "accept", content: { approve: true } } : { action: answer };

/** The `request` value of the approval link in a tool result. */
const linkRequestIn = (result: CallToolResult): string => {
	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	const url = /https?:\/\/\S+\/approve\?\S+/.exec(text)?.[0];
	return url === undefined ? "" : (new URL(url).searchParams.get("request") ?? "");
};

const replyOf = (check: ConfirmationCheck): CallToolResult | undefined =>
	check.ok || isInputRequiredResult(check.reply) ? undefined : check.reply;

/**
 * Runs the approval step for a client that cannot ask, as the server does: the first call returns
 * an approval link, the person answers it on the approval page, and the call is repeated.
 * Returns `undefined` when the tool may run, or the result the client receives instead.
 */
async function simulateLinkApproval<Env>(
	call: { readonly tool: AnyToolDefinition<Env>; readonly input: unknown; readonly context: ToolContext<Env> },
	answer: "link" | "link-approve" | "link-decline",
	origin: string,
): Promise<CallToolResult | undefined> {
	const { tool, input, context } = call;
	const store = memoryApprovalStore();
	const confirm = confirmCalls<Env>({ key: TEST_SIGNING_KEY, effects: runtimeEffects, links: { store, origin, clientId: TEST_CLIENT_ID } });
	const request = { capabilities: {}, responses: undefined, state: undefined };
	const issued = replyOf(await confirm(tool, input, context, request));
	if (issued === undefined || answer === "link") {
		return issued;
	}
	const lookup = { store, effects: runtimeEffects, key: TEST_SIGNING_KEY, token: linkRequestIn(issued), login: context.user.login };
	await decideApproval(lookup, answer === "link-approve" ? "approved" : "declined");
	return replyOf(await confirm(tool, input, context, request));
}

const isLinkAnswer = (answer: SimulatedAnswer): answer is "link" | "link-approve" | "link-decline" => answer.startsWith("link");

/**
 * Runs the approval step as the server does, with the person answering `answer`.
 * Returns `undefined` when the tool may run, or the result the client receives instead.
 */
async function simulateApproval<Env>(
	tool: AnyToolDefinition<Env>,
	input: unknown,
	context: ToolContext<Env>,
	options: { readonly answer: SimulatedAnswer; readonly origin: string },
): Promise<CallToolResult | undefined> {
	const { answer } = options;
	if (isLinkAnswer(answer)) {
		return simulateLinkApproval({ tool, input, context }, answer, options.origin);
	}
	const confirm = confirmCalls<Env>({ key: TEST_SIGNING_KEY, effects: runtimeEffects });
	const capabilities = answer === "unsupported" ? {} : { elicitation: {} };
	const asked = await confirm(tool, input, context, { capabilities, responses: undefined, state: undefined });
	if (asked.ok) {
		return undefined;
	}
	if (!isInputRequiredResult(asked.reply)) {
		return asked.reply;
	}
	const answered = await confirm(tool, input, context, {
		capabilities,
		responses: { [CONFIRMATION_KEY]: answerFor(answer) },
		state: asked.reply.requestState,
	});
	return answered.ok || isInputRequiredResult(answered.reply) ? undefined : answered.reply;
}

/**
 * Calls a tool the way the MCP server does, without signing in or starting a Worker.
 *
 * The input is validated against the tool's `input` schema first. Invalid input and errors thrown
 * by the tool come back as a result with `isError: true`, as an MCP client would see them.
 *
 * Tools that ask for a person's approval (destructive tools, and tools with `confirm`) need
 * `options.confirm`, the simulated answer. Without it the result is an error that says so.
 * @example
 * ```ts
 * import { callTool } from "personal-mcp/testing";
 *
 * const result = await callTool(forecast, { city: "Tokyo" }, { env: { WEATHER_API_KEY: "test" } });
 * expect(result.isError).toBeUndefined();
 *
 * const declined = await callTool(noteRemoval, { id: "n1" }, { confirm: "decline" });
 * expect(resultText(declined)).toContain("was not run");
 * ```
 */
export async function callTool<Env>(
	tool: AnyToolDefinition<Env>,
	// eslint-disable-next-line unicorn/prefer-options-parameter -- the public signature is callTool(tool, input, options), and tools without input are called as callTool(tool)
	input?: unknown,
	options: CallToolOptions<Env> = {},
): Promise<CallToolResult> {
	const context = testContext(options);
	const validated = await validateInput(tool.input, input);
	if (!validated.ok) {
		return errorResult(`Invalid input for tool ${tool.name}: ${validated.error}`);
	}
	if (requiresConfirmation(tool) && options.confirm === undefined) {
		return errorResult(
			`Tool ${tool.name} asks a person to approve each call. Pass the answer to callTool: { confirm: "accept" }, "decline", "cancel", "link", "link-approve", "link-decline" or "unsupported".`,
		);
	}
	try {
		const stopped =
			options.confirm === undefined
				? undefined
				: await simulateApproval(tool, validated.value, context, { answer: options.confirm, origin: originOf(options) });
		return stopped ?? toCallToolResult(await tool.run(validated.value, context));
	} catch (error) {
		return errorResult(error instanceof Error ? error.message : String(error));
	}
}

/**
 * Returns the text a person reads before approving a call of `tool` with `input`,
 * or `undefined` when the tool does not ask for approval. Throws when the input is invalid.
 * @example
 * ```ts
 * import { confirmationMessage } from "personal-mcp/testing";
 *
 * expect(await confirmationMessage(noteRemoval, { id: "n1" })).toBe("Delete note n1? This cannot be undone.");
 * ```
 */
export async function confirmationMessage<Env>(
	tool: AnyToolDefinition<Env>,
	// eslint-disable-next-line unicorn/prefer-options-parameter -- the same signature as callTool
	input?: unknown,
	options: Omit<CallToolOptions<Env>, "confirm"> = {},
): Promise<string | undefined> {
	if (!requiresConfirmation(tool)) {
		return undefined;
	}
	const validated = await validateInput(tool.input, input);
	if (!validated.ok) {
		throw new TypeError(`Invalid input for tool ${tool.name}: ${validated.error}`);
	}
	return confirmationText(tool, validated.value, testContext(options));
}

/** How a tool appears to MCP clients in `tools/list`, without its input schema. */
export interface ListedTool {
	readonly name: string;
	readonly title?: string;
	readonly description: string;
	readonly annotations: ToolAnnotations;
	/** Whether a person must approve each call before the tool runs. */
	readonly confirm: boolean;
}

/**
 * Returns how a tool appears to MCP clients in `tools/list`, including the annotations made from its `effect`,
 * and whether a person must approve each call.
 * @example
 * ```ts
 * import { listTool } from "personal-mcp/testing";
 *
 * expect(listTool(deleteNote).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
 * expect(listTool(deleteNote).confirm).toBe(true);
 * ```
 */
export function listTool(tool: AnyToolDefinition<never>): ListedTool {
	return {
		name: tool.name,
		...(tool.title !== undefined && { title: tool.title }),
		description: tool.description,
		annotations: toolAnnotations(tool),
		confirm: requiresConfirmation(tool),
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

	const noteRemoval = defineTool({
		name: "delete_note",
		description: "Deletes a note.",
		effect: "destructive",
		input: z.object({ id: z.string().min(1) }),
		confirm: ({ id }) => `Delete note ${id}? This cannot be undone.`,
		run: ({ id }) => `Deleted ${id}`,
	});

	describe("callTool links", () => {
		it("builds links on the given origin", async () => {
			const connect = defineTool({
				name: "connect",
				description: "Returns a link.",
				effect: "write",
				run: (_input, { link }) => link("/oauth/start", { service: "notes" }),
			});
			expect(resultText(await callTool(connect, undefined, { origin: "https://example.com" }))).toBe(
				"https://example.com/oauth/start?service=notes&link=test-link",
			);
		});
	});

	describe("callTool with approval", () => {
		it("runs the tool when the person approves", async () => {
			expect(resultText(await callTool(noteRemoval, { id: "n1" }, { confirm: "accept" }))).toBe("Deleted n1");
		});

		it("does not run the tool when the person declines or cancels", async () => {
			const results = await Promise.all(
				(["decline", "cancel"] as const).map((confirm) => callTool(noteRemoval, { id: "n1" }, { confirm })),
			);
			expect(results.map((result) => resultText(result))).toEqual(
				results.map(() => 'The tool "delete_note" was not run: the person did not approve it. Nothing was changed. Do not call it again unless the person asks.'),
			);
		});

		it("does not run the tool when the client cannot ask and no link can be offered", async () => {
			const result = await callTool(noteRemoval, { id: "n1" }, { confirm: "unsupported" });
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("cannot ask for approval");
		});

		it("returns an approval link to clients that cannot ask, and runs the tool once the person approves it", async () => {
			const link = await callTool(noteRemoval, { id: "n1" }, { confirm: "link", origin: "https://example.com" });
			expect(resultText(link)).toContain("https://example.com/approve?request=");
			expect(resultText(link)).toContain("They will be asked: Delete note n1? This cannot be undone.");
			expect(resultText(await callTool(noteRemoval, { id: "n1" }, { confirm: "link-approve" }))).toBe("Deleted n1");
			expect(resultText(await callTool(noteRemoval, { id: "n1" }, { confirm: "link-decline" }))).toContain("the person did not approve it");
			expect(linkRequestIn({ content: [{ type: "text", text: "no link" }] })).toBe("");
		});

		it("asks for the simulated answer when the tool needs approval", async () => {
			const result = await callTool(noteRemoval, { id: "n1" });
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain('{ confirm: "accept" }');
			expect(resultText(await callTool(greet, { name: "Mona" }, { env: { GREETING: "Hi" }, confirm: "decline" }))).toBe(
				"Hi, Mona! (from octocat)",
			);
		});

		it("reports an error thrown while writing the approval text", async () => {
			const broken = defineTool({
				name: "broken",
				description: "Broken.",
				effect: "write",
				confirm: () => Promise.reject(new Error("no text")),
				run: () => "ran",
			});
			expect(await callTool(broken, undefined, { confirm: "accept" })).toEqual({ isError: true, content: [{ type: "text", text: "no text" }] });
		});
	});

	describe("confirmationMessage", () => {
		it("returns the text the person reads, or undefined when the tool does not ask", async () => {
			expect(await confirmationMessage(noteRemoval, { id: "n1" })).toBe("Delete note n1? This cannot be undone.");
			expect(await confirmationMessage(whoami)).toBeUndefined();
			await expect(confirmationMessage(noteRemoval, {})).rejects.toThrow(/^Invalid input for tool delete_note: /);
		});
	});

	describe("listTool", () => {
		it("shows the annotations clients receive", () => {
			expect(listTool(whoami)).toEqual({
				name: "whoami",
				title: "Who am I",
				description: "Returns the GitHub username and display name of the signed-in user.",
				annotations: { title: "Who am I", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
				confirm: false,
			});
			expect(listTool(greet)).toEqual({
				name: "greet",
				description: "Greets someone.",
				annotations: { readOnlyHint: true, destructiveHint: false },
				confirm: false,
			});
			expect(listTool(noteRemoval).confirm).toBe(true);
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
