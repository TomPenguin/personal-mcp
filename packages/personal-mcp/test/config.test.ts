import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { env as runtimeEnv } from "cloudflare:workers";
import { isAllowedLogin, parseAllowlist } from "../src/allowlist.js";
import { resolveConfig } from "../src/config.js";
import { PersonalMcpConfigError } from "../src/errors.js";
import { defineTool } from "../src/tool.js";
import { whoami } from "../src/tools/whoami.js";
import { createPersonalMcp } from "../src/worker.js";

describe("parseAllowlist", () => {
	it("splits on commas, trims, drops empty entries, lower-cases and de-duplicates", () => {
		expect(parseAllowlist("octocat")).toEqual(["octocat"]);
		expect(parseAllowlist(" OctoCat , monalisa,,octocat ,  ,My-User1 ")).toEqual(["octocat", "monalisa", "my-user1"]);
		expect(parseAllowlist("octocat,")).toEqual(["octocat"]);
	});

	it("refuses a missing or empty value and explains how to set it", () => {
		for (const value of [undefined, null, "", "   ", 42, ["octocat"]]) {
			expect(() => parseAllowlist(value), String(value)).toThrow(PersonalMcpConfigError);
		}
		expect(() => parseAllowlist(undefined)).toThrow(/ALLOWED_GITHUB_USERS is not set/);
		expect(() => parseAllowlist(undefined)).toThrow(/wrangler secret put ALLOWED_GITHUB_USERS/);
		expect(() => parseAllowlist(undefined)).toThrow(/\.dev\.vars/);
	});

	it("refuses a value with no username", () => {
		for (const value of [",", " , ,, "]) {
			expect(() => parseAllowlist(value), value).toThrow(/lists no GitHub username/);
		}
	});

	it("refuses entries that are not GitHub usernames", () => {
		for (const bad of ["-octocat", "octocat-", "octo--cat", "octo cat", "a".repeat(40), "*", "octo;cat"]) {
			expect(() => parseAllowlist(`monalisa,${bad}`), bad).toThrow(/invalid GitHub usernames/);
		}
	});

	it("returns a frozen list", () => {
		expect(Object.isFrozen(parseAllowlist("octocat"))).toBe(true);
	});
});

describe("isAllowedLogin", () => {
	it("matches logins case-insensitively and rejects everything else", () => {
		const allowlist = parseAllowlist("OctoCat");
		expect(isAllowedLogin("octocat", allowlist)).toBe(true);
		expect(isAllowedLogin("OCTOCAT", allowlist)).toBe(true);
		expect(isAllowedLogin("someone", allowlist)).toBe(false);
		expect(isAllowedLogin("octocat2", allowlist)).toBe(false);
		expect(isAllowedLogin(undefined, allowlist)).toBe(false);
		expect(isAllowedLogin("", allowlist)).toBe(false);
	});
});

// In Node, `cloudflare:workers` is the stub in test/support, whose `env` the tests may change.
const stubEnv = runtimeEnv as unknown as Record<string, unknown>;

describe("createPersonalMcp at startup", () => {
	afterEach(() => {
		stubEnv.ALLOWED_GITHUB_USERS = "octocat";
	});

	it("refuses to start when ALLOWED_GITHUB_USERS is missing, empty or has no username", () => {
		for (const value of [undefined, "", " , "]) {
			stubEnv.ALLOWED_GITHUB_USERS = value;
			expect(() => createPersonalMcp({ name: "x", tools: [whoami] }), String(value)).toThrow(PersonalMcpConfigError);
		}
	});

	it("starts when ALLOWED_GITHUB_USERS lists a username", () => {
		stubEnv.ALLOWED_GITHUB_USERS = "octocat";
		expect(() => createPersonalMcp({ name: "x", tools: [whoami] })).not.toThrow();
	});
});

describe("resolveConfig", () => {
	it("applies defaults", () => {
		const resolved = resolveConfig({ name: " My MCP ", tools: [whoami] });
		expect(resolved.name).toBe("My MCP");
		expect(resolved.version).toBe("0.0.0");
		expect(resolved.tools.map((tool) => tool.name)).toEqual(["whoami"]);
	});

	it("requires a name and valid, uniquely named tools", () => {
		expect(() => resolveConfig({ name: "", tools: [] })).toThrow(/`name`/);
		// @ts-expect-error tools must be an array
		expect(() => resolveConfig({ name: "x", tools: "nope" })).toThrow(/`tools`/);
		// @ts-expect-error each tool needs a run function
		expect(() => resolveConfig({ name: "x", tools: [{ name: "a" }] })).toThrow(/defineTool/);
		const bad = defineTool({ name: "has space", description: "x", run: () => "x" });
		expect(() => resolveConfig({ name: "x", tools: [bad] })).toThrow(/Invalid tool name/);
		expect(() => resolveConfig({ name: "x", tools: [whoami, whoami] })).toThrow(/unique/);
	});

	it("infers tool input types from the schema", () => {
		const echo = defineTool({
			name: "echo",
			description: "Echo",
			input: z.object({ text: z.string() }),
			run: ({ text }) => text.toUpperCase(),
		});
		expect(resolveConfig({ name: "x", tools: [echo, whoami] }).tools).toHaveLength(2);
	});
});
