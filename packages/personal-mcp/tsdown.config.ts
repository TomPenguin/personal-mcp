import { defineConfig } from "tsdown";

export default defineConfig({
	entry: { index: "src/index.ts", testing: "src/testing.ts", dev: "src/dev.ts" },
	format: "esm",
	platform: "neutral",
	target: "es2023",
	dts: true,
	clean: true,
	// Removes in-source tests from the build.
	define: { "import.meta.vitest": "undefined" },
	deps: { neverBundle: [/^cloudflare:/] },
	publint: { strict: true },
	attw: { profile: "esm-only", level: "error" },
});
