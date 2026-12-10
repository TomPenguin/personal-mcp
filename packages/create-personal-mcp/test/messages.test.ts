import { describe, expect, it } from "vitest";
import { nextSteps, SECURITY_CHECKLIST } from "../src/messages.js";

describe("nextSteps", () => {
	it("lists install, local development and deployment with npm", () => {
		const text = nextSteps({ dir: "my-mcp", workerName: "my-mcp", packageManager: "npm" });
		expect(text).toContain("nothing has been deployed");
		expect(text).toContain("cd my-mcp");
		expect(text).toContain("npm install");
		expect(text).toContain("http://localhost:8788/callback");
		expect(text).toContain("https://my-mcp.<your-subdomain>.workers.dev/callback");
		expect(text).toContain("npm run dev");
		expect(text).toContain("http://localhost:8788/mcp");
		for (const secret of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "COOKIE_ENCRYPTION_KEY"]) {
			expect(text).toContain(`npx wrangler secret put ${secret}`);
		}
		expect(text).toContain("npm run deploy");
		expect(text).toContain("https://my-mcp.<your-subdomain>.workers.dev/mcp");
	});

	it.each([
		["pnpm", "pnpm install", "pnpm dev", "pnpm exec wrangler secret put"],
		["yarn", "yarn install", "yarn dev", "yarn wrangler secret put"],
		["bun", "bun install", "bun dev", "bunx wrangler secret put"],
	] as const)("uses %s commands", (packageManager, install, dev, secret) => {
		const text = nextSteps({ dir: ".", workerName: "x", packageManager });
		expect(text).toContain(install);
		expect(text).toContain(dev);
		expect(text).toContain(secret);
		expect(text).not.toContain("npx ");
	});
});

describe("SECURITY_CHECKLIST", () => {
	it("covers the allowlist, OAuth apps, secrets, account security, tools and revocation", () => {
		for (const topic of [
			"ALLOWED_GITHUB_USERS",
			"two-factor authentication",
			"Cloudflare API tokens",
			"own GitHub OAuth app",
			"COOKIE_ENCRYPTION_KEY",
			".dev.vars is not committed",
			"wrangler secret put",
			"untrusted",
			"approval page",
			"Its tokens stop working",
		]) {
			expect(SECURITY_CHECKLIST).toContain(topic);
		}
		expect(SECURITY_CHECKLIST.match(/\[ \]/g)).toHaveLength(9);
	});
});
