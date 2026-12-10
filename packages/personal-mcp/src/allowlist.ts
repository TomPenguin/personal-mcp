import { PersonalMcpConfigError } from "./errors.js";

/** Name of the secret that lists the GitHub usernames allowed to connect. */
export const ALLOWLIST_VARIABLE = "ALLOWED_GITHUB_USERS";

// GitHub usernames: 1-39 characters, letters, digits and single hyphens,
// not starting or ending with a hyphen. Usernames are case-insensitive.
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

const HOW_TO_SET = `Set it to comma-separated GitHub usernames, for example "octocat,monalisa": \`wrangler secret put ${ALLOWLIST_VARIABLE}\` in production and a line in .dev.vars for local development.`;

/**
 * Parses the comma-separated value of `ALLOWED_GITHUB_USERS`.
 * Entries are trimmed, empty entries are dropped, and names are lower-cased and de-duplicated.
 * Throws when the value is missing, holds no username, or holds something that is not a GitHub username,
 * so the server never runs without an allowlist.
 */
export function parseAllowlist(value: unknown): readonly string[] {
	if (typeof value !== "string" || value.trim() === "") {
		throw new PersonalMcpConfigError(`${ALLOWLIST_VARIABLE} is not set. The server does not start without it. ${HOW_TO_SET}`);
	}
	const entries = value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	if (entries.length === 0) {
		throw new PersonalMcpConfigError(
			`${ALLOWLIST_VARIABLE} lists no GitHub username. The server does not start without one. ${HOW_TO_SET}`,
		);
	}
	const invalid = entries.filter((entry) => !GITHUB_LOGIN.test(entry));
	if (invalid.length > 0) {
		throw new PersonalMcpConfigError(
			`${ALLOWLIST_VARIABLE} contains invalid GitHub usernames: ${invalid.map((entry) => JSON.stringify(entry)).join(", ")}. ${HOW_TO_SET}`,
		);
	}
	return Object.freeze([...new Set(entries.map((entry) => entry.toLowerCase()))]);
}

/** Returns true when `login` is on the (already parsed) allowlist. Comparison ignores case. */
export function isAllowedLogin(login: unknown, allowlist: readonly string[]): boolean {
	return typeof login === "string" && allowlist.includes(login.toLowerCase());
}
