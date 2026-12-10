import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				// Test values only. Real secrets go in .dev.vars and `wrangler secret put`.
				bindings: {
					ALLOWED_GITHUB_USERS: "octocat",
					GITHUB_CLIENT_ID: "test-client-id",
					GITHUB_CLIENT_SECRET: "test-client-secret",
					COOKIE_ENCRYPTION_KEY: "test-cookie-encryption-key-0123456789abcdef",
				},
			},
		}),
	],
});
