import { type Effects } from "./effects.js";
import { err, ok, type Result } from "./result.js";
import { readLinkToken, signValue, verifyValue } from "./signing.js";
import { type GitHubUser } from "./tool.js";

/** HTTP methods a route can answer. */
export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** What a route handler receives. */
export interface RouteContext<Env = Cloudflare.Env> {
	/** The incoming request. */
	readonly request: Request;
	/** The Worker environment: bindings, variables and secrets. */
	readonly env: Env;
	/**
	 * The GitHub account that opened a link from `ToolContext.link`.
	 * Always set on routes with `signedIn: true` (the default), `null` on public routes.
	 */
	readonly user: GitHubUser | null;
	/**
	 * Signs a value, for example a username to put in the `state` of another service's OAuth flow.
	 * The signed value is readable, so do not sign secrets.
	 */
	readonly sign: (value: string) => Promise<string>;
	/** Returns the value `sign` produced, or `null` when it was changed or not signed by this server. */
	readonly verify: (signed: string) => Promise<string | null>;
}

/** An HTTP route of your own, served next to the MCP endpoint. */
export interface RouteDefinition<Env = Cloudflare.Env> {
	/** HTTP method, for example `"GET"`. */
	readonly method: RouteMethod;
	/** Exact path, for example `/oauth/notion/start`. Must not overlap the paths the server uses itself. */
	readonly path: string;
	/**
	 * When `true` (the default), the route only answers links created with `ToolContext.link`,
	 * and the handler receives the signed-in user. Set it to `false` for routes another service
	 * calls, such as an OAuth callback.
	 */
	readonly signedIn?: boolean;
	/** Answers the request. */
	readonly handler: (context: RouteContext<Env>) => Response | Promise<Response>;
}

/**
 * Declares a route. Use routes for flows that need the browser, such as connecting
 * another service with OAuth.
 * @example
 * ```ts
 * const notionStart = defineRoute({
 *   method: "GET",
 *   path: "/oauth/notion/start",
 *   handler: async ({ user, sign, env }) => {
 *     const state = await sign(user!.login);
 *     return Response.redirect(`https://api.notion.com/v1/oauth/authorize?client_id=${env.NOTION_CLIENT_ID}&state=${state}`, 302);
 *   },
 * });
 * ```
 */
export function defineRoute<Env = Cloudflare.Env>(route: RouteDefinition<Env>): RouteDefinition<Env> {
	return route;
}

/** Paths the server uses itself. Routes may not use them. */
export const RESERVED_PATHS: readonly string[] = ["/authorize", "/callback", "/token", "/register", "/mcp", "/approve"];
const RESERVED_PREFIXES: readonly string[] = ["/.well-known/", "/mcp/"];
const METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

const isRouteShape = (route: Partial<RouteDefinition<unknown>> | null | undefined): route is RouteDefinition<unknown> =>
	typeof route?.handler === "function" && typeof route.method === "string" && METHODS.has(route.method);

const isValidPath = (path: unknown): path is string =>
	typeof path === "string" && path.startsWith("/") && !path.includes("?") && !path.includes("#");

function checkRoute(entry: unknown, index: number, routes: readonly RouteDefinition<unknown>[]): string | undefined {
	const route = entry as Partial<RouteDefinition<unknown>> | null | undefined;
	if (!isRouteShape(route)) {
		return "Each entry in `routes` must be created with `defineRoute`, with a method of GET, POST, PUT, PATCH or DELETE.";
	}
	if (!isValidPath(route.path)) {
		return `Invalid route path ${JSON.stringify(route.path)}. Use an absolute path such as "/oauth/service/start".`;
	}
	if (RESERVED_PATHS.includes(route.path) || RESERVED_PREFIXES.some((prefix) => route.path.startsWith(prefix))) {
		return `The route ${route.method} ${route.path} overlaps a path the server uses for sign-in, approvals or MCP. Choose another path.`;
	}
	const first = routes.findIndex((other) => other.method === route.method && other.path === route.path);
	return first < index ? `Two routes are defined for ${route.method} ${route.path}.` : undefined;
}

/** Checks that every route is well formed, unique and clear of the server's own paths. */
export function validateRoutes<Env>(routes: unknown): Result<readonly RouteDefinition<Env>[]> {
	if (routes === undefined) {
		return ok([]);
	}
	if (!Array.isArray(routes)) {
		return err("`routes` must be an array of route definitions.");
	}
	const entries = routes as readonly RouteDefinition<unknown>[];
	const problem = entries.map((route, index) => checkRoute(route, index, entries)).find((error) => error !== undefined);
	return problem ? err(problem) : ok(routes as readonly RouteDefinition<Env>[]);
}

/** Returns the route for a request, or `undefined` when none matches. */
export const findRoute = <Env>(
	routes: readonly RouteDefinition<Env>[],
	request: Request,
): RouteDefinition<Env> | undefined => {
	const { pathname } = new URL(request.url);
	return routes.find((route) => route.method === request.method && route.path === pathname);
};

/** What `RouteContext` holds when there is no user or no verified value. */
// eslint-disable-next-line unicorn/no-null -- RouteContext.user and RouteContext.verify are public API that report "none" as null.
const NONE = null;

const invalidLink = (): Response =>
	new Response("This link is not valid or has expired. Ask your MCP client for a new one.", {
		status: 403,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
	});

/** Runs a route: checks the signed link on signed-in routes and passes the user and signing helpers. */
export async function runRoute<Env>(
	route: RouteDefinition<Env>,
	request: Request,
	env: Env,
	options: { readonly key: string; readonly effects: Pick<Effects, "hmac" | "now"> },
): Promise<Response> {
	const { key, effects } = options;
	const isPublic = route.signedIn === false;
	const token = new URL(request.url).searchParams.get("link");
	const user = isPublic || token === null ? undefined : await readLinkToken(effects, key, token, route.path);
	if (!isPublic && user === undefined) {
		return invalidLink();
	}
	return route.handler({
		request,
		env,
		user: user ?? NONE,
		sign: (value) => signValue(effects.hmac, `${key}:route`, value),
		verify: async (signed) => (await verifyValue(effects.hmac, `${key}:route`, signed)) ?? NONE,
	});
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");
	const { createLinkToken } = await import("./signing.js");

	const echoUser = defineRoute<object>({
		method: "GET",
		path: "/whoami",
		handler: ({ user }) => Response.json(user),
	});
	const callback = defineRoute<object>({
		method: "GET",
		path: "/oauth/callback",
		signedIn: false,
		handler: async ({ request, verify }) =>
			new Response(await verify(new URL(request.url).searchParams.get("state") ?? "")),
	});
	const effects = { hmac: runtimeEffects.hmac, now: () => 0 };
	const errorOf = (result: Result<unknown>): string | undefined => (result.ok ? undefined : result.error);

	describe("validateRoutes", () => {
		it("accepts no routes and well-formed routes", () => {
			expect(validateRoutes(undefined)).toEqual({ ok: true, value: [] });
			expect(validateRoutes([echoUser, callback])).toEqual({ ok: true, value: [echoUser, callback] });
		});

		it("refuses routes that overlap the server's paths", () => {
			const paths = ["/authorize", "/callback", "/token", "/register", "/mcp", "/approve", "/mcp/x", "/.well-known/x"];
			const errors = paths.map((path) => errorOf(validateRoutes([{ ...echoUser, path }])));
			expect(errors.every((error) => error?.includes("overlaps"))).toBe(true);
		});

		it("refuses malformed and duplicate routes", () => {
			expect(errorOf(validateRoutes("x"))).toMatch(/must be an array/);
			expect(errorOf(validateRoutes([{ ...echoUser, method: "HEAD" }]))).toMatch(/defineRoute/);
			const nullEntry = JSON.parse("[null]") as unknown;
			expect(errorOf(validateRoutes(nullEntry))).toMatch(/defineRoute/);
			const errors = ["relative", "/a?b", "/a#b"].map((path) => errorOf(validateRoutes([{ ...echoUser, path }])));
			expect(errors.every((error) => error?.startsWith("Invalid route path"))).toBe(true);
			expect(validateRoutes([echoUser, echoUser])).toEqual({ ok: false, error: "Two routes are defined for GET /whoami." });
			expect(validateRoutes([echoUser, { ...echoUser, method: "POST" }]).ok).toBe(true);
		});
	});

	describe("findRoute", () => {
		it("matches method and exact path", () => {
			expect(findRoute([echoUser], new Request("https://x.test/whoami?link=1"))).toBe(echoUser);
			expect(findRoute([echoUser], new Request("https://x.test/whoami", { method: "POST" }))).toBeUndefined();
			expect(findRoute([echoUser], new Request("https://x.test/whoami/x"))).toBeUndefined();
		});
	});

	describe("runRoute", () => {
		it("passes the user of a valid link to a signed-in route", async () => {
			const token = await createLinkToken(effects, "key", { login: "octocat", name: "O" }, "/whoami");
			const response = await runRoute(echoUser, new Request(`https://x.test/whoami?link=${token}`), {}, { key: "key", effects });
			expect(await response.json()).toEqual({ login: "octocat", name: "O" });
		});

		it("refuses a signed-in route without a valid link", async () => {
			const token = await createLinkToken(effects, "key", { login: "octocat", name: "O" }, "/other");
			const responses = await Promise.all(
				["https://x.test/whoami", `https://x.test/whoami?link=${token}`].map((url) => runRoute(echoUser, new Request(url), {}, { key: "key", effects })),
			);
			expect(responses.map((response) => response.status)).toEqual([403, 403]);
		});

		it("runs public routes without a user and lets them verify what they signed", async () => {
			const signer = defineRoute<object>({
				method: "GET",
				path: "/s",
				signedIn: false,
				handler: async ({ sign, user }) => new Response(`${JSON.stringify(user)}|${await sign("octocat")}`),
			});
			const response = await runRoute(signer, new Request("https://x.test/s"), {}, { key: "key", effects });
			const text = await response.text();
			const [user, state] = text.split("|", 2);
			expect(user).toBe("null");
			const verified = await runRoute(callback, new Request(`https://x.test/oauth/callback?state=${state}`), {}, { key: "key", effects });
			expect(await verified.text()).toBe("octocat");
			const forged = await runRoute(callback, new Request("https://x.test/oauth/callback?state=x.y"), {}, { key: "key", effects });
			expect(await forged.text()).toBe("");
		});
	});
}
