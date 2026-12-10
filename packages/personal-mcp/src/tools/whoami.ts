import { defineTool } from "../tool.js";

/** Returns the GitHub account that is signed in. */
export const whoami = defineTool<undefined, unknown>({
	name: "whoami",
	title: "Who am I",
	description: "Returns the GitHub username and display name of the signed-in user.",
	effect: "read",
	annotations: { openWorldHint: false },
	run: (_input, { user }) => ({ login: user.login, name: user.name }),
});

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { toolAnnotations } = await import("../tool.js");

	describe("whoami", () => {
		it("returns the signed-in user", async () => {
			const context = {
				user: { login: "octocat", name: "The Octocat" },
				env: {},
				link: (path: string) => Promise.resolve(path),
			};
			expect(await whoami.run(undefined, context)).toEqual({ login: "octocat", name: "The Octocat" });
		});

		it("is a read-only tool that stays on this server", () => {
			expect(toolAnnotations(whoami)).toEqual({
				title: "Who am I",
				readOnlyHint: true,
				destructiveHint: false,
				openWorldHint: false,
			});
		});
	});
}
