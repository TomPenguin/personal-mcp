// Worker names: lowercase letters, digits and hyphens, up to 63 characters.
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// GitHub usernames: 1-39 characters, letters, digits and single hyphens.
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

export function validateWorkerName(name: string): string | null {
	return WORKER_NAME.test(name)
		? null
		: "Use lowercase letters, digits and hyphens (1-63 characters, no leading or trailing hyphen).";
}

/** Turns free text into a valid Worker name, or "" when nothing usable is left. */
export function toWorkerName(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 63)
		.replace(/-$/, "");
}

/** Parses a comma- or space-separated list of GitHub usernames. */
export function parseAllowlist(text: string): { logins: string[]; error: string | null } {
	const logins = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
	if (logins.length === 0) {
		return { logins, error: "Enter at least one GitHub username. The server will not start without one." };
	}
	const invalid = logins.filter((login) => !GITHUB_LOGIN.test(login));
	if (invalid.length > 0) {
		return { logins, error: `Not a valid GitHub username: ${invalid.join(", ")}` };
	}
	return { logins, error: null };
}
