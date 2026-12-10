import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import devServer from "../src/dev.js";

async function rpc(method: string, params: unknown) {
	const response = await devServer.fetch(
		new Request("https://localhost:8788/mcp", {
			method: "POST",
			headers: {
				Host: "localhost:8788",
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2025-06-18",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
		env,
		createExecutionContext(),
	);
	const text = await response.text();
	const data = text.split("\n").find((line: string) => line.startsWith("data:"));
	return { status: response.status, body: JSON.parse(data ? data.slice(5) : text) };
}

describe("local server", () => {
	it("lists and calls the tools without signing in", async () => {
		const list = await rpc("tools/list", {});
		expect(list.status).toBe(200);
		expect(list.body.result.tools.map((tool: { name: string }) => tool.name)).toContain("whoami");

		const me = await rpc("tools/call", { name: "whoami", arguments: {} });
		expect(JSON.parse(me.body.result.content[0].text)).toEqual({ login: "local-developer", name: "Local developer" });
	});
});
