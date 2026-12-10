import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => ({
	worker: {
		name: "{{WORKER_NAME}}",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
		// `cf dev --mode local-dev` serves src/dev.ts, which skips GitHub sign-in. Every other mode,
		// including `cf build` and `cf deploy`, uses src/index.ts and never includes src/dev.ts.
		entrypoint: mode === "local-dev" ? "./src/dev.ts" : "./src/index.ts",
		env: {
			// OAuth clients, grants and tokens. Created on the first `cf deploy`.
			OAUTH_KV: bindings.kv(),
			// Records tool calls for the admin tools at /mcp/admin. Created on the first `cf deploy`.
			CALL_LOG: bindings.d1(),
			// Limits tool calls per MCP client and user: `limit` calls every `period` seconds (10 or 60).
			// Use the same values as src/limits.ts; `npm run check` compares them.
			// The namespace is any number unique among the rate limiters in your account.
			TOOL_CALL_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 60, period: 60 } }),
			// Comma-separated GitHub usernames allowed to connect, for example "octocat,monalisa".
			ALLOWED_GITHUB_USERS: bindings.secret(),
			// From your GitHub OAuth app.
			GITHUB_CLIENT_ID: bindings.secret(),
			GITHUB_CLIENT_SECRET: bindings.secret(),
			// At least 32 random characters, for example from `openssl rand -hex 32`.
			COOKIE_ENCRYPTION_KEY: bindings.secret(),
			// Add the secrets your tools need here, for example:
			// WEATHER_API_KEY: bindings.secret(),
		},
		observability: { enabled: true },
	},
}));
