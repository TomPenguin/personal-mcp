import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineTool, type ToolContext } from "../src/tool.js";
import { whoami } from "../src/tools/whoami.js";
import { createPersonalMcp, type PersonalMcpEnv } from "../src/worker.js";
import { memoryKv } from "./support/memory-kv.js";

const ORIGIN = "http://localhost:8788";
const RESOURCE = `${ORIGIN}/mcp`;
const CLIENT_REDIRECT = "http://localhost:9999/callback";

interface TestEnv extends PersonalMcpEnv {
	GREETING: string;
}

const greet = defineTool({
	name: "greet",
	description: "Greets someone with the configured greeting.",
	input: z.object({ name: z.string() }),
	run: ({ name }, { env, user }: ToolContext<TestEnv>) => `${env.GREETING}, ${name}! (from ${user.login})`,
});

const fail = defineTool({
	name: "fail",
	description: "Always throws.",
	run: () => {
		throw new Error("boom");
	},
});

function makeEnv(overrides: Partial<TestEnv> = {}): TestEnv {
	return {
		OAUTH_KV: memoryKv(),
		GITHUB_CLIENT_ID: "github-client-id",
		GITHUB_CLIENT_SECRET: "github-client-secret",
		COOKIE_ENCRYPTION_KEY: "k".repeat(32),
		GREETING: "Hello",
		ALLOWED_GITHUB_USERS: "octocat",
		...overrides,
	};
}

function makeCtx(): ExecutionContext {
	return { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
}

/** Keeps cookies between requests, like a browser. */
class CookieJar {
	private cookies = new Map<string, string>();
	store(response: Response) {
		for (const header of response.headers.getSetCookie()) {
			const [pair, ...attributes] = header.split(";");
			const index = (pair as string).indexOf("=");
			const name = (pair as string).slice(0, index).trim();
			const value = (pair as string).slice(index + 1).trim();
			const expired = attributes.some((a) => /max-age=0\b/i.test(a.trim())) || value === "";
			if (expired) this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
	}
	header(): string {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	}
}

async function pkcePair() {
	const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	return { verifier, challenge };
}

function mockGithub(login: string) {
	const realFetch = globalThis.fetch;
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.href === "https://github.com/login/oauth/access_token") {
			const body = new URLSearchParams(String(init?.body));
			expect(body.get("code")).toBe("github-code");
			expect(body.get("code_verifier")).toBeTruthy();
			return Response.json({ access_token: "github-token", token_type: "bearer" });
		}
		if (url.href === "https://api.github.com/user") {
			return Response.json({ login, name: "The Octocat" });
		}
		return realFetch(input, init);
	});
}

type Worker = ReturnType<typeof createPersonalMcp<TestEnv>>;

/** Runs the whole sign-in flow and returns the redirect back to the MCP client (or the denial page). */
async function signIn(worker: Worker, env: TestEnv, login: string) {
	const call = (request: Request) => worker.fetch(request, env, makeCtx());
	const jar = new CookieJar();

	const registration = await call(
		new Request(`${ORIGIN}/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Test Client",
				redirect_uris: [CLIENT_REDIRECT],
				token_endpoint_auth_method: "none",
			}),
		}),
	);
	expect(registration.status).toBe(201);
	const { client_id: clientId } = (await registration.json()) as { client_id: string };

	const pkce = await pkcePair();
	const authorizeUrl = new URL(`${ORIGIN}/authorize`);
	authorizeUrl.search = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: CLIENT_REDIRECT,
		state: "client-state",
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		resource: RESOURCE,
	}).toString();

	const consent = await call(new Request(authorizeUrl));
	expect(consent.status).toBe(200);
	jar.store(consent);
	const html = await consent.text();
	expect(html).toContain("Test Client");
	expect(html).toContain("localhost");
	const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
	expect(handle).toBeTruthy();

	const approve = await call(
		new Request(`${ORIGIN}/authorize`, {
			method: "POST",
			headers: { Cookie: jar.header(), "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ handle: handle as string, decision: "approve" }),
		}),
	);
	expect(approve.status).toBe(302);
	jar.store(approve);
	const githubUrl = new URL(approve.headers.get("Location") as string);
	expect(githubUrl.origin + githubUrl.pathname).toBe("https://github.com/login/oauth/authorize");
	expect(githubUrl.searchParams.get("client_id")).toBe("github-client-id");
	expect(githubUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
	expect(githubUrl.searchParams.get("code_challenge_method")).toBe("S256");

	const fetchSpy = mockGithub(login);
	try {
		const callbackUrl = new URL(`${ORIGIN}/callback`);
		callbackUrl.searchParams.set("code", "github-code");
		callbackUrl.searchParams.set("state", githubUrl.searchParams.get("state") as string);
		const callback = await call(new Request(callbackUrl, { headers: { Cookie: jar.header() } }));
		return { callback, clientId, verifier: pkce.verifier };
	} finally {
		fetchSpy.mockRestore();
	}
}

async function exchangeCode(worker: Worker, env: TestEnv, redirect: string, clientId: string, verifier: string) {
	const code = new URL(redirect).searchParams.get("code") as string;
	const response = await worker.fetch(
		new Request(`${ORIGIN}/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: CLIENT_REDIRECT,
				client_id: clientId,
				code_verifier: verifier,
				resource: RESOURCE,
			}),
		}),
		env,
		makeCtx(),
	);
	expect(response.status).toBe(200);
	return ((await response.json()) as { access_token: string }).access_token;
}

async function mcp(worker: Worker, env: TestEnv, token: string, id: number, method: string, params: unknown) {
	const response = await worker.fetch(
		new Request(RESOURCE, {
			method: "POST",
			headers: {
				Host: new URL(ORIGIN).host,
				Authorization: `Bearer ${token}`,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2025-06-18",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
		}),
		env,
		makeCtx(),
	);
	const text = await response.text();
	const json = response.headers.get("Content-Type")?.includes("text/event-stream")
		? text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => JSON.parse(line.slice(5)))
				.find((message) => message.id === id)
		: text
			? JSON.parse(text)
			: undefined;
	return { status: response.status, json };
}

describe("createPersonalMcp", () => {
	let env: TestEnv;
	let worker: Worker;

	beforeEach(() => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		env = makeEnv();
		worker = createPersonalMcp<TestEnv>({
			name: "Test MCP",
			description: "A server for tests",
			tools: [whoami, greet, fail],
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("answers unauthenticated MCP requests with 401 and points to the resource metadata", async () => {
		const response = await worker.fetch(new Request(RESOURCE, { method: "POST" }), env, makeCtx());
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toContain(
			`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
		);
	});

	it("publishes OAuth metadata", async () => {
		const resource = await worker.fetch(
			new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`),
			env,
			makeCtx(),
		);
		expect(resource.status).toBe(200);
		expect(await resource.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ORIGIN] });

		const server = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), env, makeCtx());
		expect(server.status).toBe(200);
		expect(await server.json()).toMatchObject({
			issuer: ORIGIN,
			authorization_endpoint: `${ORIGIN}/authorize`,
			token_endpoint: `${ORIGIN}/token`,
			registration_endpoint: `${ORIGIN}/register`,
		});
	});

	it("signs in an allowed account and serves its tools", async () => {
		const { callback, clientId, verifier } = await signIn(worker, env, "OctoCat");
		expect(callback.status).toBe(302);
		const redirect = callback.headers.get("Location") as string;
		expect(redirect.startsWith(`${CLIENT_REDIRECT}?`)).toBe(true);
		expect(new URL(redirect).searchParams.get("state")).toBe("client-state");

		const token = await exchangeCode(worker, env, redirect, clientId, verifier);

		const init = await mcp(worker, env, token, 1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "1.0.0" },
		});
		expect(init.status).toBe(200);
		expect(init.json.result.serverInfo.name).toBe("Test MCP");

		const list = await mcp(worker, env, token, 2, "tools/list", {});
		expect(list.json.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
			"fail",
			"greet",
			"whoami",
		]);

		const me = await mcp(worker, env, token, 3, "tools/call", { name: "whoami", arguments: {} });
		expect(JSON.parse(me.json.result.content[0].text)).toEqual({ login: "OctoCat", name: "The Octocat" });

		const hello = await mcp(worker, env, token, 4, "tools/call", { name: "greet", arguments: { name: "Mona" } });
		expect(hello.json.result.content[0].text).toBe("Hello, Mona! (from OctoCat)");

		const failing = await mcp(worker, env, token, 6, "tools/call", { name: "fail", arguments: {} });
		expect(failing.json.result.isError).toBe(true);

		const invalid = await mcp(worker, env, token, 5, "tools/call", { name: "greet", arguments: {} });
		expect(invalid.json.result?.isError ?? Boolean(invalid.json.error)).toBe(true);
	});

	it("refuses an account that is not on the allowlist", async () => {
		const { callback } = await signIn(worker, env, "intruder");
		expect(callback.status).toBe(403);
		expect(callback.headers.get("Location")).toBeNull();
		expect(await callback.text()).toContain("is not allowed to use this server");
	});

	it("stops accepting tokens once the account is removed from the allowlist", async () => {
		const { callback, clientId, verifier } = await signIn(worker, env, "octocat");
		const token = await exchangeCode(worker, env, callback.headers.get("Location") as string, clientId, verifier);

		env.ALLOWED_GITHUB_USERS = "someone-else, another";
		const response = await mcp(worker, env, token, 1, "tools/list", {});
		expect(response.status).toBe(403);

		env.ALLOWED_GITHUB_USERS = "someone-else,OCTOCAT";
		expect((await mcp(worker, env, token, 2, "tools/list", {})).status).toBe(200);
	});

	it("sends the user back to the client when they deny access", async () => {
		const call = (request: Request) => worker.fetch(request, env, makeCtx());
		const registration = await call(
			new Request(`${ORIGIN}/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none" }),
			}),
		);
		const { client_id: clientId } = (await registration.json()) as { client_id: string };
		const pkce = await pkcePair();
		const url = new URL(`${ORIGIN}/authorize`);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: CLIENT_REDIRECT,
			state: "s",
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
		}).toString();
		const jar = new CookieJar();
		const consent = await call(new Request(url));
		jar.store(consent);
		const handle = (await consent.text()).match(/name="handle" value="([^"]+)"/)?.[1] as string;
		const deny = await call(
			new Request(`${ORIGIN}/authorize`, {
				method: "POST",
				headers: { Cookie: jar.header(), "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ handle, decision: "deny" }),
			}),
		);
		expect(deny.status).toBe(302);
		const location = new URL(deny.headers.get("Location") as string);
		expect(location.searchParams.get("error")).toBe("access_denied");
	});

	it("rejects an approval posted without the browser binding cookie", async () => {
		const response = await worker.fetch(
			new Request(`${ORIGIN}/authorize`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ handle: "forged", decision: "approve" }),
			}),
			env,
			makeCtx(),
		);
		expect(response.status).toBe(400);
		expect(response.headers.get("Location")).toBeNull();
	});

	it("rejects a COOKIE_ENCRYPTION_KEY shorter than 32 characters", async () => {
		const response = await worker.fetch(
			new Request(`${ORIGIN}/authorize?response_type=code&client_id=x`),
			makeEnv({ COOKIE_ENCRYPTION_KEY: "short" }),
			makeCtx(),
		);
		expect(response.status).toBe(500);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("at least 32 characters"));
	});

	it("uses MCP_RESOURCE as the resource when it is set", async () => {
		const response = await worker.fetch(
			new Request("https://mcp.example.com/.well-known/oauth-protected-resource/mcp"),
			makeEnv({ MCP_RESOURCE: "https://mcp.example.com/mcp" }),
			makeCtx(),
		);
		expect(await response.json()).toMatchObject({ resource: "https://mcp.example.com/mcp" });
	});

	it("shows an error page for a malformed authorization request", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/authorize?client_id=unknown`), env, makeCtx());
		expect(response.status).toBe(400);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(response.headers.get("Location")).toBeNull();
	});

	it("refuses every request while ALLOWED_GITHUB_USERS is missing or empty", async () => {
		for (const value of [undefined, "", " ,, "]) {
			const response = await worker.fetch(
				new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
				makeEnv({ ALLOWED_GITHUB_USERS: value }),
				makeCtx(),
			);
			expect(response.status, String(value)).toBe(500);
			expect(await response.text()).toContain("ALLOWED_GITHUB_USERS");
		}
	});

	it("accepts allowlist entries with spaces and any case", async () => {
		env.ALLOWED_GITHUB_USERS = " monalisa ,  OCTOCAT ,";
		const { callback } = await signIn(worker, env, "OctoCat");
		expect(callback.status).toBe(302);
	});

	it("reports missing secrets without starting the sign-in", async () => {
		const response = await worker.fetch(
			new Request(`${ORIGIN}/authorize?response_type=code&client_id=x`),
			makeEnv({ GITHUB_CLIENT_SECRET: undefined }),
			makeCtx(),
		);
		expect(response.status).toBe(500);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("GITHUB_CLIENT_SECRET"));
	});
});
