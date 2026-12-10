import { describe, expect, it } from "vitest";
import { escapeHtml, sanitizeUrl } from "../src/core/html";
import { addApprovedClient, isClientApproved, sign, validateCsrfToken, verify } from "../src/core/security";

const SECRET = "0123456789abcdef0123456789abcdef";

function requestWithCookie(setCookie: string): Request {
	return new Request("https://example.com/authorize", {
		headers: { Cookie: setCookie.split(";")[0] as string },
	});
}

describe("sign / verify", () => {
	it("round-trips and rejects tampering or a different key", async () => {
		const signed = await sign('{"clientId":"abc","note":"日本語"}', SECRET);
		expect(await verify(signed, SECRET)).toBe('{"clientId":"abc","note":"日本語"}');
		expect(await verify(signed, `${SECRET}x`)).toBeNull();
		const [mac, body] = signed.split(".");
		expect(await verify(`${mac}.${btoa('{"clientId":"evil"}')}`, SECRET)).toBeNull();
		expect(await verify(`${body}`, SECRET)).toBeNull();
		expect(await verify("zz.zz", SECRET)).toBeNull();
	});
});

describe("approved clients cookie", () => {
	it("remembers approved clients only with a valid signature", async () => {
		const setCookie = await addApprovedClient(new Request("https://example.com"), "client-1", SECRET);
		expect(setCookie).toMatch(/^__Host-APPROVED_CLIENTS=.+; HttpOnly; Secure; Path=\/; SameSite=Lax/);
		const request = requestWithCookie(setCookie);
		expect(await isClientApproved(request, "client-1", SECRET)).toBe(true);
		expect(await isClientApproved(request, "client-2", SECRET)).toBe(false);
		expect(await isClientApproved(request, "client-1", "another-secret-another-secret-xx")).toBe(false);
	});
});

describe("validateCsrfToken", () => {
	it("requires the form token to match the cookie", () => {
		const form = new FormData();
		form.set("csrf_token", "token-1");
		expect(() => validateCsrfToken(form, requestWithCookie("__Host-CSRF_TOKEN=token-1"))).not.toThrow();
		expect(() => validateCsrfToken(form, requestWithCookie("__Host-CSRF_TOKEN=token-2"))).toThrow(/mismatch/);
		expect(() => validateCsrfToken(form, new Request("https://example.com"))).toThrow(/cookie/);
	});
});

describe("html helpers", () => {
	it("escapes HTML and only allows http(s) URLs", () => {
		expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#039;&amp;&#039;&lt;/a&gt;");
		expect(sanitizeUrl("https://example.com/cb")).toBe("https://example.com/cb");
		expect(sanitizeUrl("javascript:alert(1)")).toBe("");
		expect(sanitizeUrl("https://example.com/\u0000")).toBe("");
	});
});
