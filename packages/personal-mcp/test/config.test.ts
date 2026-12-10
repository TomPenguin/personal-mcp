import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config";
import { isAllowedLogin, normalizeAllowlist } from "../src/core/allowlist";
import { PersonalMcpConfigError } from "../src/errors";
import { whoami } from "../src/tools/whoami";

describe("normalizeAllowlist", () => {
	it("rejects a missing or empty allowlist", () => {
		expect(() => normalizeAllowlist(undefined)).toThrow(PersonalMcpConfigError);
		expect(() => normalizeAllowlist([])).toThrow(/at least one GitHub username/);
	});

	it("rejects entries that are not GitHub usernames", () => {
		for (const bad of ["", " ", "-octocat", "octocat-", "octo--cat", "octo cat", "a".repeat(40), "*"]) {
			expect(() => normalizeAllowlist([bad]), bad).toThrow(/invalid GitHub username/);
		}
	});

	it("trims, lower-cases and de-duplicates", () => {
		expect(normalizeAllowlist([" OctoCat ", "octocat", "my-user1"])).toEqual(["octocat", "my-user1"]);
	});
});

describe("isAllowedLogin", () => {
	const allowlist = normalizeAllowlist(["OctoCat"]);

	it("matches case-insensitively", () => {
		expect(isAllowedLogin("octocat", allowlist)).toBe(true);
		expect(isAllowedLogin("OCTOCAT", allowlist)).toBe(true);
	});

	it("rejects other or missing logins", () => {
		expect(isAllowedLogin("someone", allowlist)).toBe(false);
		expect(isAllowedLogin(undefined, allowlist)).toBe(false);
		expect(isAllowedLogin("", allowlist)).toBe(false);
	});
});

describe("resolveConfig", () => {
	it("applies defaults", () => {
		const resolved = resolveConfig({ name: "My MCP", allowlist: ["octocat"], tools: [whoami] });
		expect(resolved.githubScopes).toEqual(["read:user"]);
		expect(resolved.version).toBe("0.0.0");
		expect(resolved.allowlist).toEqual(["octocat"]);
	});

	it("requires a name, an allowlist and a tools array", () => {
		expect(() => resolveConfig({ name: "", allowlist: ["octocat"], tools: [] })).toThrow(/`name`/);
		expect(() => resolveConfig({ name: "x", allowlist: [], tools: [] })).toThrow(/allowlist/);
		// @ts-expect-error tools must be an array
		expect(() => resolveConfig({ name: "x", allowlist: ["octocat"], tools: "nope" })).toThrow(/`tools`/);
	});
});
