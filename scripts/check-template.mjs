#!/usr/bin/env node
// Generates a project with the built CLI, installs the local `personal-mcp` build into it,
// and runs the project's own type check and tests.
// Run `pnpm build` first. Pass --keep to keep the generated project.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const keep = process.argv.includes("--keep");
const work = mkdtempSync(path.join(tmpdir(), "personal-mcp-template-"));

function run(command, args, options = {}) {
	console.log(`$ ${command} ${args.join(" ")}`);
	return execFileSync(command, args, { stdio: "inherit", ...options });
}

try {
	run("pnpm", ["--filter", "personal-mcp", "pack", "--pack-destination", work], { cwd: root });
	const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
	if (!tarball) throw new Error("pnpm pack did not produce a tarball");

	console.log("$ create-personal-mcp (answers: my-mcp, default Worker name, octocat)");
	execFileSync("node", [path.join(root, "packages/create-personal-mcp/dist/cli.js")], {
		cwd: work,
		input: "my-mcp\n\noctocat\n",
		stdio: ["pipe", "inherit", "inherit"],
		env: { ...process.env, npm_config_user_agent: "npm" },
	});

	const project = path.join(work, "my-mcp");
	const manifestPath = path.join(project, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.dependencies["personal-mcp"] = `file:${path.join(work, tarball)}`;
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	run("npm", ["install", "--no-audit", "--no-fund"], { cwd: project });
	run("npm", ["run", "typecheck"], { cwd: project });
	run("npm", ["test"], { cwd: project });
	console.log("Generated project passed its type check and tests.");
} finally {
	if (keep) console.log(`Kept ${work}`);
	else rmSync(work, { recursive: true, force: true });
}
