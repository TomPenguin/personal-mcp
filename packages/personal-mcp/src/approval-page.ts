import { isAllowedLogin } from "./allowlist.js";
import {
	APPROVAL_PATH,
	type ApprovalLookup,
	type ApprovalProblem,
	type ApprovalRecord,
	type ApprovalStore,
	approvalUrl,
	decideApproval,
	findPendingApproval,
	readApprovalToken,
} from "./approval.js";
import { type CallLog } from "./calls.js";
import { type Effects } from "./effects.js";
import { base64Url, createPkce, exchangeGithubCode, fetchGithubUser, githubAuthorizeUrl } from "./github.js";
import { accessDeniedPage, approvalAnsweredPage, approvalPage, approvalProblemPage, errorPage } from "./pages.js";
import { signValue, verifyValue } from "./signing.js";
import { type GitHubUser } from "./tool.js";

/**
 * Who may answer approval links in the browser.
 *
 * - `"github"`: the person signs in with GitHub in the browser. The account must be on the allowlist
 *   and must be the account the link was created for.
 * - `"local"`: the local development server, where every browser acts as `user`.
 */
export type ApproverIdentity =
	| {
			readonly kind: "github";
			readonly clientId: string;
			readonly clientSecret: string;
			readonly allowlist: readonly string[];
	  }
	| { readonly kind: "local"; readonly user: GitHubUser };

/** What the approval page needs. */
export interface ApprovalPageSettings {
	readonly server: { readonly name: string };
	/** The key that signs approval links, sessions and forms (`COOKIE_ENCRYPTION_KEY`). */
	readonly key: string;
	readonly effects: Effects;
	/** Where approval links are kept, or `undefined` when the `OAUTH_KV` binding is missing. */
	readonly store: ApprovalStore | undefined;
	readonly identity: ApproverIdentity;
	/** Where the person's answers are recorded. */
	readonly calls: CallLog;
}

/** The browser session of the person answering approval links. */
interface Session {
	readonly login: string;
	readonly name: string;
	/** Random value that ties the forms shown in this session to it. */
	readonly nonce: string;
	readonly expires: number;
}

/** What the browser keeps while it signs in with GitHub to answer an approval link. */
interface LoginState {
	readonly state: string;
	readonly verifier: string;
	/** The `request` value of the approval link to return to. */
	readonly request: string;
	readonly expires: number;
}

const SESSION_COOKIE = "__Host-personal-mcp-approver";
const LOGIN_COOKIE = "__Host-personal-mcp-approval-login";
const SESSION_LIFETIME_MS = 30 * 60 * 1000;
const LOGIN_LIFETIME_MS = 10 * 60 * 1000;
const CALLBACK_PATH = "/callback";

const sessionKey = (key: string) => `${key}:approval-session`;
const loginKey = (key: string) => `${key}:approval-login`;
const formKey = (key: string) => `${key}:approval-form`;

/** Reads one cookie of the request. */
export function readCookie(request: Request, name: string): string | undefined {
	const pairs = (request.headers.get("Cookie") ?? "").split(";").map((pair) => pair.trim());
	const found = pairs.find((pair) => pair.startsWith(`${name}=`));
	return found?.slice(name.length + 1);
}

const setCookie = (name: string, value: string, lifetimeMs: number): string =>
	`${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(lifetimeMs / 1000)}`;

const clearCookie = (name: string): string => `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

const withCookies = (cookies: readonly string[]): Headers => new Headers(cookies.map((cookie) => ["Set-Cookie", cookie] as [string, string]));

const redirect = (location: string, cookies: readonly string[]): Response =>
	new Response(undefined, {
		status: 302,
		headers: new Headers([
			...withCookies(cookies),
			["Location", location],
			["Cache-Control", "no-store"],
			["Referrer-Policy", "no-referrer"],
		]),
	});

/** Signs a value with an expiry. */
const sealValue = (effects: Pick<Effects, "hmac">, key: string, value: { readonly expires: number }): Promise<string> =>
	signValue(effects.hmac, key, JSON.stringify(value));

/** Reads a value `sealValue` signed with `key`, or `undefined` when it is missing, forged or expired. */
async function openValue<T extends { readonly expires: number }>(
	effects: Pick<Effects, "hmac" | "now">,
	key: string,
	sealed: string | undefined,
): Promise<T | undefined> {
	const text = sealed === undefined ? undefined : await verifyValue(effects.hmac, key, sealed);
	try {
		const value = text === undefined ? undefined : (JSON.parse(text) as Partial<T> | null);
		return typeof value?.expires === "number" && value.expires > effects.now() ? (value as T) : undefined;
	} catch {
		return undefined;
	}
}

const isSession = (value: Partial<Session> | undefined): value is Session =>
	typeof value?.login === "string" && typeof value.name === "string" && typeof value.nonce === "string";

/** The session of the browser, when it holds a valid one. */
async function currentSession(request: Request, settings: ApprovalPageSettings): Promise<Session | undefined> {
	const session = await openValue<Session>(settings.effects, sessionKey(settings.key), readCookie(request, SESSION_COOKIE));
	return isSession(session) ? session : undefined;
}

/** Starts a session for `user` and returns it with the cookie that keeps it. */
async function startSession(settings: ApprovalPageSettings, user: GitHubUser): Promise<{ readonly session: Session; readonly cookie: string }> {
	const session: Session = {
		login: user.login,
		name: user.name,
		nonce: base64Url(settings.effects.randomBytes(16)),
		expires: settings.effects.now() + SESSION_LIFETIME_MS,
	};
	const sealed = await sealValue(settings.effects, sessionKey(settings.key), session);
	return { session, cookie: setCookie(SESSION_COOKIE, sealed, SESSION_LIFETIME_MS) };
}

/** The form token for one approval in one session. */
const formToken = (settings: ApprovalPageSettings, session: Session, record: ApprovalRecord): Promise<string> =>
	signValue(settings.effects.hmac, formKey(settings.key), `${session.nonce}:${record.id}`);

const isFormTokenValid = async (settings: ApprovalPageSettings, session: Session, record: ApprovalRecord, token: string) =>
	(await verifyValue(settings.effects.hmac, formKey(settings.key), token)) === `${session.nonce}:${record.id}`;

const lookupFor = (settings: ApprovalPageSettings, store: ApprovalStore, request: string, login: string): ApprovalLookup => ({
	store,
	effects: settings.effects,
	key: settings.key,
	token: request,
	login,
});

const problemPage = (problem: ApprovalProblem | "unverified", cookies: readonly string[] = []): Response =>
	approvalProblemPage(problem, withCookies(cookies));

/** Shows the approval to the signed-in person. */
async function showApproval(
	settings: ApprovalPageSettings,
	store: ApprovalStore,
	request: string,
	signedIn: { readonly session: Session; readonly cookies: readonly string[] },
): Promise<Response> {
	const pending = await findPendingApproval(lookupFor(settings, store, request, signedIn.session.login));
	if (!pending.ok) {
		return problemPage(pending.error, signedIn.cookies);
	}
	const { record } = pending.value;
	return approvalPage({
		server: settings.server,
		login: record.login,
		tool: record.tool,
		message: record.message,
		request,
		csrf: await formToken(settings, signedIn.session, record),
		headers: withCookies(signedIn.cookies),
	});
}

/** Sends the browser to GitHub to sign in, remembering the approval link to return to. */
async function startGithubLogin(settings: ApprovalPageSettings, url: URL, clientId: string, request: string): Promise<Response> {
	const pkce = await createPkce(settings.effects);
	const login: LoginState = {
		state: base64Url(settings.effects.randomBytes(16)),
		verifier: pkce.verifier,
		request,
		expires: settings.effects.now() + LOGIN_LIFETIME_MS,
	};
	const sealed = await sealValue(settings.effects, loginKey(settings.key), login);
	const location = githubAuthorizeUrl({
		clientId,
		redirectUri: new URL(CALLBACK_PATH, url).href,
		state: login.state,
		codeChallenge: pkce.challenge,
	});
	return redirect(location, [setCookie(LOGIN_COOKIE, sealed, LOGIN_LIFETIME_MS)]);
}

/** GET /approve: shows the approval, after signing the browser in when it has no session. */
async function handleShow(request: Request, settings: ApprovalPageSettings, store: ApprovalStore): Promise<Response> {
	const url = new URL(request.url);
	const token = url.searchParams.get("request") ?? "";
	if (!(await readApprovalToken(settings.effects, settings.key, token))) {
		return problemPage("invalid");
	}
	const session = await currentSession(request, settings);
	if (session) {
		return showApproval(settings, store, token, { session, cookies: [] });
	}
	const { identity } = settings;
	if (identity.kind === "github") {
		return startGithubLogin(settings, url, identity.clientId, token);
	}
	const started = await startSession(settings, identity.user);
	return showApproval(settings, store, token, { session: started.session, cookies: [started.cookie] });
}

/** Records the person's answer in the call log. A failure is logged and does not change the answer. */
async function recordAnswer(settings: ApprovalPageSettings, record: ApprovalRecord): Promise<void> {
	try {
		await settings.calls.record({
			at: settings.effects.now(),
			login: record.login,
			clientId: record.clientId,
			tool: record.tool,
			effect: record.effect,
			outcome: record.status === "approved" ? "approved_via_link" : "declined_via_link",
			durationMs: 0,
		});
	} catch (error) {
		settings.effects.log.error("Could not record an answer to an approval link:", error);
	}
}

const isSameOrigin = (request: Request): boolean => request.headers.get("Origin") === new URL(request.url).origin;

const formText = (form: FormData, name: string): string => {
	const value = form.get(name);
	return typeof value === "string" ? value : "";
};

/** Whether the signed-in person may still answer: on the local server always, otherwise while on the allowlist. */
const canAnswer = (identity: ApproverIdentity, session: Session): boolean =>
	identity.kind === "local" || isAllowedLogin(session.login, identity.allowlist);

/** POST /approve: records the answer of the signed-in person who was shown the approval. */
async function handleAnswer(request: Request, settings: ApprovalPageSettings, store: ApprovalStore): Promise<Response> {
	const session = await currentSession(request, settings);
	if (!session || !isSameOrigin(request)) {
		return problemPage("unverified");
	}
	if (!canAnswer(settings.identity, session)) {
		return accessDeniedPage(session.login);
	}
	const form = await request.formData();
	const lookup = lookupFor(settings, store, formText(form, "request"), session.login);
	const pending = await findPendingApproval(lookup);
	if (!pending.ok) {
		return problemPage(pending.error);
	}
	if (!(await isFormTokenValid(settings, session, pending.value.record, formText(form, "csrf")))) {
		return problemPage("unverified");
	}
	const decided = await decideApproval(lookup, formText(form, "decision") === "approve" ? "approved" : "declined");
	if (!decided.ok) {
		return problemPage(decided.error);
	}
	await recordAnswer(settings, decided.value);
	return approvalAnsweredPage(decided.value.status === "approved" ? "approved" : "declined");
}

const isLoginState = (value: Partial<LoginState> | undefined): value is LoginState =>
	typeof value?.state === "string" && typeof value.verifier === "string" && typeof value.request === "string";

/** The GitHub account that signed in on the callback, or the page to show instead. */
async function githubUserOf(
	request: Request,
	settings: ApprovalPageSettings,
	identity: Extract<ApproverIdentity, { readonly kind: "github" }>,
	verifier: string,
): Promise<{ readonly ok: true; readonly user: GitHubUser } | { readonly ok: false; readonly page: Response }> {
	const url = new URL(request.url);
	const code = url.searchParams.get("code");
	if (!code || url.searchParams.get("error")) {
		return { ok: false, page: errorPage("Signing in with GitHub was cancelled.", 400) };
	}
	const exchange = { clientId: identity.clientId, clientSecret: identity.clientSecret, code, codeVerifier: verifier };
	const token = await exchangeGithubCode(settings.effects.fetch, { ...exchange, redirectUri: new URL(CALLBACK_PATH, url).href });
	const user = token.ok ? await fetchGithubUser(settings.effects.fetch, token.value) : token;
	if (!user.ok) {
		settings.effects.log.error(user.error.detail);
		return { ok: false, page: errorPage(user.error.message, 502) };
	}
	return { ok: true, user: user.value };
}

/**
 * GET /callback after signing in to answer an approval link. Returns `undefined` when the callback
 * belongs to the OAuth sign-in of an MCP client instead.
 */
async function handleLoginCallback(
	request: Request,
	settings: ApprovalPageSettings,
	identity: Extract<ApproverIdentity, { readonly kind: "github" }>,
): Promise<Response | undefined> {
	const login = await openValue<LoginState>(settings.effects, loginKey(settings.key), readCookie(request, LOGIN_COOKIE));
	if (!isLoginState(login) || new URL(request.url).searchParams.get("state") !== login.state) {
		return undefined;
	}
	const cleared = clearCookie(LOGIN_COOKIE);
	const signedIn = await githubUserOf(request, settings, identity, login.verifier);
	if (!signedIn.ok) {
		return signedIn.page;
	}
	if (!isAllowedLogin(signedIn.user.login, identity.allowlist)) {
		settings.effects.log.warn(`Denied GitHub account that is not on the allowlist: ${signedIn.user.login}`);
		return accessDeniedPage(signedIn.user.login, withCookies([cleared]));
	}
	const claims = await readApprovalToken(settings.effects, settings.key, login.request);
	if (!claims) {
		return problemPage("invalid", [cleared]);
	}
	if (claims.login.toLowerCase() !== signedIn.user.login.toLowerCase()) {
		return problemPage("other_user", [cleared]);
	}
	const started = await startSession(settings, signedIn.user);
	return redirect(approvalUrl(new URL(request.url).origin, login.request), [cleared, started.cookie]);
}

/**
 * Serves the approval page for approval links at `/approve`, and the GitHub callback of its sign-in.
 *
 * The page only answers a person in a browser: it needs the session cookie set after signing in
 * with GitHub (or, on the local server, after opening the link), a form token tied to that session,
 * and a same-origin `Origin` header. MCP requests and bearer tokens cannot answer it.
 * Returns `undefined` for requests that are not for the approval page.
 */
export function handleApprovalPage(request: Request, settings: ApprovalPageSettings): Promise<Response | undefined> {
	const { pathname } = new URL(request.url);
	if (pathname === CALLBACK_PATH && request.method === "GET" && settings.identity.kind === "github") {
		return handleLoginCallback(request, settings, settings.identity);
	}
	if (pathname !== APPROVAL_PATH) {
		return Promise.resolve(undefined);
	}
	const { store } = settings;
	if (!store) {
		return Promise.resolve(problemPage("invalid"));
	}
	if (request.method === "GET") {
		return handleShow(request, settings, store);
	}
	return request.method === "POST"
		? handleAnswer(request, settings, store)
		: Promise.resolve(new Response("405 Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } }));
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");
	const { approvalKey, approvalToken, memoryApprovalStore } = await import("./approval.js");
	const { disabledCallLog } = await import("./calls.js");
	const { firstCookie, formField } = await import("../test/support/approval.js");

	const ORIGIN = "https://mcp.example.com";
	const record: ApprovalRecord = {
		id: "id-1",
		tool: "delete_note",
		login: "octocat",
		digest: "d",
		effect: "destructive",
		clientId: "client-1",
		message: "Delete note n1?",
		status: "pending",
		expires: Date.now() + 60_000,
	};

	/** Settings with a stored pending approval, a GitHub that answers `github`, and a call log that records into `recorded`. */
	const setup = async (options: { readonly github?: (url: string) => Response; readonly identity?: ApproverIdentity } = {}) => {
		const store = memoryApprovalStore();
		await store.put(approvalKey(record), record);
		const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const record_ = vi.fn<CallLog["record"]>(() => Promise.resolve());
		const github = options.github ?? (() => Response.json({}));
		const settings: ApprovalPageSettings = {
			server: { name: "Test MCP" },
			key: "test-key",
			effects: { ...runtimeEffects, log, fetch: (url) => Promise.resolve(github(url)) },
			store,
			identity: options.identity ?? { kind: "github", clientId: "id", clientSecret: "secret", allowlist: ["octocat"] },
			calls: { ...disabledCallLog, record: record_ },
		};
		const token = await approvalToken(runtimeEffects.hmac, "test-key", record);
		return { settings, store, log, recorded: record_, link: `${ORIGIN}/approve?request=${token}` };
	};

	/** A GitHub that signs everyone in as octocat. */
	const signInAsOctocat = (url: string) => Response.json(url.includes("access_token") ? { access_token: "t" } : { login: "octocat", name: "O" });

	/** Starts the GitHub sign-in for `link` and returns the callback URL with `code` and the login cookie. */
	const startLogin = async (settings: ApprovalPageSettings, link: string, code: string) => {
		const start = await handleApprovalPage(new Request(link), settings);
		const state = new URL(start?.headers.get("Location") ?? "").searchParams.get("state") ?? "";
		const query = new URLSearchParams({ code, state });
		return new Request(`${ORIGIN}/callback?${query.toString()}`, { headers: { Cookie: firstCookie(start ?? new Response()) } });
	};

	describe("handleApprovalPage", () => {
		it("ignores other paths and refuses links when approvals cannot be stored", async () => {
			const { settings, link } = await setup();
			expect(await handleApprovalPage(new Request(`${ORIGIN}/other`), settings)).toBeUndefined();
			const noStore = await handleApprovalPage(new Request(link), { ...settings, store: undefined });
			expect(noStore?.status).toBe(403);
		});

		it("reports a cancelled or failed GitHub sign-in", async () => {
			const { settings, link, log } = await setup({ github: () => new Response("down", { status: 500 }) });
			const cancelled = await handleApprovalPage(await startLogin(settings, link, ""), settings);
			expect(cancelled?.status).toBe(400);
			const failed = await handleApprovalPage(await startLogin(settings, link, "code"), settings);
			expect(failed?.status).toBe(502);
			expect(log.error).toHaveBeenCalled();
		});

		it("refuses a link that expired during the sign-in", async () => {
			const { settings, link } = await setup({ github: signInAsOctocat });
			const callback = await startLogin(settings, link, "code");
			const late = await handleApprovalPage(callback, { ...settings, effects: { ...settings.effects, now: () => record.expires + 1 } });
			expect(late?.status).toBe(403);
			const inTime = await handleApprovalPage(callback, settings);
			expect(inTime?.status).toBe(302);
			const otherKey = await handleApprovalPage(callback, { ...settings, key: "other-key" });
			expect(otherKey).toBeUndefined();
		});

		it("refuses answers from an account removed from the allowlist, and logs a call log failure without failing", async () => {
			const local: ApproverIdentity = { kind: "local", user: { login: "octocat", name: "O" } };
			const { settings, link, log, recorded } = await setup({ identity: local });
			const page = await handleApprovalPage(new Request(link), settings);
			const html = (await page?.text()) ?? "";
			const cookie = firstCookie(page ?? new Response());
			const form = new URLSearchParams({ request: formField(html, "request"), csrf: formField(html, "csrf"), decision: "decline" });
			const headers = { Origin: ORIGIN, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" };
			const post = (custom: ApprovalPageSettings) =>
				handleApprovalPage(new Request(`${ORIGIN}/approve`, { method: "POST", headers, body: form }), custom);
			const removed = await post({ ...settings, identity: { kind: "github", clientId: "id", clientSecret: "s", allowlist: ["mona"] } });
			expect(removed?.status).toBe(403);
			recorded.mockRejectedValueOnce(new Error("D1 is down"));
			const declined = await post(settings);
			expect(declined?.status).toBe(200);
			expect(log.error).toHaveBeenCalledWith(expect.stringContaining("approval link"), expect.any(Error));
		});
	});

	describe("readCookie", () => {
		it("reads one cookie by name", () => {
			const request = new Request(ORIGIN, { headers: { Cookie: "a=1; b=2=3" } });
			expect([readCookie(request, "a"), readCookie(request, "b"), readCookie(request, "c")]).toEqual(["1", "2=3", undefined]);
		});
	});
}
