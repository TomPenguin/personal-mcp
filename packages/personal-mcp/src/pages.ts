import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

/** Escapes text for safe use in HTML content and attributes. */
export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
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

function htmlResponse(html: string, status: number, headers = new Headers()): Response {
	headers.set("Content-Type", "text/html; charset=utf-8");
	headers.append("Content-Security-Policy", PAGE_CSP);
	headers.set("X-Frame-Options", "DENY");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("Cache-Control", "no-store");
	return new Response(html, { status, headers });
}

export interface ConsentPageOptions {
	server: { name: string; description?: string };
	details: ConsentDescription;
	handle: string;
	/** Headers from `beginConsent()`: the browser binding cookie and anti-framing headers. */
	headers: Headers;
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
