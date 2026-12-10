import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"cloudflare:workers": fileURLToPath(new URL("test/support/cloudflare-workers.ts", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		include: [],
		includeSource: ["src/**/*.ts"],
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			exclude: ["src/cli.ts"],
			reporter: ["text-summary", "text"],
			// Slightly below the measured values. Never lower them.
			thresholds: { statements: 96, branches: 92, functions: 96, lines: 96 },
		},
		server: {
			deps: {
				inline: ["@cloudflare/workers-oauth-provider"],
			},
		},
	},
});
