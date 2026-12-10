import { defineConfig } from "tsdown";
import manifest from "./package.json" with { type: "json" };

export default defineConfig({
	entry: { index: "src/index.ts", testing: "src/testing.ts", dev: "src/dev.ts" },
	format: "esm",
	platform: "neutral",
	target: "es2023",
	dts: true,
	clean: true,
	define: {
		// Removes in-source tests from the build.
		"import.meta.vitest": "undefined",
		// The build the server logs when it starts.
		PERSONAL_MCP_BUILD: JSON.stringify(`personal-mcp ${manifest.version} (built ${new Date().toISOString()})`),
	},
	deps: { neverBundle: [/^cloudflare:/] },
	publint: { strict: true },
	attw: { profile: "esm-only", level: "error" },
});
