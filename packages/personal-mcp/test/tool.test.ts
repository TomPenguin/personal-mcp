import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type AnyToolDefinition, buildServer, defineTool, type ToolContext, toCallToolResult } from "../src/tool.js";
import { whoami } from "../src/tools/whoami.js";

interface TestEnv {
	PREFIX: string;
}

const context: ToolContext<TestEnv> = {
	user: { login: "octocat", name: "The Octocat" },
	env: { PREFIX: ">" },
};

/** Sends one JSON-RPC request to a server built from `tools`. */
async function call(tools: readonly AnyToolDefinition<TestEnv>[], method: string, params: unknown) {
	const handler = createMcpHandler(() => buildServer({ name: "Unit MCP", version: "1.2.3", tools, context }));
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
		{ waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
	);
	const text = await response.text();
	return response.headers.get("Content-Type")?.includes("text/event-stream")
		? text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => JSON.parse(line.slice(5)))
				.find((message) => message.id === 1)
		: JSON.parse(text);
}

const echo = defineTool({
	name: "echo",
	title: "Echo",
	description: "Returns the text with the configured prefix.",
	input: z.object({ text: z.string(), times: z.number().int().min(1).default(1) }),
	annotations: { readOnlyHint: true },
	run: ({ text, times }, { env }: ToolContext<TestEnv>) => `${env.PREFIX}${text.repeat(times)}`,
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

describe("defineTool", () => {
	it("returns the definition unchanged", () => {
		const definition = { name: "t", description: "d", run: () => "x" };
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
		expect(message.result.serverInfo).toMatchObject({ name: "Unit MCP", version: "1.2.3" });
	});

	it("lists every tool with its title, description, input schema and annotations", async () => {
		const message = await call([whoami, echo], "tools/list", {});
		const tools = message.result.tools as Record<string, unknown>[];
		expect(tools.map((tool) => tool.name)).toEqual(["whoami", "echo"]);
		const listed = tools[1] as { title: string; description: string; inputSchema: { properties: object; required: string[] }; annotations: object };
		expect(listed.title).toBe("Echo");
		expect(listed.description).toBe("Returns the text with the configured prefix.");
		expect(Object.keys(listed.inputSchema.properties)).toEqual(["text", "times"]);
		expect(listed.inputSchema.required).toContain("text");
		expect(listed.annotations).toEqual({ readOnlyHint: true });
	});

	it("passes validated input and the context to run", async () => {
		const message = await call([echo], "tools/call", { name: "echo", arguments: { text: "ab", times: 2 } });
		expect(message.result.content).toEqual([{ type: "text", text: ">abab" }]);
	});

	it("applies schema defaults", async () => {
		const message = await call([echo], "tools/call", { name: "echo", arguments: { text: "ab" } });
		expect(message.result.content[0].text).toBe(">ab");
	});

	it("calls a tool without input with undefined", async () => {
		const run = vi.fn(() => "done");
		const noInput = defineTool({ name: "no_input", description: "No input.", run });
		const message = await call([noInput], "tools/call", { name: "no_input", arguments: {} });
		expect(message.result.content[0].text).toBe("done");
		expect(run).toHaveBeenCalledWith(undefined, context);
	});

	it("returns the signed-in user from whoami", async () => {
		const message = await call([whoami], "tools/call", { name: "whoami", arguments: {} });
		expect(JSON.parse(message.result.content[0].text)).toEqual({ login: "octocat", name: "The Octocat" });
	});

	it("reports invalid input as an error without running the tool", async () => {
		const run = vi.fn(() => "never");
		const strict = defineTool({ name: "strict", description: "Strict.", input: z.object({ n: z.number() }), run });
		for (const args of [{}, { n: "1" }]) {
			const message = await call([strict], "tools/call", { name: "strict", arguments: args });
			expect(message.result?.isError ?? Boolean(message.error)).toBe(true);
		}
		expect(run).not.toHaveBeenCalled();
	});

	it("reports a thrown error as an error result", async () => {
		const failing = defineTool({
			name: "failing",
			description: "Fails.",
			run: async () => {
				throw new Error("upstream unavailable");
			},
		});
		const message = await call([failing], "tools/call", { name: "failing", arguments: {} });
		expect(message.result.isError).toBe(true);
		expect(message.result.content[0].text).toContain("upstream unavailable");
	});
});
