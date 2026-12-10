#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { type CommandRunner } from "./check.js";
import { main, type OwnPackage } from "./main.js";
import { TOOL_TEMPLATE_DIR } from "./add-tool.js";
import { nodeFileSystem, TEMPLATE_DIR } from "./scaffold.js";

const ownPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as OwnPackage;
const OUTPUT_LIMIT = 256 * 1024 * 1024;

/** Runs a command in `cwd` with no input and collects its output. A command that cannot start exits with 1. */
const exec: CommandRunner = (command, args, cwd) =>
	new Promise((resolve) => {
		const child = execFile(
			command,
			[...args],
			{ cwd, maxBuffer: OUTPUT_LIMIT, shell: process.platform === "win32" },
			(error, stdout, stderr) => {
				if (error === null) {
					resolve({ code: 0, stdout, stderr });
					return;
				}
				// A number is the exit code. Anything else means the command could not start, for example ENOENT.
				resolve(typeof error.code === "number" ? { code: error.code, stdout, stderr } : { code: 1, stdout, stderr: error.message });
			},
		);
		child.stdin?.end();
	});

const lines = createInterface({ input: process.stdin, terminal: false });
const iterator = lines[Symbol.asyncIterator]();

try {
	process.exitCode = await main({
		argv: process.argv.slice(2),
		cwd: process.cwd(),
		userAgent: process.env.npm_config_user_agent,
		terminal: {
			readLine: async () => {
				const next = await iterator.next();
				return next.done ? undefined : next.value;
			},
			write: (text) => process.stdout.write(text),
		},
		files: nodeFileSystem,
		exec,
		templateDir: TEMPLATE_DIR,
		toolTemplateDir: TOOL_TEMPLATE_DIR,
		ownPackage,
	});
} catch (error: unknown) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
} finally {
	lines.close();
}
