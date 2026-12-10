import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			main: "./test-api/worker.ts",
			miniflare: {
				compatibilityDate: "2026-12-01",
				compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
				kvNamespaces: ["OAUTH_KV"],
				d1Databases: ["CALL_LOG"],
				ratelimits: { TOOL_CALL_LIMITER: { namespace_id: "1001", simple: { limit: 5, period: 60 } } },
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
