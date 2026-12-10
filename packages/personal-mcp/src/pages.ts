import { type ConsentDescription } from "@cloudflare/workers-oauth-provider";

/** Escapes text for safe use in HTML content and attributes. */
export function escapeHtml(text: string): string {
	return text
		.replaceAll('&', "&amp;")
		.replaceAll('<', "&lt;")
		.replaceAll('>', "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll('\'', "&#039;");
}

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

const STYLE = `
:root { color-scheme: light dark; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; margin: 0; background: Canvas; color: CanvasText; }
main { max-width: 560px; margin: 3rem auto; padding: 0 1rem; }
.server { text-align: center; color: GrayText; margin-bottom: 1.5rem; }
.card { border: 1px solid color-mix(in srgb, CanvasText 15%, transparent); border-radius: 10px; padding: 1.5rem 2rem; }
h1 { font-size: 1.35rem; margin: 0 0 1rem; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.4rem 1rem; margin: 0 0 1rem; }
dt { font-weight: 600; }
dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
.warning { border-left: 4px solid #d97706; padding: 0.5rem 0.75rem; background: color-mix(in srgb, #d97706 12%, transparent); }
.actions { display: flex; justify-content: flex-end; gap: 0.75rem; margin-top: 1.5rem; }
button { font: inherit; padding: 0.6rem 1.4rem; border-radius: 6px; border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); background: transparent; color: inherit; cursor: pointer; }
button.primary { background: #0969da; border-color: #0969da; color: #fff; }
`;

function page(title: string, body: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}

const PAGE_HEADERS: readonly (readonly [string, string])[] = [
	["Content-Type", "text/html; charset=utf-8"],
	["X-Frame-Options", "DENY"],
	["Referrer-Policy", "no-referrer"],
	["Cache-Control", "no-store"],
];

/**
 * Headers for an HTML page: the given headers (such as cookies), with the page's own
 * content type and security headers replacing any of the same name. The CSP is added to any existing one.
 */
export function pageHeaders(headers: Headers = new Headers()): Headers {
	const replaced = new Set(PAGE_HEADERS.map(([name]) => name.toLowerCase()));
	const kept = [...headers].filter(([name]) => !replaced.has(name.toLowerCase()));
	return new Headers([...kept, ...PAGE_HEADERS, ["Content-Security-Policy", PAGE_CSP]] as [string, string][]);
}

function htmlResponse(html: string, status: number, headers?: Headers): Response {
	return new Response(html, { status, headers: pageHeaders(headers) });
}

/** What the approval page shows: the server, the client asking for access, and the consent handle to post back. */
export interface ConsentPageOptions {
	readonly server: { readonly name: string; readonly description?: string };
	readonly details: ConsentDescription;
	readonly handle: string;
	/** Headers from `beginConsent()`: the browser binding cookie and anti-framing headers. */
	readonly headers: Headers;
}

/** The page where the user approves a new MCP client before signing in with GitHub. */
export function consentPage({ server, details, handle, headers }: ConsentPageOptions): Response {
	const clientName = escapeHtml(details.clientName);
	const publisher = details.clientDomain
		? `<dt>Published by</dt><dd>${escapeHtml(details.clientDomain)}</dd>`
		: "";
	const unverified = details.clientDomain
		? ""
		: "<p>This app registered itself. Its name is not verified.</p>";
	const loopback = details.redirectIsLoopback
		? `<p class="warning">Access will be sent to an app on your computer. Continue only if you just started connecting from it.</p>`
		: "";
	const scopes = details.scope.length > 0 ? `<dt>Scopes</dt><dd>${escapeHtml(details.scope.join(" "))}</dd>` : "";

	return htmlResponse(
		page(
			`Connect ${details.clientName} to ${server.name}`,
			`<p class="server"><strong>${escapeHtml(server.name)}</strong>${
				server.description ? `<br>${escapeHtml(server.description)}` : ""
			}</p>
<div class="card">
<h1>Allow <strong>${clientName}</strong> to use this server?</h1>
<dl>
<dt>App</dt><dd>${clientName}</dd>
${publisher}
<dt>Sends access to</dt><dd>${escapeHtml(details.redirectHost)}</dd>
${scopes}
</dl>
${unverified}
${loopback}
<p>Approve only if you started this connection yourself. You will then sign in with GitHub.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<div class="actions">
<button type="submit" name="decision" value="deny">Deny</button>
<button type="submit" name="decision" value="approve" class="primary">Approve</button>
</div>
</form>
</div>`,
		),
		200,
		headers,
	);
}

/** Shown when the GitHub account that signed in is not on the allowlist. */
export function accessDeniedPage(login: string, headers?: Headers): Response {
	return htmlResponse(
		page(
			"Access denied",
			`<div class="card">
<h1>Access denied</h1>
<p>The GitHub account <strong>${escapeHtml(login)}</strong> is not allowed to use this server.</p>
<p>Sign in with an allowed account and try again.</p>
</div>`,
		),
		403,
		headers,
	);
}

/** Shown when the sign-in cannot continue, for example after the page expired. */
export function errorPage(message: string, status: number): Response {
	return htmlResponse(
		page(
			"Sign-in failed",
			`<div class="card">
<h1>Sign-in failed</h1>
<p>${escapeHtml(message)}</p>
<p>Start connecting again from your MCP client.</p>
</div>`,
		),
		status,
	);
}

/** What the page for an approval link shows, and the values its form posts back. */
export interface ApprovalPageOptions {
	readonly server: { readonly name: string };
	/** The GitHub account the approval is for. */
	readonly login: string;
	readonly tool: string;
	/** The approval text written by the tool. */
	readonly message: string;
	/** The signed `request` value of the link. */
	readonly request: string;
	/** The token that ties the form to this browser session. */
	readonly csrf: string;
	/** Headers to send with the page, such as the session cookie. */
	readonly headers?: Headers;
}

/**
 * Headers for the approval page. Its form must send the `Origin` header,
 * which browsers replace with `null` under the `no-referrer` policy.
 */
const approvalHeaders = (headers?: Headers): Headers =>
	new Headers([
		...[...pageHeaders(headers)].filter(([name]) => name.toLowerCase() !== "referrer-policy"),
		["Referrer-Policy", "same-origin"],
	]);

/** The page where a person approves or declines a tool call from an approval link. */
export function approvalPage(options: ApprovalPageOptions): Response {
	return new Response(
		page(
			"Approve a tool call",
			`<p class="server"><strong>${escapeHtml(options.server.name)}</strong></p>
<div class="card">
<h1>Approve this tool call?</h1>
<p class="warning">${escapeHtml(options.message)}</p>
<dl>
<dt>Tool</dt><dd>${escapeHtml(options.tool)}</dd>
<dt>Account</dt><dd>${escapeHtml(options.login)}</dd>
</dl>
<p>Approve only if you asked your AI app to do this. After you approve, the tool runs once, when your AI app calls it again with the same input.</p>
<form method="post" action="/approve">
<input type="hidden" name="request" value="${escapeHtml(options.request)}">
<input type="hidden" name="csrf" value="${escapeHtml(options.csrf)}">
<div class="actions">
<button type="submit" name="decision" value="decline">Decline</button>
<button type="submit" name="decision" value="approve" class="primary">Approve</button>
</div>
</form>
</div>`,
		),
		{ status: 200, headers: approvalHeaders(options.headers) },
	);
}

/** Shown after the person answered an approval link. */
export function approvalAnsweredPage(decision: "approved" | "declined"): Response {
	const [title, text] =
		decision === "approved"
			? ["Approved", "Go back to your AI app and ask it to continue. It can now run the tool once, with the same input."]
			: ["Declined", "The tool will not run. Your AI app is told so when it calls the tool again."];
	return htmlResponse(page(title, `<div class="card">\n<h1>${title}</h1>\n<p>${text}</p>\n</div>`), 200);
}

/** Why an approval link cannot be shown or answered. */
export type ApprovalPageProblem = "invalid" | "expired" | "answered" | "other_user" | "unverified";

const INVALID_LINK: readonly [number, string] = [403, "This approval link is not valid or has expired. Ask your AI app to call the tool again for a new link."];

const PROBLEMS: ReadonlyMap<ApprovalPageProblem, readonly [number, string]> = new Map<ApprovalPageProblem, readonly [number, string]>([
	["invalid", INVALID_LINK],
	["expired", [410, "This approval link has expired or was replaced by a newer one. Ask your AI app to call the tool again for a new link."]],
	["answered", [409, "This request was already answered. Each approval link can be answered once."]],
	["other_user", [403, "This approval is for another GitHub account. Sign in to GitHub with that account and open the link again."]],
	["unverified", [403, "The answer could not be verified. Open the approval link again and answer on that page."]],
]);

/** Shown when an approval link cannot be shown or answered. */
export function approvalProblemPage(problem: ApprovalPageProblem, headers?: Headers): Response {
	const [status, text] = PROBLEMS.get(problem) ?? INVALID_LINK;
	return htmlResponse(
		page("Approval not possible", `<div class="card">\n<h1>Approval not possible</h1>\n<p>${escapeHtml(text)}</p>\n</div>`),
		status,
		headers,
	);
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;

	const details: ConsentDescription = {
		clientId: "client-1",
		clientName: "Test Client",
		redirectUri: "https://app.example.com/callback",
		redirectHost: "app.example.com",
		redirectIsLoopback: false,
		scope: [],
	};

	interface RenderOptions {
		readonly details?: Partial<ConsentDescription>;
		readonly server?: { readonly name: string; readonly description?: string };
	}

	function render({ details: overrides = {}, server = { name: "My MCP" } }: RenderOptions = {}) {
		const headers = new Headers({ "Set-Cookie": "__Host-oauth-consent-x=1; Path=/; Secure; HttpOnly" });
		return consentPage({ server, details: { ...details, ...overrides }, handle: "handle-1", headers });
	}

	describe("escapeHtml", () => {
		it("escapes the characters that matter in HTML", () => {
			expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#039;&amp;&#039;&lt;/a&gt;");
		});
	});

	describe("consentPage", () => {
		it("shows the client and where access goes, with an approve and a deny button", async () => {
			const response = render({ server: { name: "My MCP", description: "Personal tools" } });
			expect(response.status).toBe(200);
			const html = await response.text();
			expect(html).toContain("Allow <strong>Test Client</strong> to use this server?");
			expect(html).toContain("<dd>app.example.com</dd>");
			expect(html).toContain("Personal tools");
			expect(html).toContain('name="handle" value="handle-1"');
			expect(html).toContain('value="approve"');
			expect(html).toContain('value="deny"');
			expect(html).toContain("Its name is not verified.");
			expect(html).not.toContain("app on your computer");
		});

		it("keeps the binding cookie and forbids framing and caching", () => {
			const response = render();
			expect(response.headers.get("Set-Cookie")).toContain("__Host-oauth-consent-x=1");
			expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
			expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
			expect(response.headers.get("X-Frame-Options")).toBe("DENY");
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		});

		it("escapes everything that comes from the client", async () => {
			const html = await render({
				details: { clientName: '<script>alert("x")</script>', redirectHost: "<img src=x>", scope: ["<b>"] },
			}).text();
			expect(html).not.toContain("<script>alert");
			expect(html).not.toContain("<img src=x>");
			expect(html).not.toContain("<b>");
			expect(html).toContain("&lt;script&gt;");
		});

		it("names a verified publisher and warns about local apps", async () => {
			const html = await render({ details: { clientDomain: "client.example.com", redirectIsLoopback: true, scope: ["read"] } }).text();
			expect(html).toContain("<dt>Published by</dt><dd>client.example.com</dd>");
			expect(html).not.toContain("Its name is not verified.");
			expect(html).toContain("app on your computer");
			expect(html).toContain("<dt>Scopes</dt><dd>read</dd>");
		});
	});

	describe("accessDeniedPage", () => {
		it("answers 403 and names the escaped account", async () => {
			const response = accessDeniedPage("<evil>");
			expect(response.status).toBe(403);
			expect(await response.text()).toContain("<strong>&lt;evil&gt;</strong> is not allowed");
		});
	});

	describe("errorPage", () => {
		it("uses the given status and escapes the message", async () => {
			const response = errorPage("Bad <thing>", 502);
			expect(response.status).toBe(502);
			expect(await response.text()).toContain("Bad &lt;thing&gt;");
		});
	});

	describe("approval pages", () => {
		it("show the escaped request with a form that posts back the link and the session token", async () => {
			const response = approvalPage({
				server: { name: "My <MCP>" },
				login: "octocat",
				tool: "delete_note",
				message: "Delete <note> n1?",
				request: "a.b",
				csrf: "c.d",
				headers: new Headers({ "Set-Cookie": "s=1" }),
			});
			const html = await response.text();
			expect(html).toContain("Delete &lt;note&gt; n1?");
			expect(html).toContain("My &lt;MCP&gt;");
			expect(html).toContain('name="request" value="a.b"');
			expect(html).toContain('name="csrf" value="c.d"');
			expect(html).toContain('action="/approve"');
			expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
			expect(response.headers.get("X-Frame-Options")).toBe("DENY");
			expect(response.headers.getSetCookie()).toEqual(["s=1"]);
		});

		it("confirm the answer and explain problems with a fitting status", async () => {
			expect(await approvalAnsweredPage("approved").text()).toContain("It can now run the tool once");
			expect(await approvalAnsweredPage("declined").text()).toContain("The tool will not run.");
			const statuses = (["invalid", "expired", "answered", "other_user", "unverified"] as const).map((problem) => approvalProblemPage(problem).status);
			expect(statuses).toEqual([403, 410, 409, 403, 403]);
		});
	});

	describe("pageHeaders", () => {
		it("keeps other headers, replaces the page headers and adds to the CSP without changing the input", () => {
			const input = new Headers([
				["Content-Type", "text/plain"],
				["Content-Security-Policy", "frame-ancestors 'none'"],
				["Set-Cookie", "a=1"],
				["Set-Cookie", "b=2"],
			]);
			const headers = pageHeaders(input);
			expect(headers.get("Content-Type")).toBe("text/html; charset=utf-8");
			expect(headers.getSetCookie()).toEqual(["a=1", "b=2"]);
			expect(headers.get("Content-Security-Policy")).toBe(`frame-ancestors 'none', ${PAGE_CSP}`);
			expect(input.get("Content-Type")).toBe("text/plain");
		});
	});
}
