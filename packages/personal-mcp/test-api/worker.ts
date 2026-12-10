import { z } from "zod";
import { createPersonalMcp, defineTool, whoami } from "../src/index.js";

export const greet = defineTool({
	name: "greet",
	description: "Greets someone.",
	input: z.object({ name: z.string().min(1) }),
	run: ({ name }, { user }) => `Hello, ${name}! (from ${user.login})`,
});

export default createPersonalMcp({
	name: "API Test MCP",
	description: "Server used by the API tests",
	allowlist: ["octocat"],
	tools: [whoami, greet],
});
