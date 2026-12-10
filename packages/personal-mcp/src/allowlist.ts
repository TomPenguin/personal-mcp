import { err, ok, type Result } from "./result.js";

/** Name of the secret that lists the GitHub usernames allowed to connect. */
export const ALLOWLIST_VARIABLE = "ALLOWED_GITHUB_USERS";

// GitHub usernames: 1-39 characters, letters, digits and single hyphens,
// not starting or ending with a hyphen. Usernames are case-insensitive.
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

const HOW_TO_SET = `Set it to comma-separated GitHub usernames, for example "octocat,monalisa": \`cf workers secrets update ${ALLOWLIST_VARIABLE}\` in production and a line in .env.local for local development.`;

const splitEntries = (value: string): readonly string[] =>
	value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");

/**
 * Parses the comma-separated value of `ALLOWED_GITHUB_USERS`.
 * Entries are trimmed, empty entries are dropped, and names are lower-cased and de-duplicated.
 * Fails when the value is missing, holds no username, or holds something that is not a GitHub username.
 */
export function parseAllowlist(value: unknown): Result<readonly string[]> {
	if (typeof value !== "string" || value.trim() === "") {
		return err(`${ALLOWLIST_VARIABLE} is not set. The server does not start without it. ${HOW_TO_SET}`);
	}
	const entries = splitEntries(value);
	if (entries.length === 0) {
		return err(`${ALLOWLIST_VARIABLE} lists no GitHub username. The server does not start without one. ${HOW_TO_SET}`);
	}
	const invalid = entries.filter((entry) => !GITHUB_LOGIN.test(entry));
	if (invalid.length > 0) {
		const names = invalid.map((entry) => JSON.stringify(entry)).join(", ");
		return err(`${ALLOWLIST_VARIABLE} contains invalid GitHub usernames: ${names}. ${HOW_TO_SET}`);
	}
	const logins = new Set(entries.map((entry) => entry.toLowerCase()));
	return ok(Object.freeze([...logins]));
}

/** Returns true when `login` is on the parsed allowlist. Comparison ignores case. */
export function isAllowedLogin(login: unknown, allowlist: readonly string[]): boolean {
	return typeof login === "string" && allowlist.includes(login.toLowerCase());
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;

	const parsed = (value: unknown) => {
		const result = parseAllowlist(value);
		return result.ok ? result.value : result.error;
	};

	describe("parseAllowlist", () => {

		it("splits on commas, trims, drops empty entries, lower-cases and de-duplicates", () => {
			expect(parsed("octocat")).toEqual(["octocat"]);
			expect(parsed(" OctoCat , monalisa,,octocat ,  ,My-User1 ")).toEqual(["octocat", "monalisa", "my-user1"]);
			expect(parsed("octocat,")).toEqual(["octocat"]);
		});

		it("refuses a missing or empty value and explains how to set it", () => {
			const values: readonly unknown[] = [undefined, JSON.parse("null"), "", " ".repeat(3), 42, ["octocat"]];
			expect(values.filter((value) => parseAllowlist(value).ok)).toEqual([]);
			expect(parsed(undefined)).toMatch(/ALLOWED_GITHUB_USERS is not set/);
			expect(parsed(undefined)).toMatch(/cf workers secrets update ALLOWED_GITHUB_USERS/);
			expect(parsed(undefined)).toMatch(/\.env\.local/);
		});

		it("refuses a value with no username", () => {
			expect(parsed(",")).toMatch(/lists no GitHub username/);
			expect(parsed(" , ,, ")).toMatch(/lists no GitHub username/);
		});

		it("refuses entries that are not GitHub usernames", () => {
			const bad = ["-octocat", "octocat-", "octo--cat", "octo cat", "a".repeat(40), "*", "octo;cat"];
			const accepted = bad.filter((entry) => !String(parsed(`monalisa,${entry}`)).includes("invalid GitHub usernames"));
			expect(accepted).toEqual([]);
		});

		it("returns a frozen list", () => {
			expect(Object.isFrozen(parsed("octocat"))).toBe(true);
		});
	});

	describe("isAllowedLogin", () => {
		it("matches logins case-insensitively and rejects everything else", () => {
			const allowlist = ["octocat"];
			expect(isAllowedLogin("octocat", allowlist)).toBe(true);
			expect(isAllowedLogin("OCTOCAT", allowlist)).toBe(true);
			expect(isAllowedLogin("someone", allowlist)).toBe(false);
			expect(isAllowedLogin("octocat2", allowlist)).toBe(false);
			expect(isAllowedLogin(undefined, allowlist)).toBe(false);
			expect(isAllowedLogin("", allowlist)).toBe(false);
		});
	});
}
