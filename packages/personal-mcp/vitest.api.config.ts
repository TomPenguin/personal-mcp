import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./test-api/wrangler.jsonc" },
			miniflare: {
				bindings: {
					ALLOWED_GITHUB_USERS: "monalisa, OctoCat",
					GITHUB_CLIENT_ID: "test-github-client-id",
					GITHUB_CLIENT_SECRET: "test-github-client-secret",
					COOKIE_ENCRYPTION_KEY: "test-cookie-encryption-key-0123456789abcdef",
				},
			},
		}),
	],
	test: {
		include: ["test-api/**/*.test.ts"],
	},
});
