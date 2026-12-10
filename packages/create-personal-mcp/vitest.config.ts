import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: [],
		includeSource: ["src/**/*.ts"],
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			exclude: ["src/cli.ts"],
			reporter: ["text-summary", "text"],
			// Slightly below the measured values. Never lower them.
			thresholds: { statements: 99, branches: 90, functions: 99, lines: 99 },
		},
	},
});
