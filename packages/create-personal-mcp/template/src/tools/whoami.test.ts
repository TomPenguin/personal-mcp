import { whoami } from "personal-mcp";
import { callTool, listTool, resultText, TEST_USER } from "personal-mcp/testing";
import { describe, expect, it } from "vitest";

describe("whoami", () => {
	it("returns the signed-in account", async () => {
		const result = await callTool(whoami);
		expect(JSON.parse(resultText(result))).toEqual(TEST_USER);
	});

	it("tells clients it only reads", () => {
		expect(listTool(whoami).annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
	});

	it("returns the account it is called as", async () => {
		const result = await callTool(whoami, undefined, { user: { login: "monalisa", name: "Mona" } });
		expect(JSON.parse(resultText(result))).toEqual({ login: "monalisa", name: "Mona" });
	});
});
