import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import { accessDeniedPage, consentPage, errorPage, escapeHtml } from "../src/pages.js";

const details: ConsentDescription = {
	clientId: "client-1",
	clientName: "Test Client",
	redirectUri: "https://app.example.com/callback",
	redirectHost: "app.example.com",
	redirectIsLoopback: false,
	scope: [],
};

function render(overrides: Partial<ConsentDescription> = {}, server = { name: "My MCP" } as { name: string; description?: string }) {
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
		const response = render({}, { name: "My MCP", description: "Personal tools" });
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
			clientName: '<script>alert("x")</script>',
			redirectHost: "<img src=x>",
			scope: ["<b>"],
		}).text();
		expect(html).not.toContain("<script>alert");
		expect(html).not.toContain("<img src=x>");
		expect(html).not.toContain("<b>");
		expect(html).toContain("&lt;script&gt;");
	});

	it("names a verified publisher and warns about local apps", async () => {
		const html = await render({ clientDomain: "client.example.com", redirectIsLoopback: true, scope: ["read"] }).text();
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
