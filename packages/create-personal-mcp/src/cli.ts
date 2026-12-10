#!/usr/bin/env node
import { run } from "./main.js";

run({
	argv: process.argv.slice(2),
	input: process.stdin,
	output: process.stdout,
	cwd: process.cwd(),
	userAgent: process.env.npm_config_user_agent,
}).then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	},
);
