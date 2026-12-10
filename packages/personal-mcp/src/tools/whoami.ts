import { defineTool } from "../tool.js";

/** Returns the GitHub account that is signed in. */
export const whoami = defineTool({
	name: "whoami",
	title: "Who am I",
	description: "Returns the GitHub username and display name of the signed-in user.",
	annotations: { readOnlyHint: true },
	run: (_input, { user }) => ({ login: user.login, name: user.name }),
});
