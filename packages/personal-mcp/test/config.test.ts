import { describe, expect, it } from "vitest";
import { z } from "zod";
import { isAllowedLogin, normalizeAllowlist } from "../src/allowlist.js";
import { resolveConfig } from "../src/config.js";
import { PersonalMcpConfigError } from "../src/errors.js";
import { defineTool } from "../src/tool.js";
import { whoami } from "../src/tools/whoami.js";
import { createPersonalMcp } from "../src/worker.js";

describe("allowlist", () => {
	it("refuses to start without an allowlist", () => {
		for (const allowlist of [undefined, null, [], "octocat"]) {
			expect(() => normalizeAllowlist(allowlist)).toThrow(PersonalMcpConfigError);
		}
		// @ts-expect-error allowlist is required
		expect(() => createPersonalMcp({ name: "x", tools: [whoami] })).toThrow(/at least one GitHub username/);
		expect(() => createPersonalMcp({ name: "x", allowlist: [], tools: [whoami] })).toThrow(
			/does not start without it/,
		);
	});

	it("rejects entries that are not GitHub usernames", () => {
		for (const bad of ["", " ", "-octocat", "octocat-", "octo--cat", "octo cat", "a".repeat(40), "*"]) {
			expect(() => normalizeAllowlist([bad]), bad).toThrow(/invalid GitHub username/);
		}
	});

	it("trims, lower-cases and de-duplicates", () => {
		expect(normalizeAllowlist([" OctoCat ", "octocat", "my-user1"])).toEqual(["octocat", "my-user1"]);
	});

	it("matches logins case-insensitively and rejects everything else", () => {
		const allowlist = normalizeAllowlist(["OctoCat"]);
		expect(isAllowedLogin("octocat", allowlist)).toBe(true);
		expect(isAllowedLogin("OCTOCAT", allowlist)).toBe(true);
		expect(isAllowedLogin("someone", allowlist)).toBe(false);
		expect(isAllowedLogin(undefined, allowlist)).toBe(false);
		expect(isAllowedLogin("", allowlist)).toBe(false);
	});
});

describe("resolveConfig", () => {
	it("applies defaults", () => {
		const resolved = resolveConfig({ name: " My MCP ", allowlist: ["octocat"], tools: [whoami] });
		expect(resolved.name).toBe("My MCP");
		expect(resolved.version).toBe("0.0.0");
		expect(resolved.tools.map((tool) => tool.name)).toEqual(["whoami"]);
	});

	it("requires a name and valid, uniquely named tools", () => {
		expect(() => resolveConfig({ name: "", allowlist: ["octocat"], tools: [] })).toThrow(/`name`/);
		// @ts-expect-error tools must be an array
		expect(() => resolveConfig({ name: "x", allowlist: ["octocat"], tools: "nope" })).toThrow(/`tools`/);
		// @ts-expect-error each tool needs a run function
		expect(() => resolveConfig({ name: "x", allowlist: ["octocat"], tools: [{ name: "a" }] })).toThrow(/defineTool/);
		const bad = defineTool({ name: "has space", description: "x", run: () => "x" });
		expect(() => resolveConfig({ name: "x", allowlist: ["octocat"], tools: [bad] })).toThrow(/Invalid tool name/);
		expect(() => resolveConfig({ name: "x", allowlist: ["octocat"], tools: [whoami, whoami] })).toThrow(/unique/);
	});

	it("infers tool input types from the schema", () => {
		const echo = defineTool({
			name: "echo",
			description: "Echo",
			input: z.object({ text: z.string() }),
			run: ({ text }) => text.toUpperCase(),
		});
		expect(resolveConfig({ name: "x", allowlist: ["octocat"], tools: [echo, whoami] }).tools).toHaveLength(2);
	});
});
