import { z } from "zod";
import { createPersonalMcp, defineRoute, defineTool, whoami } from "../src/index.js";

export const greet = defineTool({
	name: "greet",
	description: "Greets someone.",
	effect: "read",
	annotations: { idempotentHint: true, openWorldHint: false },
	input: z.object({ name: z.string().min(1) }),
	run: ({ name }, { user }) => `Hello, ${name}! (from ${user.login})`,
});

export const connect = defineTool({
	name: "connect",
	description: "Returns a link that connects another service.",
	effect: "write",
	run: (_input, { link }) => link("/oauth/service/start"),
});

export const serviceStart = defineRoute({
	method: "GET",
	path: "/oauth/service/start",
	handler: async ({ user, sign }) =>
		Response.redirect(`https://service.example.com/authorize?state=${await sign(user?.login ?? "")}`, 302),
});

export const serviceCallback = defineRoute({
	method: "GET",
	path: "/oauth/service/callback",
	signedIn: false,
	handler: async ({ request, verify }) => {
		const login = await verify(new URL(request.url).searchParams.get("state") ?? "");
		return login ? new Response(`Connected for ${login}`) : new Response("Invalid state", { status: 400 });
	},
});

export default createPersonalMcp({
	name: "API Test MCP",
	description: "Server used by the API tests",
	tools: [whoami, greet, connect],
	routes: [serviceStart, serviceCallback],
	rateLimit: { limit: 5, period: 60 },
	apiKeys: true,
});
