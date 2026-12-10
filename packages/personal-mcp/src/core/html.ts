// Adapted from cloudflare/ai demos/remote-mcp-github-oauth (MIT License).
import type { ClientInfo } from "@cloudflare/workers-oauth-provider";

/** Escapes text for safe use in HTML content and attributes. */
export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

/** Returns the URL when it is a valid http(s) URL without control characters, otherwise "". */
export function sanitizeUrl(url: string): string {
	const normalized = url.trim();
	if (normalized === "" || /[\u0000-\u001f\u007f-\u009f]/.test(normalized)) return "";
	try {
		const { protocol } = new URL(normalized);
		return protocol === "https:" || protocol === "http:" ? normalized : "";
	} catch {
		return "";
	}
}

const PAGE_HEADERS = {
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; form-action 'self'; frame-ancestors 'none'",
	"Content-Type": "text/html; charset=utf-8",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
};

const STYLE = `
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; color: #333; background: #f9fafb; margin: 0; }
.container { max-width: 600px; margin: 2rem auto; padding: 1rem; }
.precard { padding: 1rem 2rem; text-align: center; }
.title { margin: 0; font-size: 1.3rem; font-weight: 400; }
.description { color: #555; }
.card { background: #fff; border-radius: 8px; box-shadow: 0 8px 36px 8px rgba(0,0,0,0.1); padding: 2rem; }
.alert { font-size: 1.4rem; font-weight: 400; margin: 0 0 1rem; text-align: center; }
.client-info { border: 1px solid #e5e7eb; border-radius: 6px; padding: 1rem 1rem 0.5rem; margin-bottom: 1.5rem; }
.client-detail { display: flex; margin-bottom: 0.5rem; align-items: baseline; }
.detail-label { font-weight: 500; min-width: 120px; }
.detail-value { font-family: SFMono-Regular, Menlo, Monaco, Consolas, monospace; word-break: break-all; font-size: 0.9em; }
.actions { display: flex; justify-content: flex-end; gap: 1rem; margin-top: 2rem; }
.button { padding: 0.75rem 1.5rem; border-radius: 6px; font-weight: 500; cursor: pointer; border: none; font-size: 1rem; }
.button-primary { background: #0070f3; color: #fff; }
@media (max-width: 640px) { .client-detail { flex-direction: column; } .actions { flex-direction: column; } .button { width: 100%; } }
`;

export interface ApprovalPageOptions {
	client: ClientInfo | null;
	server: { name: string; description?: string };
	/** Signed form state returned on approval. */
	state: string;
	csrfToken: string;
	setCookie: string;
}

/** Renders the page where the user approves an MCP client before signing in with GitHub. */
export function renderApprovalPage(request: Request, options: ApprovalPageOptions): Response {
	const { client, server, state, csrfToken, setCookie } = options;
	const serverName = escapeHtml(server.name);
	const serverDescription = server.description ? escapeHtml(server.description) : "";
	const clientName = client?.clientName ? escapeHtml(client.clientName) : "Unknown MCP client";
	const detail = (label: string, value: string) =>
		value
			? `<div class="client-detail"><div class="detail-label">${label}</div><div class="detail-value">${value}</div></div>`
			: "";
	const url = (value: string | undefined) => (value ? escapeHtml(sanitizeUrl(value)) : "");
	const redirectUris = (client?.redirectUris ?? [])
		.map((uri) => url(uri))
		.filter(Boolean)
		.map((uri) => `<div>${uri}</div>`)
		.join("");

	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${clientName} | Authorization request</title>
<style>${STYLE}</style>
</head>
<body>
<div class="container">
  <div class="precard">
    <h1 class="title"><strong>${serverName}</strong></h1>
    ${serverDescription ? `<p class="description">${serverDescription}</p>` : ""}
  </div>
  <div class="card">
    <h2 class="alert"><strong>${clientName}</strong> is requesting access</h2>
    <div class="client-info">
      ${detail("Name", clientName)}
      ${detail("Website", url(client?.clientUri))}
      ${detail("Privacy policy", url(client?.policyUri))}
      ${detail("Terms of service", url(client?.tosUri))}
      ${detail("Redirect URIs", redirectUris)}
      ${detail("Contact", client?.contacts?.length ? escapeHtml(client.contacts.join(", ")) : "")}
    </div>
    <p>Approve only if you started this connection yourself and recognize the redirect URIs above. You will then sign in with GitHub.</p>
    <form method="post" action="${escapeHtml(new URL(request.url).pathname)}">
      <input type="hidden" name="state" value="${escapeHtml(state)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="actions">
        <button type="submit" class="button button-primary">Approve</button>
      </div>
    </form>
  </div>
</div>
</body>
</html>`;
	return new Response(html, { headers: { ...PAGE_HEADERS, "Set-Cookie": setCookie } });
}

/** Renders the page shown to a GitHub account that is not on the allowlist. */
export function renderForbiddenPage(login: string, clearCookie: string): Response {
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Access denied</title>
<style>${STYLE}</style>
</head>
<body>
<div class="container"><div class="card">
<h2 class="alert">Access denied</h2>
<p>The GitHub account <strong>${escapeHtml(login)}</strong> is not allowed to use this server.</p>
<p>Sign in with an allowed account and try again.</p>
</div></div>
</body>
</html>`;
	return new Response(html, { status: 403, headers: { ...PAGE_HEADERS, "Set-Cookie": clearCookie } });
}
