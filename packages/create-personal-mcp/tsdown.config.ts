import { defineConfig } from "tsdown";

export default defineConfig({
	entry: { cli: "src/cli.ts" },
	format: "esm",
	platform: "node",
	target: "node22.12",
	dts: false,
	fixedExtension: false,
	clean: true,
	// Removes in-source tests from the build.
	define: { "import.meta.vitest": "undefined" },
	publint: { strict: true },
});
