import { defineTool } from "../types";

/** Returns the GitHub username and display name of the signed-in user. */
export const whoami = defineTool((server, context) => {
	server.registerTool(
		"whoami",
		{
			title: "Who am I",
			description: "Returns the GitHub username and display name of the signed-in user.",
			annotations: { readOnlyHint: true },
		},
		async () => ({
			content: [
				{
					type: "text",
					text: JSON.stringify({ login: context.user.login, name: context.user.name }),
				},
			],
		}),
	);
});
