import { type OAuthHelpers, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { env as runtimeEnv } from "cloudflare:workers";
import { ALLOWLIST_VARIABLE, isAllowedLogin, parseAllowlist } from "./allowlist.js";
import { apiKeyClientId, apiKeyOf, apiKeyStoreFor, authenticateApiKey } from "./api-keys.js";
import { approvalStoreFor } from "./approval.js";
import { handleApprovalPage } from "./approval-page.js";
import { BUILD } from "./build.js";
import { callLogFor } from "./calls.js";
import { type AuthSecrets, createAuthApp } from "./auth-app.js";
import { type PersonalMcpConfig, type ResolvedConfig, resolveConfig } from "./config.js";
import { type Effects, type Fetch, runtimeEffects } from "./effects.js";
import { configError } from "./errors.js";
import { err, ok, type Result } from "./result.js";
import { findRoute, type RouteDefinition, runRoute } from "./routes.js";
import { type ClientDirectory, emptyClientDirectory, oauthClientDirectory } from "./clients.js";
import { MCP_PATH, serveMcp } from "./serve.js";
import { buildLink } from "./signing.js";
import { type GitHubUser, type ToolContext } from "./tool.js";

export { MCP_PATH } from "./serve.js";

/** Bindings, variables and secrets the Worker needs. */
export interface PersonalMcpEnv {
	/** KV namespace for OAuth clients, grants and tokens. */
	readonly OAUTH_KV: KVNamespace;
	/** Comma-separated GitHub usernames allowed to connect, for example `octocat,monalisa`. Required. */
	readonly ALLOWED_GITHUB_USERS?: string;
	/** Client ID of your GitHub OAuth app. */
	readonly GITHUB_CLIENT_ID?: string;
	/** Client secret of your GitHub OAuth app. */
	readonly GITHUB_CLIENT_SECRET?: string;
	/** Random string of at least 32 characters, for example from `openssl rand -hex 32`. */
	readonly COOKIE_ENCRYPTION_KEY?: string;
	/** Public URL of the MCP endpoint. Defaults to `<request origin>/mcp`. */
	readonly MCP_RESOURCE?: string;
}

/** The Worker. Use it as the default export of your entry point. */
export interface PersonalMcpWorker<Env = Cloudflare.Env> {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}

const MIN_COOKIE_KEY_LENGTH = 32;

/** Reads the sign-in secrets from the environment. */
export function readSecrets(env: PersonalMcpEnv): Result<AuthSecrets> {
	const {
		GITHUB_CLIENT_ID: githubClientId,
		GITHUB_CLIENT_SECRET: githubClientSecret,
		COOKIE_ENCRYPTION_KEY: cookieEncryptionKey,
	} = env;
	if (!githubClientId || !githubClientSecret || !cookieEncryptionKey) {
		const secrets = [
			["GITHUB_CLIENT_ID", githubClientId],
			["GITHUB_CLIENT_SECRET", githubClientSecret],
			["COOKIE_ENCRYPTION_KEY", cookieEncryptionKey],
		] as const;
		const missing = secrets.filter(([, value]) => !value).map(([name]) => name);
		return err(`[personal-mcp] Missing secret(s): ${missing.join(", ")}`);
	}
	return cookieEncryptionKey.length < MIN_COOKIE_KEY_LENGTH
		? err(`[personal-mcp] COOKIE_ENCRYPTION_KEY must be at least ${MIN_COOKIE_KEY_LENGTH} characters`)
		: ok({ githubClientId, githubClientSecret, cookieEncryptionKey });
}

const allowlistOf = (env: unknown) => parseAllowlist((env as PersonalMcpEnv).ALLOWED_GITHUB_USERS);

/** The public URL of the MCP endpoint for a request: `MCP_RESOURCE` when it is set, otherwise `<request origin>/mcp`. */
export const resourceFor = (request: Request, env: unknown): string => {
	const configured = (env as PersonalMcpEnv).MCP_RESOURCE;
	return configured === undefined || configured === "" ? new URL(MCP_PATH, request.url).href : configured;
};

const misconfigured = (): Response =>
	new Response(`The server is not configured: ${ALLOWLIST_VARIABLE} is missing or invalid. Check its logs.`, {
		status: 500,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});

const invalidApiKey = (): Response =>
	Response.json(
		{ error: "invalid_token", error_description: "The API key is not valid, has expired, or is not accepted here." },
		{ status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
	);

const accessDenied = (): Response =>
	Response.json(
		{ error: "access_denied", error_description: "This account is not allowed to use this server." },
		{ status: 403 },
	);

/** Returns `create(key)`, computed once per key. */
function memoize<T>(create: (key: string) => T): (key: string) => T {
	const cache = new Map<string, T>();
	return (key) => {
		const cached = cache.get(key);
		if (cached !== undefined) {
			return cached;
		}
		const created = create(key);
		cache.set(key, created);
		return created;
	};
}

/** Builds the Worker from a validated configuration and the given side effects. */
export function buildWorker<Env>(resolved: ResolvedConfig<Env>, effects: Effects): PersonalMcpWorker<Env> {
	const apiHandler = {
		fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
			// Checked on every request, so removing an account from the allowlist
			// also stops the tokens it was issued earlier.
			const user = (ctx as ExecutionContext & { props?: Partial<GitHubUser> }).props;
			const allowlist = allowlistOf(env);
			if (!user || !allowlist.ok || !isAllowedLogin(user.login, allowlist.value)) {
				return Promise.resolve(accessDenied());
			}
			const signedIn: GitHubUser = { login: String(user.login), name: String(user.name ?? user.login) };
			const auth = (ctx as ExecutionContext & { auth?: { readonly clientId?: string } }).auth;
			const clientId = auth?.clientId ?? "unknown";
			const helpers = (env as { readonly OAUTH_PROVIDER?: OAuthHelpers }).OAUTH_PROVIDER;
			return serveAs({ request, env, ctx }, signedIn, {
				clientId,
				clients: helpers ? oauthClientDirectory(helpers, allowlist.value) : emptyClientDirectory,
				linksOnly: resolved.linkApprovalClients.includes(clientId),
			});
		},
	};

	/** Serves an MCP request as `user`, from the client `client.clientId`. */
	function serveAs(
		call: { readonly request: Request; readonly env: Env; readonly ctx: ExecutionContext },
		user: GitHubUser,
		client: { readonly clientId: string; readonly clients: ClientDirectory; readonly linksOnly: boolean },
	): Promise<Response> {
		const { request, env } = call;
		const origin = new URL(resourceFor(request, env)).origin;
		const key = (env as PersonalMcpEnv).COOKIE_ENCRYPTION_KEY ?? "";
		const link = (path: string, params?: Readonly<Record<string, string>>) => buildLink(effects, { key, origin, user, path, params });
		return serveMcp({ ...call, config: resolved, context: { user, env, link }, ...client, effects, signingKey: key, origin });
	}

	/**
	 * Serves `/mcp` to a personal API key. Its tool calls are recorded as client `apikey:<label>`,
	 * and calls that need approval always use the approval page.
	 */
	async function serveApiKey(call: { readonly request: Request; readonly env: Env; readonly ctx: ExecutionContext }, key: string, allowlist: readonly string[]) {
		const store = apiKeyStoreFor(call.env);
		const isAccepted = resolved.apiKeys && new URL(call.request.url).pathname === MCP_PATH && store !== undefined;
		const record = isAccepted
			? await authenticateApiKey(store, effects, { key, allowlist, touch: (work) => { call.ctx.waitUntil(work); } })
			: undefined;
		if (!record) {
			return invalidApiKey();
		}
		const user: GitHubUser = { login: record.login, name: record.login };
		return serveAs(call, user, { clientId: apiKeyClientId(record.label), clients: emptyClientDirectory, linksOnly: true });
	}

	const authApp = createAuthApp<Env>({
		server: { name: resolved.name, description: resolved.description },
		allowlist: (env) => {
			const allowlist = allowlistOf(env);
			return allowlist.ok ? allowlist.value : [];
		},
		secrets: (env) => readSecrets(env as PersonalMcpEnv),
		effects,
	});

	/** Serves the approval page for approval links, or `undefined` for other requests. */
	const approvalPage = (request: Request, env: Env, secrets: AuthSecrets): Promise<Response | undefined> => {
		const allowlist = allowlistOf(env);
		return handleApprovalPage(request, {
			server: { name: resolved.name },
			key: secrets.cookieEncryptionKey,
			effects,
			store: approvalStoreFor(env, effects.now),
			identity: {
				kind: "github",
				clientId: secrets.githubClientId,
				clientSecret: secrets.githubClientSecret,
				allowlist: allowlist.ok ? allowlist.value : [],
			},
			calls: callLogFor(env, effects.now),
		});
	};

	const defaultHandler = async (request: Request, env: Env): Promise<Response> => {
		const route = findRoute(resolved.routes, request);
		const secrets = readSecrets(env as PersonalMcpEnv);
		const approval = !route && secrets.ok ? await approvalPage(request, env, secrets.value) : undefined;
		if (approval) {
			return approval;
		}
		if (!route) {
			return authApp(request, env as never);
		}
		if (!secrets.ok) {
			effects.log.error(secrets.error);
			return new Response("The server is not configured correctly. Check its logs.", { status: 500 });
		}
		return runRoute(route, request, env, { key: secrets.value.cookieEncryptionKey, effects });
	};

	const providerFor = memoize(
		(resource) =>
			new OAuthProvider<Env>({
				apiRoute: MCP_PATH,
				apiHandler,
				defaultHandler: { fetch: (request, env) => defaultHandler(request, env) },
				authorizeEndpoint: "/authorize",
				tokenEndpoint: "/token",
				clientRegistrationEndpoint: "/register",
				clientIdMetadataDocumentEnabled: true,
				resourceMetadata: { resource, resource_name: resolved.name },
			}),
	);

	return {
		fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
			const allowlist = allowlistOf(env);
			if (!allowlist.ok) {
				effects.log.error(allowlist.error);
				return Promise.resolve(misconfigured());
			}
			const apiKey = apiKeyOf(request);
			return apiKey !== undefined && new URL(request.url).pathname.startsWith(MCP_PATH)
				? serveApiKey({ request, env, ctx }, apiKey, allowlist.value)
				: providerFor(resourceFor(request, env)).fetch(request, env, ctx);
		},
	};
}

/**
 * Builds a Cloudflare Worker that serves an MCP server at `/mcp`,
 * protected by OAuth 2.1, GitHub sign-in and the allowlist in `ALLOWED_GITHUB_USERS`.
 *
 * Throws `PersonalMcpConfigError` when the configuration is invalid or `ALLOWED_GITHUB_USERS`
 * lists no valid GitHub username, so the Worker does not start.
 * The allowlist is read again on every request, so changing the secret takes effect at once.
 * @example
 * ```ts
 * import { createPersonalMcp, whoami } from "personal-mcp";
 * import { greet } from "./tools/greet";
 *
 * export default createPersonalMcp({
 *   name: "My MCP",
 *   tools: [whoami, greet],
 * });
 * ```
 */
export function createPersonalMcp<Env = Cloudflare.Env>(config: PersonalMcpConfig<Env>): PersonalMcpWorker<Env> {
	const worker = startWorker(config);
	if (!worker.ok) {
		// eslint-disable-next-line functional/no-throw-statements -- the Workers runtime stops a Worker from starting only when its entry point throws
		throw configError(worker.error);
	}
	return worker.value;
}

/** Validates the configuration and the allowlist, then builds the Worker with the real side effects. */
function startWorker<Env>(config: PersonalMcpConfig<Env>): Result<PersonalMcpWorker<Env>> {
	const resolved = resolveConfig(config);
	if (!resolved.ok) {
		return err(resolved.error);
	}
	// Outside the Workers runtime there may be no environment to check yet.
	const startupEnv = runtimeEnv as Partial<PersonalMcpEnv> | undefined;
	const allowlist = startupEnv ? allowlistOf(startupEnv) : ok([]);
	if (!allowlist.ok) {
		return err(allowlist.error);
	}
	runtimeEffects.log.info(`${BUILD}: serving "${resolved.value.name}"`);
	return ok(buildWorker(resolved.value, runtimeEffects));
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;
	const { z } = await import("zod");
	const { defineTool } = await import("./tool.js");
	const { whoami } = await import("./tools/whoami.js");
	const { isPersonalMcpConfigError } = await import("./errors.js");
	const { memoryKv } = await import("../test/support/memory-kv.js");
	const { defineRoute } = await import("./routes.js");
	const { approvalLinkIn, formField } = await import("../test/support/approval.js");

	const ORIGIN = "http://localhost:8788";
	const RESOURCE = `${ORIGIN}/mcp`;
	const CLIENT_REDIRECT = "http://localhost:9999/callback";

	interface TestEnv extends PersonalMcpEnv {
		GREETING: string;
	}

	/** The part of a JSON-RPC response that the tests read. */
	interface RpcResponse {
		readonly id?: number;
		readonly result?: {
			readonly serverInfo?: { readonly name?: string };
			readonly tools?: readonly { readonly name: string }[];
			readonly content?: readonly { readonly type: string; readonly text: string }[];
			readonly isError?: boolean;
		};
		readonly error?: unknown;
	}

	const greet = defineTool({
		name: "greet",
		description: "Greets someone with the configured greeting.",
		effect: "read",
		input: z.object({ name: z.string() }),
		run: ({ name }, { env, user }: ToolContext<TestEnv>) => `${env.GREETING}, ${name}! (from ${user.login})`,
	});

	const fail = defineTool<undefined, TestEnv>({
		name: "fail",
		description: "Always throws.",
		effect: "destructive",
		run: () => Promise.reject(new Error("boom")),
	});

	const makeEnv = (overrides: Partial<TestEnv> = {}): TestEnv => ({
		OAUTH_KV: memoryKv(),
		GITHUB_CLIENT_ID: "github-client-id",
		GITHUB_CLIENT_SECRET: "github-client-secret",
		COOKIE_ENCRYPTION_KEY: "k".repeat(32),
		GREETING: "Hello",
		ALLOWED_GITHUB_USERS: "octocat",
		...overrides,
	});

	const makeCtx = (): ExecutionContext =>
		({
			waitUntil: () => {
				// The tests do not wait for background work.
			},
			passThroughOnException: () => {
				// The tests have no origin to fall back to.
			},
			props: {},
		}) as unknown as ExecutionContext;

	/** Reads one `Set-Cookie` header. */
	const parseSetCookie = (header: string) => {
		const [pair = "", ...attributes] = header.split(";");
		const index = pair.indexOf("=");
		const value = pair.slice(index + 1).trim();
		return {
			name: pair.slice(0, index).trim(),
			value,
			isExpired: attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim())) || value === "",
		};
	};

	/** Keeps cookies between requests, like a browser. Returns a new jar for each response. */
	const storeCookies = (jar: ReadonlyMap<string, string>, response: Response): ReadonlyMap<string, string> => {
		const updates = response.headers.getSetCookie().map((header) => parseSetCookie(header));
		const latest = updates.filter(
			(update, index) => updates.findLastIndex((other) => other.name === update.name) === index,
		);
		const kept = [...jar].filter(([name]) => latest.every((update) => update.name !== name));
		const added = latest.filter((update) => !update.isExpired).map((update) => [update.name, update.value] as const);
		return new Map([...kept, ...added]);
	};

	const cookieHeader = (jar: ReadonlyMap<string, string>): string =>
		[...jar].map(([name, value]) => `${name}=${value}`).join("; ");

	/**
	 * A fake GitHub. The authorization code is `github-code:<login>`, and the access token
	 * it is exchanged for reads back as that account.
	 */
	const fakeGithub: Fetch = (url, init) => Promise.resolve(fakeGithubResponse(url, init));

	/** What the fake GitHub answers to one request. */
	const fakeGithubResponse = (url: string, init?: RequestInit): Response => {
		if (url === "https://github.com/login/oauth/access_token") {
			const body = new URLSearchParams(init?.body as URLSearchParams | undefined);
			expect(body.get("code_verifier")).toBeTruthy();
			const code = body.get("code") ?? "";
			return Response.json(
				code.startsWith("github-code:")
					? { access_token: `token:${code.slice("github-code:".length)}`, token_type: "bearer" }
					: { error: "bad_verification_code" },
			);
		}
		if (url === "https://api.github.com/user") {
			const login = new Headers(init?.headers).get("Authorization")?.replace("Bearer token:", "");
			return Response.json({ login, name: "The Octocat" });
		}
		return new Response("not found", { status: 404 });
	};

	const setup = (options: { readonly adminMcp?: boolean; readonly apiKeys?: boolean; readonly linkApprovalClients?: readonly string[] } = {}) => {
		const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const resolved = resolveConfig<TestEnv>({
			name: "Test MCP",
			description: "A server for tests",
			tools: [whoami, greet, fail],
			...options,
		});
		if (!resolved.ok) {
			return expect.unreachable(resolved.error);
		}
		const worker = buildWorker(resolved.value, { ...runtimeEffects, fetch: fakeGithub, log });
		return { worker, env: makeEnv(), log };
	};

	async function pkcePair() {
		const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
		const challenge = btoa(String.fromCodePoint(...new Uint8Array(digest)))
			.replaceAll('+', "-")
			.replaceAll('/', "_")
			.replace(/=+$/, "");
		return { verifier, challenge };
	}

	type Worker = PersonalMcpWorker<TestEnv>;

	/** Runs the whole sign-in flow and returns the redirect back to the MCP client (or the denial page). */
	async function signIn(worker: Worker, env: TestEnv, login: string) {
		const call = (request: Request) => worker.fetch(request, env, makeCtx());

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
		const { client_id: clientId } = await registration.json<{ client_id: string }>();

		const pkce = await pkcePair();
		const authorizeQuery = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: CLIENT_REDIRECT,
			state: "client-state",
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			resource: RESOURCE,
		});

		const consent = await call(new Request(`${ORIGIN}/authorize?${authorizeQuery.toString()}`));
		expect(consent.status).toBe(200);
		const consentJar = storeCookies(new Map(), consent);
		const html = await consent.text();
		expect(html).toContain("Test Client");
		expect(html).toContain("localhost");
		const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
		expect(handle).toBeTruthy();

		const approve = await call(
			new Request(`${ORIGIN}/authorize`, {
				method: "POST",
				headers: { Cookie: cookieHeader(consentJar), "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ handle: handle ?? "", decision: "approve" }),
			}),
		);
		expect(approve.status).toBe(302);
		const jar = storeCookies(consentJar, approve);
		const githubUrl = new URL(approve.headers.get("Location") ?? "");
		expect(githubUrl.origin + githubUrl.pathname).toBe("https://github.com/login/oauth/authorize");
		expect(githubUrl.searchParams.get("client_id")).toBe("github-client-id");
		expect(githubUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
		expect(githubUrl.searchParams.get("code_challenge_method")).toBe("S256");

		const callbackQuery = new URLSearchParams({
			code: `github-code:${login}`,
			state: githubUrl.searchParams.get("state") ?? "",
		});
		const callback = await call(
			new Request(`${ORIGIN}/callback?${callbackQuery.toString()}`, { headers: { Cookie: cookieHeader(jar) } }),
		);
		return { callback, clientId, verifier: pkce.verifier };
	}

	/** Exchanges the authorization code in the redirect back to the client for an access token. */
	async function exchangeCode(
		worker: Worker,
		env: TestEnv,
		grant: { readonly redirect: string; readonly clientId: string; readonly verifier: string },
	) {
		const { redirect, clientId, verifier } = grant;
		const code = new URL(redirect).searchParams.get("code") ?? "";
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
		const { access_token: accessToken } = await response.json<{ access_token: string }>();
		return accessToken;
	}

	/** Returns a function that sends one JSON-RPC request to the MCP endpoint with the given access token. */
	const mcp = (worker: Worker, env: TestEnv, token: string) => async (id: number, method: string, params: unknown, url = RESOURCE) => {
		const response = await worker.fetch(
			new Request(url, {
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
		return { status: response.status, text, json: readRpcResponse(text, response, id) };
	};

	/**
	 * Calls a tool as a 2026-07-28 client that can ask the person, who approves when asked.
	 * Returns the first reply when the server does not ask, otherwise the reply after approval.
	 */
	const approvedCall = (worker: Worker, env: TestEnv, token: string) => async (name: string, args: unknown, url = RESOURCE) => {
		const send = async (extra: Record<string, unknown>) => {
			const response = await worker.fetch(
				new Request(url, {
					method: "POST",
					headers: {
						Host: new URL(ORIGIN).host,
						Authorization: `Bearer ${token}`,
						Accept: "application/json, text/event-stream",
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "tools/call",
						"Mcp-Name": name,
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name,
							arguments: args,
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
								"io.modelcontextprotocol/clientInfo": { name: "worker-test", version: "1.0.0" },
							},
							...extra,
						},
					}),
				}),
				env,
				makeCtx(),
			);
			const text = await response.text();
			return { status: response.status, text, json: readRpcResponse(text, response, 1) };
		};
		const first = await send({});
		const state = (first.json.result as { readonly requestState?: string } | undefined)?.requestState;
		return state === undefined
			? first
			: send({ inputResponses: { confirm: { action: "accept", content: { approve: true } } }, requestState: state });
	};

	/** Finds the JSON-RPC response with the given id in a JSON or event-stream body. */
	const readRpcResponse = (text: string, response: Response, id: number): RpcResponse => {
		if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
			const messages = text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => JSON.parse(line.slice(5)) as RpcResponse);
			return messages.find((message) => message.id === id) ?? {};
		}
		return text.startsWith("{") ? (JSON.parse(text) as RpcResponse) : {};
	};

	describe("buildWorker", () => {
		it("answers unauthenticated MCP requests with 401 and points to the resource metadata", async () => {
			const { worker, env } = setup();
			const response = await worker.fetch(new Request(RESOURCE, { method: "POST" }), env, makeCtx());
			expect(response.status).toBe(401);
			expect(response.headers.get("WWW-Authenticate")).toContain(
				`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
			);
		});

		it("publishes OAuth metadata", async () => {
			const { worker, env } = setup();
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
			const { worker, env } = setup();
			const { callback, clientId, verifier } = await signIn(worker, env, "OctoCat");
			expect(callback.status).toBe(302);
			const redirect = callback.headers.get("Location") ?? "";
			expect(redirect.startsWith(`${CLIENT_REDIRECT}?`)).toBe(true);
			expect(new URL(redirect).searchParams.get("state")).toBe("client-state");

			const token = await exchangeCode(worker, env, { redirect: redirect, clientId, verifier });

			const init = await mcp(worker, env, token)(1, "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "test", version: "1.0.0" },
			});
			expect(init.status).toBe(200);
			expect(init.json.result?.serverInfo?.name).toBe("Test MCP");

			const list = await mcp(worker, env, token)(2, "tools/list", {});
			expect(toolNames(list)).toEqual(["fail", "greet", "whoami"]);

			const me = await mcp(worker, env, token)(3, "tools/call", { name: "whoami", arguments: {} });
			expect(JSON.parse(textOf(me))).toEqual({ login: "OctoCat", name: "The Octocat" });

			const hello = await mcp(worker, env, token)(4, "tools/call", { name: "greet", arguments: { name: "Mona" } });
			expect(textOf(hello)).toBe("Hello, Mona! (from OctoCat)");

			const failing = await approvedCall(worker, env, token)("fail", {});
			expect(failing.json.result?.isError).toBe(true);

			const invalid = await mcp(worker, env, token)(5, "tools/call", { name: "greet", arguments: {} });
			expect(invalid.json.result?.isError ?? Boolean(invalid.json.error)).toBe(true);
		});

		it("refuses an account that is not on the allowlist", async () => {
			const { worker, env, log } = setup();
			const { callback } = await signIn(worker, env, "intruder");
			expect(callback.status).toBe(403);
			expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("intruder"));
			expect(callback.headers.get("Location")).toBeNull();
			expect(await callback.text()).toContain("is not allowed to use this server");
		});

		it("stops accepting tokens once the account is removed from the allowlist", async () => {
			const { worker, env } = setup();
			const { callback, clientId, verifier } = await signIn(worker, env, "octocat");
			const token = await exchangeCode(worker, env, { redirect: callback.headers.get("Location") ?? "", clientId, verifier });

			const removed = { ...env, ALLOWED_GITHUB_USERS: "someone-else, another" };
			const response = await mcp(worker, removed, token)(1, "tools/list", {});
			expect(response.status).toBe(403);

			const restored = { ...env, ALLOWED_GITHUB_USERS: "someone-else,OCTOCAT" };
			const allowedAgain = await mcp(worker, restored, token)(2, "tools/list", {});
			expect(allowedAgain.status).toBe(200);
		});

		it("sends the user back to the client when they deny access", async () => {
			const { worker, env } = setup();
			const call = (request: Request) => worker.fetch(request, env, makeCtx());
			const registration = await call(
				new Request(`${ORIGIN}/register`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: "none" }),
				}),
			);
			const { client_id: clientId } = await registration.json<{ client_id: string }>();
			const pkce = await pkcePair();
			const query = new URLSearchParams({
				response_type: "code",
				client_id: clientId,
				redirect_uri: CLIENT_REDIRECT,
				state: "s",
				code_challenge: pkce.challenge,
				code_challenge_method: "S256",
			});
			const consent = await call(new Request(`${ORIGIN}/authorize?${query.toString()}`));
			const jar = storeCookies(new Map(), consent);
			const consentPage = await consent.text();
			const handle = /name="handle" value="([^"]+)"/.exec(consentPage)?.[1] ?? "";
			const deny = await call(
				new Request(`${ORIGIN}/authorize`, {
					method: "POST",
					headers: { Cookie: cookieHeader(jar), "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ handle, decision: "deny" }),
				}),
			);
			expect(deny.status).toBe(302);
			const location = new URL(deny.headers.get("Location") ?? "");
			expect(location.searchParams.get("error")).toBe("access_denied");
		});

		it("rejects an approval posted without the browser binding cookie", async () => {
			const { worker, env } = setup();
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
			const { worker, log } = setup();
			const response = await worker.fetch(
				new Request(`${ORIGIN}/authorize?response_type=code&client_id=x`),
				makeEnv({ COOKIE_ENCRYPTION_KEY: "short" }),
				makeCtx(),
			);
			expect(response.status).toBe(500);
			expect(log.error).toHaveBeenCalledWith(expect.stringContaining("at least 32 characters"));
		});

		it("uses MCP_RESOURCE as the resource when it is set", async () => {
			const { worker } = setup();
			const response = await worker.fetch(
				new Request("https://mcp.example.com/.well-known/oauth-protected-resource/mcp"),
				makeEnv({ MCP_RESOURCE: "https://mcp.example.com/mcp" }),
				makeCtx(),
			);
			expect(await response.json()).toMatchObject({ resource: "https://mcp.example.com/mcp" });
		});

		it("shows an error page for a malformed authorization request", async () => {
			const { worker, env } = setup();
			const response = await worker.fetch(new Request(`${ORIGIN}/authorize?client_id=unknown`), env, makeCtx());
			expect(response.status).toBe(400);
			expect(response.headers.get("Content-Type")).toContain("text/html");
			expect(response.headers.get("Location")).toBeNull();
		});

		it("refuses every request while ALLOWED_GITHUB_USERS is missing or empty", async () => {
			const { worker, log } = setup();
			await Promise.all(
				[undefined, "", " ,, "].map(async (value) => {
					const response = await worker.fetch(
						new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
						makeEnv({ ALLOWED_GITHUB_USERS: value }),
						makeCtx(),
					);
					expect(response.status, String(value)).toBe(500);
					expect(await response.text()).toContain("ALLOWED_GITHUB_USERS");
				}),
			);
			expect(log.error).toHaveBeenCalledWith(expect.stringContaining("ALLOWED_GITHUB_USERS"));
		});

		it("accepts allowlist entries with spaces and any case", async () => {
			const { worker, env } = setup();
			const { callback } = await signIn(worker, { ...env, ALLOWED_GITHUB_USERS: " monalisa ,  OCTOCAT ," }, "OctoCat");
			expect(callback.status).toBe(302);
		});

		it("reports missing secrets without starting the sign-in", async () => {
			const { worker, log } = setup();
			const response = await worker.fetch(
				new Request(`${ORIGIN}/authorize?response_type=code&client_id=x`),
				makeEnv({ GITHUB_CLIENT_SECRET: undefined }),
				makeCtx(),
			);
			expect(response.status).toBe(500);
			expect(log.error).toHaveBeenCalledWith(expect.stringContaining("GITHUB_CLIENT_SECRET"));
		});
	});

	/** Signs in as `octocat` with a new client and returns the client and its access token. */
	const connectClient = async (worker: Worker, env: TestEnv) => {
		const { callback, clientId, verifier } = await signIn(worker, env, "octocat");
		const token = await exchangeCode(worker, env, { redirect: callback.headers.get("Location") ?? "", clientId, verifier });
		return { clientId, token };
	};

	/** The names of the tools in a `tools/list` response, sorted. */
	const toolNames = (message: { readonly json: RpcResponse }) =>
		(message.json.result?.tools ?? []).map((tool) => tool.name).toSorted((a, b) => a.localeCompare(b));

	/** The text of the first content item of a tool result. */
	const textOf = (message: { readonly json: RpcResponse }) => message.json.result?.content?.[0]?.text ?? "";

	/** The status of a `tools/list` request with `token`. */
	const listStatus = async (worker: Worker, env: TestEnv, token: string) => {
		const response = await mcp(worker, env, token)(1, "tools/list", {});
		return response.status;
	};

	/** Starts a server with an invalid configuration. */
	const attempt = () => createPersonalMcp({ name: "", tools: [whoami] });

	describe("admin MCP", () => {
		const ADMIN = `${ORIGIN}/mcp/admin`;
		const ADMIN_TOOLS = ["list_clients", "rate_limit_status", "recent_tool_calls", "revoke_client"];

		it("serves only the admin tools at /mcp/admin, and none of them at /mcp", async () => {
			const { worker, env } = setup();
			const { token } = await connectClient(worker, env);
			const admin = await mcp(worker, env, token)(1, "tools/list", {}, ADMIN);
			expect(admin.status).toBe(200);
			expect(toolNames(admin)).toEqual(ADMIN_TOOLS);
			const user = await mcp(worker, env, token)(2, "tools/list", {});
			expect(toolNames(user)).toEqual(["fail", "greet", "whoami"]);
		});

		it("requires a token", async () => {
			const { worker, env } = setup();
			const response = await worker.fetch(new Request(ADMIN, { method: "POST" }), env, makeCtx());
			expect(response.status).toBe(401);
		});

		it("revokes another client, whose token then gets 401, and refuses to revoke the calling client", async () => {
			const { worker, env } = setup();
			const admin = await connectClient(worker, env);
			const other = await connectClient(worker, env);
			const before = await mcp(worker, env, other.token)(1, "tools/list", {});
			expect(before.status).toBe(200);

			const listed = await mcp(worker, env, admin.token)(2, "tools/call", { name: "list_clients", arguments: {} }, ADMIN);
			const clients = JSON.parse(textOf(listed)) as { clientId: string; current: boolean }[];
			expect(clients).toHaveLength(2);
			expect(Object.fromEntries(clients.map((client) => [client.clientId, client.current]))).toEqual({
				[admin.clientId]: true,
				[other.clientId]: false,
			});

			const unasked = await mcp(worker, env, admin.token)(3, "tools/call", { name: "revoke_client", arguments: { client_id: other.clientId } }, ADMIN);
			expect(textOf(unasked)).toContain(`${ORIGIN}/approve?request=`);

			const self = await approvedCall(worker, env, admin.token)("revoke_client", { client_id: admin.clientId }, ADMIN);
			expect(self.json.result?.isError).toBe(true);
			expect(textOf(self)).toContain("client you are using now");

			const revoked = await approvedCall(worker, env, admin.token)("revoke_client", { client_id: other.clientId }, ADMIN);
			expect(textOf(revoked)).toContain(`Revoked client ${other.clientId}`);
			const afterRevoke = await mcp(worker, env, other.token)(5, "tools/list", {});
			expect(afterRevoke.status).toBe(401);
			const caller = await mcp(worker, env, admin.token)(6, "tools/list", {});
			expect(caller.status).toBe(200);
		});

		it("is not served when adminMcp is false", async () => {
			const { worker, env } = setup({ adminMcp: false });
			const { token } = await connectClient(worker, env);
			const response = await mcp(worker, env, token)(1, "tools/list", {}, ADMIN);
			expect(response.status).toBe(404);
		});
	});

	describe("readSecrets", () => {
		it("returns the secrets or names the missing ones", () => {
			const env = makeEnv();
			expect(readSecrets(env)).toEqual({
				ok: true,
				value: { githubClientId: "github-client-id", githubClientSecret: "github-client-secret", cookieEncryptionKey: "k".repeat(32) },
			});
			expect(readSecrets({ ...env, GITHUB_CLIENT_ID: "", COOKIE_ENCRYPTION_KEY: undefined })).toEqual({
				ok: false,
				error: "[personal-mcp] Missing secret(s): GITHUB_CLIENT_ID, COOKIE_ENCRYPTION_KEY",
			});
		});
	});

	describe("resourceFor", () => {
		it("uses MCP_RESOURCE or the request origin", () => {
			const request = new Request("https://a.example.com/x?y=1");
			expect(resourceFor(request, {})).toBe("https://a.example.com/mcp");
			expect(resourceFor(request, { MCP_RESOURCE: "https://b.example.com/mcp" })).toBe("https://b.example.com/mcp");
		});
	});

	describe("approval links", () => {
		const ADMIN = `${ORIGIN}/mcp/admin`;

		/** Opens an approval link in a browser that signs in to GitHub as `login`, and returns the page and its cookies. */
		const openLink = async (worker: Worker, env: TestEnv, options: { readonly link: string; readonly login: string }) => {
			const call = (request: Request) => worker.fetch(request, env, makeCtx());
			const start = await call(new Request(options.link));
			expect(start.status).toBe(302);
			const github = new URL(start.headers.get("Location") ?? "");
			expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
			expect(github.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
			const loginJar = storeCookies(new Map(), start);
			const query = new URLSearchParams({ code: `github-code:${options.login}`, state: github.searchParams.get("state") ?? "" });
			const callback = await call(new Request(`${ORIGIN}/callback?${query.toString()}`, { headers: { Cookie: cookieHeader(loginJar) } }));
			const jar = storeCookies(loginJar, callback);
			if (callback.status !== 302) {
				return { page: callback, jar };
			}
			expect(callback.headers.get("Location")).toBe(options.link);
			const page = await call(new Request(options.link, { headers: { Cookie: cookieHeader(jar) } }));
			return { page, jar };
		};

		interface Answer {
			readonly html: string;
			readonly jar: ReadonlyMap<string, string>;
			readonly decision: string;
			readonly headers?: Readonly<Record<string, string>>;
		}

		/** Posts an answer from the approval page. */
		const answer = (worker: Worker, env: TestEnv, { html, jar, decision, headers = {} }: Answer) => {
			const form = new URLSearchParams({ request: formField(html, "request"), csrf: formField(html, "csrf"), decision });
			return worker.fetch(
				new Request(`${ORIGIN}/approve`, {
					method: "POST",
					headers: { Origin: ORIGIN, Cookie: cookieHeader(jar), "Content-Type": "application/x-www-form-urlencoded", ...headers },
					body: form,
				}),
				env,
				makeCtx(),
			);
		};

		const revokeCall = (worker: Worker, env: TestEnv, token: string, clientId: string) => () =>
			mcp(worker, env, token)(3, "tools/call", { name: "revoke_client", arguments: { client_id: clientId } }, ADMIN);

		it("runs the call once after the person approves the link in a browser signed in as the same account", async () => {
			const { worker, env } = setup();
			const admin = await connectClient(worker, env);
			const other = await connectClient(worker, env);
			const revoke = revokeCall(worker, env, admin.token, other.clientId);
			const issued = textOf(await revoke());
			expect(issued).toContain(`Disconnect the MCP client ${other.clientId}?`);
			const waiting = textOf(await revoke());
			expect(approvalLinkIn(waiting)).toBe(approvalLinkIn(issued));
			const opened = await openLink(worker, env, { link: approvalLinkIn(issued), login: "octocat" });
			expect(opened.page.status).toBe(200);
			const html = await opened.page.text();
			expect(html).toContain(`Disconnect the MCP client ${other.clientId}?`);
			const approved = await answer(worker, env, { html, jar: opened.jar, decision: "approve" });
			expect(await approved.text()).toContain("It can now run the tool once");
			const again = await answer(worker, env, { html, jar: opened.jar, decision: "approve" });
			expect(again.status).toBe(409);
			expect(textOf(await revoke())).toContain(`Revoked client ${other.clientId}`);
			expect(await listStatus(worker, env, other.token)).toBe(401);
			const renewed = textOf(await revoke());
			expect(approvalLinkIn(renewed)).not.toBe("");
		});

		it("does not run the call after the person declines", async () => {
			const { worker, env } = setup();
			const admin = await connectClient(worker, env);
			const other = await connectClient(worker, env);
			const revoke = revokeCall(worker, env, admin.token, other.clientId);
			const issued = textOf(await revoke());
			const opened = await openLink(worker, env, { link: approvalLinkIn(issued), login: "octocat" });
			const declined = await answer(worker, env, { html: await opened.page.text(), jar: opened.jar, decision: "decline" });
			expect(await declined.text()).toContain("The tool will not run.");
			expect(textOf(await revoke())).toContain("the person did not approve it");
			expect(await listStatus(worker, env, other.token)).toBe(200);
		});

		it("cannot be answered without the browser session: not with the bearer token, another origin or a forged form", async () => {
			const { worker, env } = setup();
			const admin = await connectClient(worker, env);
			const other = await connectClient(worker, env);
			const revoke = revokeCall(worker, env, admin.token, other.clientId);
			const link = approvalLinkIn(textOf(await revoke()));
			const opened = await openLink(worker, env, { link, login: "octocat" });
			const html = await opened.page.text();
			const forged = html.replace(/name="csrf" value="[^"]*"/, 'name="csrf" value="x.y"');
			const refused = await Promise.all([
				answer(worker, env, { html, jar: new Map(), decision: "approve", headers: { Authorization: `Bearer ${admin.token}` } }),
				answer(worker, env, { html, jar: opened.jar, decision: "approve", headers: { Origin: "https://evil.example" } }),
				answer(worker, env, { html: forged, jar: opened.jar, decision: "approve" }),
			]);
			expect(refused.map((response) => response.status)).toEqual([403, 403, 403]);
			expect(textOf(await revoke())).toContain("still waiting");
			const bearerGet = await worker.fetch(new Request(link, { headers: { Authorization: `Bearer ${admin.token}` } }), env, makeCtx());
			expect(bearerGet.status).toBe(302);
		});

		it("refuses another account and accounts that are not on the allowlist", async () => {
			const { worker, env } = setup();
			const admin = await connectClient(worker, env);
			const link = approvalLinkIn(textOf(await revokeCall(worker, env, admin.token, "x")()));
			const intruder = await openLink(worker, env, { link, login: "intruder" });
			expect(intruder.page.status).toBe(403);
			expect(await intruder.page.text()).toContain("is not allowed to use this server");
			const mona = await openLink(worker, { ...env, ALLOWED_GITHUB_USERS: "octocat,monalisa" }, { link, login: "monalisa" });
			expect(mona.page.status).toBe(403);
			expect(await mona.page.text()).toContain("This approval is for another GitHub account.");
		});

		it("refuses forged links and leaves other callbacks to the MCP sign-in", async () => {
			const { worker, env } = setup();
			const forged = await worker.fetch(new Request(`${ORIGIN}/approve?request=x.y`), env, makeCtx());
			expect(forged.status).toBe(403);
			const put = await worker.fetch(new Request(`${ORIGIN}/approve`, { method: "PUT" }), env, makeCtx());
			expect(put.status).toBe(405);
			const callback = await worker.fetch(new Request(`${ORIGIN}/callback?code=x&state=y`), env, makeCtx());
			expect(callback.status).toBe(400);
		});
	});

	describe("personal API keys", () => {
		const ADMIN = `${ORIGIN}/mcp/admin`;

		/** Creates an API key with the admin tools and returns it. */
		const createKey = async (worker: Worker, env: TestEnv, token: string) => {
			const created = await approvedCall(worker, env, token)("create_api_key", { label: "muse" }, ADMIN);
			const { key = "" } = JSON.parse(textOf(created) || "{}") as { readonly key?: string };
			return key;
		};

		it("serve /mcp as the account that created the key, and ask for approval only in the browser", async () => {
			const { worker, env } = setup({ apiKeys: true });
			const { token } = await connectClient(worker, env);
			const key = await createKey(worker, env, token);
			expect(key).toMatch(/^pmk_/);
			const me = await mcp(worker, env, key)(2, "tools/call", { name: "whoami", arguments: {} });
			expect(JSON.parse(textOf(me))).toEqual({ login: "octocat", name: "octocat" });
			const destructive = await approvedCall(worker, env, key)("fail", {});
			expect(textOf(destructive)).toContain(`${ORIGIN}/approve?request=`);
			const listed = await mcp(worker, env, token)(3, "tools/call", { name: "list_api_keys", arguments: {} }, ADMIN);
			expect(JSON.parse(textOf(listed))).toMatchObject([{ label: "muse", login: "octocat", clientId: "apikey:muse" }]);
			expect(textOf(listed)).not.toContain(key);
		});

		it("are refused at /mcp/admin, after revocation, for removed accounts and when keys are off", async () => {
			const { worker, env } = setup({ apiKeys: true });
			const { token } = await connectClient(worker, env);
			const key = await createKey(worker, env, token);
			const admin = await mcp(worker, env, key)(1, "tools/list", {}, ADMIN);
			expect(admin.status).toBe(401);
			const removed = await mcp(worker, { ...env, ALLOWED_GITHUB_USERS: "monalisa" }, key)(1, "tools/list", {});
			expect(removed.status).toBe(401);
			const off = setup();
			const disabled = await mcp(off.worker, env, key)(1, "tools/list", {});
			expect(disabled.status).toBe(401);
			const unknown = await mcp(worker, env, "pmk_unknown")(1, "tools/list", {});
			expect(unknown.status).toBe(401);
			const revoked = await approvedCall(worker, env, token)("revoke_api_key", { key: "muse" }, ADMIN);
			expect(textOf(revoked)).toContain("Revoked the API key muse");
			const after = await mcp(worker, env, key)(1, "tools/list", {});
			expect(after.status).toBe(401);
		});

		it("are not offered by the admin tools unless enabled", async () => {
			const { worker, env } = setup();
			const { token } = await connectClient(worker, env);
			const tools = await mcp(worker, env, token)(1, "tools/list", {}, ADMIN);
			expect(toolNames(tools)).not.toContain("create_api_key");
			const duplicate = setup({ apiKeys: true });
			const owner = await connectClient(duplicate.worker, duplicate.env);
			await createKey(duplicate.worker, duplicate.env, owner.token);
			const again = await approvedCall(duplicate.worker, duplicate.env, owner.token)("create_api_key", { label: "muse" }, ADMIN);
			expect(again.json.result?.isError).toBe(true);
			const missing = await approvedCall(duplicate.worker, duplicate.env, owner.token)("revoke_api_key", { key: "nope" }, ADMIN);
			expect(missing.json.result?.isError).toBe(true);
		});
	});

	describe("linkApprovalClients", () => {
		it("makes the listed OAuth clients approve in the browser even when they can ask", async () => {
			const first = setup();
			const { clientId, token } = await connectClient(first.worker, first.env);
			const forced = setup({ linkApprovalClients: [clientId] });
			const linked = await approvedCall(forced.worker, first.env, token)("fail", {});
			expect(textOf(linked)).toContain(`${ORIGIN}/approve?request=`);
		});
	});

	describe("createPersonalMcp", () => {
		// In Node, `cloudflare:workers` is the stub in test/support, whose `env` the tests may change.
		const stubEnv = runtimeEnv as unknown as Record<string, unknown>;
		const withAllowlist = <T>(value: unknown, run: () => T): T => {
			const previous = stubEnv.ALLOWED_GITHUB_USERS;
			stubEnv.ALLOWED_GITHUB_USERS = value;
			try {
				return run();
			} finally {
				stubEnv.ALLOWED_GITHUB_USERS = previous;
			}
		};
		const startWith = (allowlist: unknown) => () =>
			withAllowlist(allowlist, () => createPersonalMcp({ name: "x", tools: [whoami] }));

		it("refuses to start when ALLOWED_GITHUB_USERS is missing, empty or has no username", () => {
			expect(startWith(undefined)).toThrow(/ALLOWED_GITHUB_USERS/);
			expect(startWith("")).toThrow(/ALLOWED_GITHUB_USERS/);
			expect(startWith(" , ")).toThrow(/ALLOWED_GITHUB_USERS/);
		});

		it("refuses to start with an invalid configuration", () => {
			expect(attempt).toThrow(/`name` is required/);
			expect(() => {
				attempt();
			}).toSatisfy(() => {
				try {
					attempt();
					return false;
				} catch (error) {
					return isPersonalMcpConfigError(error);
				}
			});
		});

		it("starts when ALLOWED_GITHUB_USERS lists a username", () => {
			const worker = startWith("octocat")();
			expect(typeof worker.fetch).toBe("function");
		});
	});

	describe("routes", () => {
		const connect = defineTool<undefined, TestEnv>({
			name: "connect",
			description: "Returns a link to connect a service.",
			effect: "read",
			run: async (_input, { link }) => link("/oauth/service/start", { scope: "read" }),
		});
		const start = defineRoute<TestEnv>({
			method: "GET",
			path: "/oauth/service/start",
			handler: ({ user, request }) =>
				Response.json({ login: user?.login, scope: new URL(request.url).searchParams.get("scope") }),
		});
		const build = (routes: readonly RouteDefinition<TestEnv>[]) => {
			const resolved = resolveConfig<TestEnv>({ name: "Test MCP", tools: [connect], routes });
			const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
			return resolved.ok
				? buildWorker(resolved.value, { ...runtimeEffects, fetch: fakeGithub, log })
				: expect.unreachable(resolved.error);
		};

		it("serves a route to the signed-in user who opens a link from a tool", async () => {
			const worker = build([start]);
			const env = makeEnv();
			const { callback, clientId, verifier } = await signIn(worker, env, "octocat");
			const token = await exchangeCode(worker, env, { redirect: callback.headers.get("Location") ?? "", clientId, verifier });
			const result = await mcp(worker, env, token)(1, "tools/call", { name: "connect", arguments: {} });
			const link = textOf(result);
			expect(link.startsWith(`${ORIGIN}/oauth/service/start?scope=read&link=`)).toBe(true);

			const response = await worker.fetch(new Request(link), env, makeCtx());
			expect(await response.json()).toEqual({ login: "octocat", scope: "read" });
			const without = await worker.fetch(new Request(`${ORIGIN}/oauth/service/start`), env, makeCtx());
			expect(without.status).toBe(403);
		});

		it("needs the secrets to check links", async () => {
			const response = await build([start]).fetch(
				new Request(`${ORIGIN}/oauth/service/start`),
				makeEnv({ COOKIE_ENCRYPTION_KEY: undefined }),
				makeCtx(),
			);
			expect(response.status).toBe(500);
		});

		it("refuses to start when a route overlaps the server's paths", () => {
			expect(() => createPersonalMcp({ name: "x", tools: [whoami], routes: [{ ...start, path: "/callback" }] as never })).toThrow(
				/overlaps a path the server uses/,
			);
		});
	});
}
