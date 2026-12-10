import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalLinkIn, formField } from "../test/support/approval.js";
import mcpWorker from "./worker.js";

const ORIGIN = "http://localhost:8788";
const RESOURCE = `${ORIGIN}/mcp`;
const ADMIN = `${ORIGIN}/mcp/admin`;
const CLIENT_REDIRECT = "http://localhost:9999/callback";

/** Sends a request to the Worker through the runtime without following redirects. */
const worker = {
	fetch: (request: Request): Promise<Response> => exports.default.fetch(new Request(request, { redirect: "manual" })),
};

/** Stands in for console output the test expects. */
const silence = (): void => {
	// The message is expected and not shown.
};

/** Cookies a browser keeps between requests, by name. */
type Cookies = ReadonlyMap<string, string>;

const NO_COOKIES: Cookies = new Map();

/** Returns the cookies after a response, applying its `Set-Cookie` headers in order. */
function storeCookies(cookies: Cookies, response: Response): Cookies {
	const updates = response.headers.getSetCookie().map((header) => {
		const [pair = "", ...attributes] = header.split(";");
		const index = pair.indexOf("=");
		const value = pair.slice(index + 1).trim();
		const isRemoved = value === "" || attributes.some((attribute) => /^\s*max-age=0\b/i.test(attribute));
		return [pair.slice(0, index).trim(), isRemoved ? undefined : value] as const;
	});
	const merged = new Map<string, string | undefined>([...cookies, ...updates]);
	return new Map([...merged].filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** The `Cookie` header a browser sends with these cookies. */
function cookieHeader(cookies: Cookies): string {
	return Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; ");
}

async function pkcePair() {
	const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = btoa(String.fromCodePoint(...new Uint8Array(digest)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
	return { verifier, challenge };
}

function mockGithub(login: string) {
	const realFetch = globalThis.fetch;
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.href === "https://github.com/login/oauth/access_token") {
			const body = new URLSearchParams(await new Response(init?.body).text());
			const valid = body.get("code") === "github-code" && body.get("code_verifier");
			return Response.json(valid ? { access_token: "github-token", token_type: "bearer" } : { error: "bad_verification_code" });
		}
		return url.href === "https://api.github.com/user" ? Response.json({ login, name: "The Octocat" }) : realFetch(input, init);
	});
}

async function registerClient(): Promise<string> {
	const response = await worker.fetch(
		new Request(`${ORIGIN}/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "API Test Client",
				redirect_uris: [CLIENT_REDIRECT],
				token_endpoint_auth_method: "none",
			}),
		}),
	);
	expect(response.status).toBe(201);
	const body = await response.json<{ client_id: string; redirect_uris: string[] }>();
	expect(body.redirect_uris).toEqual([CLIENT_REDIRECT]);
	return body.client_id;
}

/** Opens the approval page for a client and returns the page and the cookies it set. */
async function openConsent(clientId: string) {
	const pkce = await pkcePair();
	const query = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: CLIENT_REDIRECT,
		state: "client-state",
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		resource: RESOURCE,
	});
	const response = await worker.fetch(new Request(`${ORIGIN}/authorize?${query.toString()}`));
	const html = await response.text();
	const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
	return { response, html, handle, verifier: pkce.verifier, cookies: storeCookies(NO_COOKIES, response) };
}

function postDecision(cookies: Cookies, handle: string, decision: "approve" | "deny") {
	return worker.fetch(
		new Request(`${ORIGIN}/authorize`, {
			method: "POST",
			headers: { Cookie: cookieHeader(cookies), "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ handle, decision }),
		}),
	);
}

/** Runs the sign-in flow up to the response of the GitHub callback. */
async function signIn(login: string) {
	const clientId = await registerClient();
	const consent = await openConsent(clientId);
	const approve = await postDecision(consent.cookies, consent.handle, "approve");
	const cookies = storeCookies(consent.cookies, approve);
	const state = new URL(approve.headers.get("Location") ?? "").searchParams.get("state") ?? "";

	const spy = mockGithub(login);
	try {
		const query = new URLSearchParams({ code: "github-code", state });
		const response = await worker.fetch(
			new Request(`${ORIGIN}/callback?${query.toString()}`, { headers: { Cookie: cookieHeader(cookies) } }),
		);
		return { response, clientId, verifier: consent.verifier };
	} finally {
		spy.mockRestore();
	}
}

/** Registers a client, signs in as octocat and returns the client's ID and access token. */
async function connectClient(): Promise<{ clientId: string; token: string }> {
	const { response, clientId, verifier } = await signIn("octocat");
	expect(response.status).toBe(302);
	const code = new URL(response.headers.get("Location") ?? "").searchParams.get("code") ?? "";
	const token = await worker.fetch(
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
	);
	expect(token.status).toBe(200);
	const body = await token.json<{ access_token: string; token_type: string }>();
	expect(body.token_type.toLowerCase()).toBe("bearer");
	return { clientId, token: body.access_token };
}

async function issueToken(): Promise<string> {
	const { token } = await connectClient();
	return token;
}

/** One JSON-RPC request to an MCP endpoint. */
interface RpcMessage {
	readonly id: number;
	readonly method: string;
	readonly params: unknown;
}

/** A tool as `tools/list` returns it. */
interface ListedTool {
	readonly name: string;
	readonly inputSchema: { readonly properties?: object };
	readonly annotations: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

/** The parts of JSON-RPC results the tests read. */
interface RpcResult {
	readonly serverInfo?: { readonly name: string };
	readonly tools?: readonly ListedTool[];
	readonly content?: readonly { readonly text: string }[];
	readonly isError?: boolean;
}

interface RpcBody {
	readonly id?: number;
	readonly result?: RpcResult;
	readonly error?: unknown;
}

function mcpRequestTo(url: string, token: string, { id, method, params }: RpcMessage): Request {
	return new Request(url, {
		method: "POST",
		headers: {
			// Real HTTP requests always carry Host; requests sent through the runtime binding do not.
			Host: new URL(ORIGIN).host,
			Authorization: `Bearer ${token}`,
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
}

/** A `tools/list` request to /mcp. */
function listToolsRequest(token: string, id: number): Request {
	return mcpRequestTo(RESOURCE, token, { id, method: "tools/list", params: {} });
}

async function readRpc(response: Response, id: number): Promise<RpcBody | undefined> {
	const text = await response.text();
	if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
		return text
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)) as RpcBody)
			.find((message) => message.id === id);
	}
	return text ? (JSON.parse(text) as RpcBody) : undefined;
}

async function rpcTo(url: string, token: string, message: RpcMessage) {
	const response = await worker.fetch(mcpRequestTo(url, token, message));
	return { status: response.status, body: await readRpc(response, message.id) };
}

/** Sends a JSON-RPC request to /mcp. */
function rpc(token: string, id: number, method: string, params: unknown) {
	return rpcTo(RESOURCE, token, { id, method, params });
}

/** Sends a JSON-RPC request to the admin MCP endpoint. */
function adminRpc(token: string, method: string, params: unknown) {
	return rpcTo(ADMIN, token, { id: 1, method, params });
}

/** The text of the first content part of a tool result. */
function firstText(body: RpcBody | undefined): string {
	return body?.result?.content?.at(0)?.text ?? "";
}

/** The sorted names of the tools in a `tools/list` result. */
function toolNames(body: RpcBody | undefined): string[] {
	return (body?.result?.tools ?? []).map((tool) => tool.name).toSorted((a, b) => a.localeCompare(b));
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuth metadata", () => {
	it("publishes the protected resource metadata", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			resource: RESOURCE,
			authorization_servers: [ORIGIN],
			resource_name: "API Test MCP",
		});
	});

	it("publishes the authorization server metadata", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
		expect(response.status).toBe(200);
		const body = await response.json<Record<string, unknown>>();
		expect(body).toMatchObject({
			issuer: ORIGIN,
			authorization_endpoint: `${ORIGIN}/authorize`,
			token_endpoint: `${ORIGIN}/token`,
			registration_endpoint: `${ORIGIN}/register`,
		});
		expect(body.code_challenge_methods_supported).toContain("S256");
	});
});

describe("client registration", () => {
	it("registers a public client", async () => {
		expect(await registerClient()).toMatch(/\S+/);
	});

	it("rejects a registration without redirect URIs", async () => {
		const response = await worker.fetch(
			new Request(`${ORIGIN}/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ client_name: "No redirect" }),
			}),
		);
		expect(response.status).toBe(400);
	});
});

describe("approval page", () => {
	it("shows the client, where access goes, and cannot be framed", async () => {
		const { response, html, handle } = await openConsent(await registerClient());
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/html");
		expect(response.headers.get("X-Frame-Options")).toBe("DENY");
		expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
		expect(html).toContain("API Test Client");
		expect(html).toContain("API Test MCP");
		expect(html).toContain("app on your computer");
		expect(handle).not.toBe("");
	});

	it("sends the browser to GitHub after approval", async () => {
		const { handle, cookies } = await openConsent(await registerClient());
		const response = await postDecision(cookies, handle, "approve");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe("https://github.com/login/oauth/authorize");
		expect(location.searchParams.get("client_id")).toBe("test-github-client-id");
		expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
		expect(location.searchParams.get("code_challenge_method")).toBe("S256");
		expect(location.searchParams.get("scope")).toBeNull();
	});

	it("returns access_denied to the client when the user denies", async () => {
		const { handle, cookies } = await openConsent(await registerClient());
		const response = await postDecision(cookies, handle, "deny");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
		expect(location.searchParams.get("error")).toBe("access_denied");
		expect(location.searchParams.get("state")).toBe("client-state");
	});

	it("refuses an approval without the browser binding cookie", async () => {
		const { handle } = await openConsent(await registerClient());
		const response = await postDecision(NO_COOKIES, handle, "approve");
		expect(response.status).toBe(400);
		expect(response.headers.get("Location")).toBeNull();
	});

	it("refuses to reuse an approval", async () => {
		const { handle, cookies } = await openConsent(await registerClient());
		const first = await postDecision(cookies, handle, "approve");
		expect(first.status).toBe(302);
		const second = await postDecision(cookies, handle, "approve");
		expect(second.status).toBe(400);
	});
});

describe("GitHub callback", () => {
	it("returns an authorization code to the client for an allowed account", async () => {
		const { response } = await signIn("OctoCat");
		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe(CLIENT_REDIRECT);
		expect(location.searchParams.get("code")).toBeTruthy();
		expect(location.searchParams.get("state")).toBe("client-state");
	});

	it("denies an account that is not on the allowlist", async () => {
		vi.spyOn(console, "warn").mockImplementation(silence);
		const { response } = await signIn("intruder");
		expect(response.status).toBe(403);
		expect(response.headers.get("Location")).toBeNull();
		expect(await response.text()).toContain("is not allowed to use this server");
	});

	it("rejects a callback without a valid state", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/callback?code=github-code&state=forged`));
		expect(response.status).toBe(400);
	});
});

describe("token endpoint", () => {
	it("issues an access token for a valid code", async () => {
		expect(await issueToken()).toMatch(/\S+/);
	});

	it("rejects an invalid code", async () => {
		const body = new URLSearchParams({
			grant_type: "authorization_code",
			code: "invalid",
			redirect_uri: CLIENT_REDIRECT,
			client_id: await registerClient(),
			code_verifier: "x".repeat(43),
		});
		const response = await worker.fetch(
			new Request(`${ORIGIN}/token`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body,
			}),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: "invalid_grant" });
	});
});

describe("MCP endpoint", () => {
	it("answers unauthenticated requests with 401 and a challenge", async () => {
		const response = await worker.fetch(new Request(RESOURCE, { method: "POST" }));
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toContain(
			`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
		);
	});

	it("rejects an unknown token", async () => {
		const response = await worker.fetch(listToolsRequest("not-a-token", 1));
		expect(response.status).toBe(401);
	});

	it("serves initialize, tools/list and tools/call to an allowed account", async () => {
		const token = await issueToken();

		const init = await rpc(token, 1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "api-test", version: "1.0.0" },
		});
		expect(init).toMatchObject({ status: 200 });
		expect(init.body?.result?.serverInfo?.name).toBe("API Test MCP");

		const list = await rpc(token, 2, "tools/list", {});
		const tools = list.body?.result?.tools ?? [];
		expect(toolNames(list.body)).toEqual(["connect", "greet", "whoami"]);
		expect(tools.find((tool) => tool.name === "greet")?.inputSchema.properties).toHaveProperty("name");
		const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
		expect(annotations).toEqual({
			whoami: { title: "Who am I", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
			greet: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
			connect: { readOnlyHint: false, destructiveHint: false },
		});

		const me = await rpc(token, 3, "tools/call", { name: "whoami", arguments: {} });
		expect(JSON.parse(firstText(me.body))).toEqual({ login: "octocat", name: "The Octocat" });

		const hello = await rpc(token, 4, "tools/call", { name: "greet", arguments: { name: "Mona" } });
		expect(firstText(hello.body)).toBe("Hello, Mona! (from octocat)");
	});

	it("reports invalid tool input as an error", async () => {
		const token = await issueToken();
		const missing = await rpc(token, 1, "tools/call", { name: "greet", arguments: {} });
		expect(missing.body?.result?.isError ?? Boolean(missing.body?.error)).toBe(true);
		const wrongType = await rpc(token, 2, "tools/call", { name: "greet", arguments: { name: 42 } });
		expect(wrongType.body?.result?.isError ?? Boolean(wrongType.body?.error)).toBe(true);
	});

	it("reports an unknown tool as an error", async () => {
		const token = await issueToken();
		const unknown = await rpc(token, 1, "tools/call", { name: "nope", arguments: {} });
		expect(unknown.body?.result?.isError ?? Boolean(unknown.body?.error)).toBe(true);
	});

	it("stops serving an account once it is removed from the allowlist", async () => {
		const token = await issueToken();
		const removed = { ...env, ALLOWED_GITHUB_USERS: "monalisa" };
		const response = await mcpWorker.fetch(listToolsRequest(token, 1), removed, createExecutionContext());
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ error: "access_denied" });

		const restored = { ...env, ALLOWED_GITHUB_USERS: "OCTOCAT" };
		const again = await mcpWorker.fetch(listToolsRequest(token, 2), restored, createExecutionContext());
		expect(again.status).toBe(200);
	});

	it("refuses every request while ALLOWED_GITHUB_USERS is empty", async () => {
		vi.spyOn(console, "error").mockImplementation(silence);
		const token = await issueToken();
		const refuses = async (value: string) => {
			const broken = { ...env, ALLOWED_GITHUB_USERS: value };
			const mcpResponse = await mcpWorker.fetch(listToolsRequest(token, 1), broken, createExecutionContext());
			expect(mcpResponse.status).toBe(500);
			const metadata = await mcpWorker.fetch(
				new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
				broken,
				createExecutionContext(),
			);
			expect(metadata.status).toBe(500);
			expect(await metadata.text()).toContain("ALLOWED_GITHUB_USERS");
		};
		await refuses("");
		await refuses(" , ");
	});
});

describe("routes", () => {
	it("serve a link from a tool to the signed-in account and verify the state on the callback", async () => {
		const token = await issueToken();
		const result = await rpc(token, 1, "tools/call", { name: "connect", arguments: {} });
		const link = firstText(result.body);
		expect(link.startsWith(`${ORIGIN}/oauth/service/start?link=`)).toBe(true);

		const start = await worker.fetch(new Request(link, { redirect: "manual" }));
		expect(start.status).toBe(302);
		const state = new URL(start.headers.get("Location") ?? "").searchParams.get("state") ?? "";

		const callback = await worker.fetch(new Request(`${ORIGIN}/oauth/service/callback?state=${encodeURIComponent(state)}`));
		expect(await callback.text()).toBe("Connected for octocat");
		const forged = await worker.fetch(new Request(`${ORIGIN}/oauth/service/callback?state=forged.value`));
		expect(forged.status).toBe(400);
	});

	it("refuse a signed-in route without a link", async () => {
		const response = await worker.fetch(new Request(`${ORIGIN}/oauth/service/start`, { redirect: "manual" }));
		expect(response.status).toBe(403);
	});
});

/** The parts of a 2026-07-28 tool call reply that the tests read. */
interface ModernBody {
	readonly result?: RpcResult & {
		readonly resultType?: string;
		readonly requestState?: string;
		readonly inputRequests?: Record<string, { readonly params: { readonly message: string } }>;
	};
}

/** Calls `revoke_client` as a 2026-07-28 client that can ask the person. */
function modernRevoke(token: string, clientId: string, extra: Record<string, unknown> = {}) {
	return modernAdminCall(token, { name: "revoke_client", args: { client_id: clientId } }, extra);
}

/** Calls an admin tool as a 2026-07-28 client that can ask the person. */
async function modernAdminCall(
	token: string,
	tool: { readonly name: string; readonly args: Record<string, unknown> },
	extra: Record<string, unknown> = {},
) {
	const response = await worker.fetch(
		new Request(ADMIN, {
			method: "POST",
			headers: {
				Host: new URL(ORIGIN).host,
				Authorization: `Bearer ${token}`,
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/call",
				"Mcp-Name": tool.name,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: tool.name,
					arguments: tool.args,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
						"io.modelcontextprotocol/clientInfo": { name: "api-test", version: "1.0.0" },
					},
					...extra,
				},
			}),
		}),
	);
	expect(response.status).toBe(200);
	const text = await response.text();
	const data = text.split("\n").find((line) => line.startsWith("data:"));
	return JSON.parse(data === undefined ? text : data.slice(5)) as ModernBody;
}

/** Calls `revoke_client`, which asks for approval, and answers the question with `answer`. */
async function revokeWithAnswer(token: string, clientId: string, answer: Record<string, unknown>) {
	const asked = await modernRevoke(token, clientId);
	expect(asked.result?.resultType).toBe("input_required");
	const body = await modernRevoke(token, clientId, {
		inputResponses: { confirm: answer },
		requestState: asked.result?.requestState,
	});
	return { asked, isError: body.result?.isError, text: body.result?.content?.at(0)?.text ?? "" };
}

const APPROVE = { action: "accept", content: { approve: true } };

/** Calls an admin tool and returns its result. */
async function adminTool(token: string, name: string, args: Record<string, unknown> = {}) {
	const response = await adminRpc(token, "tools/call", { name, arguments: args });
	expect(response.status).toBe(200);
	return { isError: response.body?.result?.isError, text: firstText(response.body) };
}

describe("admin MCP", () => {
	it("lists only the admin tools, which /mcp does not list", async () => {
		const token = await issueToken();
		const admin = await adminRpc(token, "tools/list", {});
		const tools = admin.body?.result?.tools ?? [];
		const hints = tools.map((tool) => [tool.name, [tool.annotations.readOnlyHint, tool.annotations.destructiveHint]]);
		expect(Object.fromEntries(hints)).toEqual({
			list_clients: [true, false],
			recent_tool_calls: [true, false],
			rate_limit_status: [true, false],
			revoke_client: [false, true],
			create_api_key: [false, false],
			list_api_keys: [true, false],
			revoke_api_key: [false, true],
		});
		const own = await rpc(token, 2, "tools/list", {});
		expect(toolNames(own.body)).toEqual(["connect", "greet", "whoami"]);
	});

	it("answers unauthenticated requests with 401", async () => {
		const response = await worker.fetch(new Request(ADMIN, { method: "POST" }));
		expect(response.status).toBe(401);
	});

	it("records tool calls without their input or output", async () => {
		const { clientId, token } = await connectClient();
		await rpc(token, 1, "tools/call", { name: "greet", arguments: { name: "secret-input-value" } });
		const read = async (attempt = 0): Promise<{ readonly calls: readonly Record<string, unknown>[] }> => {
			const result = await adminTool(token, "recent_tool_calls", { tool: "greet", client_id: clientId });
			const log = JSON.parse(result.text || "{}") as { readonly calls: readonly Record<string, unknown>[] };
			if (log.calls.length > 0 || attempt > 20) return log;
			await new Promise((resolve) => setTimeout(resolve, 50));
			return read(attempt + 1);
		};
		const { calls } = await read();
		expect(calls[0]).toMatchObject({ login: "octocat", clientId, tool: "greet", effect: "read", outcome: "ok" });
		expect(Object.keys(calls[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(["at", "clientId", "durationMs", "effect", "login", "outcome", "tool"]);
		expect(JSON.stringify(calls)).not.toContain("secret-input-value");
		expect(JSON.stringify(calls)).not.toContain("Hello");
	});

	it("refuses tool calls over the rate limit with an error result", async () => {
		const token = await issueToken();
		const callFrom = async (id: number): Promise<readonly (RpcBody | undefined)[]> => {
			if (id > 6) return [];
			const { body } = await rpc(token, id, "tools/call", { name: "whoami", arguments: {} });
			return [body, ...(await callFrom(id + 1))];
		};
		const results = await callFrom(1);
		expect(results.slice(0, 5).every((body) => !body?.result?.isError)).toBe(true);
		expect(results[5]?.result?.isError).toBe(true);
		expect(firstText(results[5])).toContain("Rate limit reached: at most 5 tool calls per 60 seconds");
		const limit = await adminTool(await issueToken(), "rate_limit_status");
		const status = JSON.parse(limit.text || "{}") as unknown;
		expect(status).toMatchObject({ limit: 5, periodSeconds: 60, enforced: true, callLogEnabled: true });
	});

	it("does not revoke a client without a person's approval, and records why", async () => {
		const admin = await connectClient();
		const other = await connectClient();
		const linked = await adminTool(admin.token, "revoke_client", { client_id: other.clientId });
		expect(linked.text).toContain(`${ORIGIN}/approve?request=`);
		const declined = await revokeWithAnswer(admin.token, other.clientId, { action: "decline" });
		expect(declined.text).toContain("the person did not approve it");
		const stillConnected = await rpc(other.token, 1, "tools/list", {});
		expect(stillConnected.status).toBe(200);
		const read = async (attempt = 0): Promise<readonly { readonly outcome: string }[]> => {
			const result = await adminTool(admin.token, "recent_tool_calls", { tool: "revoke_client", client_id: admin.clientId });
			const { calls } = JSON.parse(result.text || "{}") as { readonly calls: readonly { readonly outcome: string }[] };
			if (calls.length >= 3 || attempt > 20) return calls;
			await new Promise((resolve) => setTimeout(resolve, 50));
			return read(attempt + 1);
		};
		const calls = await read();
		expect(calls.map((call) => call.outcome)).toEqual(["declined", "confirmation_requested", "approval_link_issued"]);
	});

	it("serves /mcp to a personal API key as a separate client, but never /mcp/admin", async () => {
		const owner = await connectClient();
		const label = `api-test-${crypto.randomUUID().slice(0, 8)}`;
		const asked = await modernAdminCall(owner.token, { name: "create_api_key", args: { label } });
		const created = await modernAdminCall(owner.token, { name: "create_api_key", args: { label } }, { inputResponses: { confirm: APPROVE }, requestState: asked.result?.requestState });
		const { key, clientId } = JSON.parse(created.result?.content?.at(0)?.text ?? "{}") as { readonly key: string; readonly clientId: string };
		expect(key).toMatch(/^pmk_/);
		const me = await rpc(key, 1, "tools/call", { name: "whoami", arguments: {} });
		expect(JSON.parse(firstText(me.body))).toEqual({ login: "octocat", name: "octocat" });
		const admin = await adminRpc(key, "tools/list", {});
		expect(admin.status).toBe(401);
		const read = async (attempt = 0): Promise<readonly { readonly clientId: string }[]> => {
			const result = await adminTool(owner.token, "recent_tool_calls", { tool: "whoami", client_id: clientId });
			const { calls } = JSON.parse(result.text || "{}") as { readonly calls: readonly { readonly clientId: string }[] };
			if (calls.length > 0 || attempt > 20) return calls;
			await new Promise((resolve) => setTimeout(resolve, 50));
			return read(attempt + 1);
		};
		const calls = await read();
		expect(calls.map((call) => call.clientId)).toEqual([clientId]);
	});

	it("revokes a client for a client that cannot ask, once the person approves the link in a signed-in browser", async () => {
		const admin = await connectClient();
		const other = await connectClient();
		const issued = await adminTool(admin.token, "revoke_client", { client_id: other.clientId });
		const link = approvalLinkIn(issued.text);
		const start = await worker.fetch(new Request(link, { headers: { Authorization: `Bearer ${admin.token}` } }));
		expect(start.status).toBe(302);
		const github = new URL(start.headers.get("Location") ?? "");
		const loginCookies = storeCookies(NO_COOKIES, start);
		const spy = mockGithub("octocat");
		const query = new URLSearchParams({ code: "github-code", state: github.searchParams.get("state") ?? "" });
		const callback = await worker.fetch(new Request(`${ORIGIN}/callback?${query.toString()}`, { headers: { Cookie: cookieHeader(loginCookies) } }));
		spy.mockRestore();
		expect(callback.status).toBe(302);
		const cookies = storeCookies(loginCookies, callback);
		const page = await worker.fetch(new Request(link, { headers: { Cookie: cookieHeader(cookies) } }));
		const html = await page.text();
		expect(html).toContain(`Disconnect the MCP client ${other.clientId}?`);
		const form = new URLSearchParams({ request: formField(html, "request"), csrf: formField(html, "csrf"), decision: "approve" });
		const post = (headers: Record<string, string>) =>
			worker.fetch(new Request(`${ORIGIN}/approve`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: form }));
		const withToken = await post({ Origin: ORIGIN, Authorization: `Bearer ${admin.token}` });
		expect(withToken.status).toBe(403);
		const approved = await post({ Origin: ORIGIN, Cookie: cookieHeader(cookies) });
		expect(approved.status).toBe(200);
		const revoked = await adminTool(admin.token, "revoke_client", { client_id: other.clientId });
		expect(revoked.text).toContain(`Revoked client ${other.clientId}`);
		const otherList = await rpc(other.token, 1, "tools/list", {});
		expect(otherList.status).toBe(401);
		const read = async (attempt = 0): Promise<readonly { readonly outcome: string }[]> => {
			const result = await adminTool(admin.token, "recent_tool_calls", { tool: "revoke_client", client_id: admin.clientId });
			const { calls } = JSON.parse(result.text || "{}") as { readonly calls: readonly { readonly outcome: string }[] };
			if (calls.length >= 3 || attempt > 20) return calls;
			await new Promise((resolve) => setTimeout(resolve, 50));
			return read(attempt + 1);
		};
		const outcomes = await read();
		expect(outcomes.map((call) => call.outcome)).toEqual(["ok", "approved_via_link", "approval_link_issued"]);
	});

	it("revokes another client, whose token then gets 401, and refuses to revoke itself", async () => {
		const admin = await connectClient();
		const other = await connectClient();
		const self = await revokeWithAnswer(admin.token, admin.clientId, APPROVE);
		expect(self.isError).toBe(true);
		const revoked = await revokeWithAnswer(admin.token, other.clientId, APPROVE);
		expect(revoked.asked.result?.inputRequests?.confirm?.params.message).toContain(`Disconnect the MCP client ${other.clientId}?`);
		expect(revoked.text).toContain(`Revoked client ${other.clientId}`);
		const otherList = await rpc(other.token, 1, "tools/list", {});
		expect(otherList.status).toBe(401);
		const adminList = await rpc(admin.token, 2, "tools/list", {});
		expect(adminList.status).toBe(200);
		const list = await adminTool(admin.token, "list_clients");
		const clients = JSON.parse(list.text || "[]") as { clientId: string }[];
		expect(clients.map((client) => client.clientId)).not.toContain(other.clientId);
	});
});
