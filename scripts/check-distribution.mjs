#!/usr/bin/env node
/// <reference types="node" />
// Checks that the published builds contain no tests: no `import.meta.vitest` and no reference to vitest.
// Run `pnpm build` first.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const dists = ["packages/personal-mcp/dist", "packages/create-personal-mcp/dist"].map((directory) => path.join(root, directory));

const files = dists.flatMap((directory) =>
	readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.join(entry.parentPath, entry.name)),
);
if (files.length === 0) throw new Error("No build output found. Run `pnpm build` first.");

const findings = files.flatMap((file) => {
	const content = readFileSync(file, "utf8");
	return ["import.meta.vitest", "vitest"].filter((needle) => content.includes(needle)).map((needle) => `${file}: ${needle}`);
});
if (findings.length > 0) {
	console.error(`Test code found in the build:\n${findings.join("\n")}`);
	process.exit(1);
}
console.log(`Checked ${files.length} built files: no test code.`);
