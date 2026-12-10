import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://localhost:8788";

function send(path: string, init?: RequestInit): Promise<Response> {
	const server = exports.default;
	return server
		? server.fetch(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }))
		: Promise.reject(new Error("src/index.ts has no default export"));
}

describe("server", () => {
	it("requires sign-in for the MCP endpoint", async () => {
		const response = await send("/mcp", { method: "POST" });
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
	});

	it("publishes OAuth metadata", async () => {
		const resource = await send("/.well-known/oauth-protected-resource/mcp");
		expect(resource.status).toBe(200);
		expect(await resource.json()).toMatchObject({ resource: `${ORIGIN}/mcp` });

		const server = await send("/.well-known/oauth-authorization-server");
		expect(server.status).toBe(200);
		expect(await server.json()).toMatchObject({ authorization_endpoint: `${ORIGIN}/authorize` });
	});
});
