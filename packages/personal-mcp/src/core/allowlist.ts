import { PersonalMcpConfigError } from "../errors";

// GitHub usernames: 1-39 characters, letters, digits and single hyphens,
// not starting or ending with a hyphen. Usernames are case-insensitive.
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

/**
 * Validates the allowlist and returns it lower-cased.
 * Throws when it is empty or contains something that is not a GitHub username,
 * so a server without an allowlist never starts.
 */
export function normalizeAllowlist(allowlist: readonly string[] | undefined): readonly string[] {
	if (!Array.isArray(allowlist) || allowlist.length === 0) {
		throw new PersonalMcpConfigError(
			"`allowlist` must list at least one GitHub username. The server refuses to start without it.",
		);
	}
	const normalized = allowlist.map((entry) => {
		const login = typeof entry === "string" ? entry.trim() : "";
		if (!GITHUB_LOGIN.test(login)) {
			throw new PersonalMcpConfigError(
				`\`allowlist\` contains an invalid GitHub username: ${JSON.stringify(entry)}`,
			);
		}
		return login.toLowerCase();
	});
	return Object.freeze([...new Set(normalized)]);
}

/** Returns true when `login` is on the (already normalized) allowlist. */
export function isAllowedLogin(login: unknown, allowlist: readonly string[]): boolean {
	return typeof login === "string" && allowlist.includes(login.toLowerCase());
}
