import { err, ok, type Result } from "./result.js";

// Worker names: lowercase letters, digits and hyphens, up to 63 characters, no leading or trailing hyphen.
const WORKER_NAME_CHARACTERS = /^[a-z0-9-]+$/;
const EDGE_HYPHEN = /^-|-$/;
const MAX_WORKER_NAME_LENGTH = 63;
// GitHub usernames: 1-39 characters, letters, digits and single hyphens.
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

/** Returns why `name` cannot be used as a Worker name, or `undefined` when it can. */
export function validateWorkerName(name: string): string | undefined {
	return name.length <= MAX_WORKER_NAME_LENGTH && WORKER_NAME_CHARACTERS.test(name) && !EDGE_HYPHEN.test(name)
		? undefined
		: "Use lowercase letters, digits and hyphens (1-63 characters, no leading or trailing hyphen).";
}

/** Turns free text into a valid Worker name, or "" when nothing usable is left. */
export function toWorkerName(text: string): string {
	return text
		.toLowerCase()
		.replaceAll(/[^a-z0-9-]+/g, "-")
		.replaceAll(/-+/g, "-")
		.replaceAll(/^-|-$/g, "")
		.slice(0, MAX_WORKER_NAME_LENGTH)
		.replace(/-$/, "");
}

/** Parses a comma- or space-separated list of GitHub usernames, without duplicates. */
export function parseAllowlist(text: string): Result<readonly string[]> {
	const logins = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
	if (logins.length === 0) {
		return err("Enter at least one GitHub username. The server will not start without one.");
	}
	const invalid = logins.filter((login) => !GITHUB_LOGIN.test(login));
	return invalid.length > 0 ? err(`Not a valid GitHub username: ${invalid.join(", ")}`) : ok(logins);
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;

	describe("validateWorkerName", () => {
		it("accepts lowercase names with hyphens and refuses others", () => {
			expect(validateWorkerName("my-mcp-1")).toBeUndefined();
			expect(validateWorkerName("a".repeat(63))).toBeUndefined();
			expect(validateWorkerName("My_MCP")).toBeDefined();
			expect(validateWorkerName("-mcp")).toBeDefined();
			expect(validateWorkerName("mcp-")).toBeDefined();
			expect(validateWorkerName("")).toBeDefined();
			expect(validateWorkerName("a".repeat(64))).toBeDefined();
		});
	});

	describe("toWorkerName", () => {
		it("turns free text into a Worker name", () => {
			expect(toWorkerName("My Cool_MCP!")).toBe("my-cool-mcp");
			expect(toWorkerName("!!!")).toBe("");
			expect(toWorkerName(`${"a".repeat(62)} b`)).toBe("a".repeat(62));
		});
	});

	describe("parseAllowlist", () => {
		it("splits on commas and spaces and drops duplicates", () => {
			expect(parseAllowlist("octocat, Monalisa octocat")).toEqual({ ok: true, value: ["octocat", "Monalisa"] });
		});

		it("refuses an empty list and invalid usernames", () => {
			expect(parseAllowlist(" ")).toEqual(err("Enter at least one GitHub username. The server will not start without one."));
			expect(parseAllowlist("good, bad--name")).toEqual(err("Not a valid GitHub username: bad--name"));
		});
	});
}
