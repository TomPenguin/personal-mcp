import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { nextSteps, SECURITY_CHECKLIST } from "./messages.js";
import { isUsableTarget, scaffold } from "./scaffold.js";
import { parseAllowlist, toWorkerName, validateWorkerName } from "./validate.js";

export interface RunOptions {
	argv: string[];
	input: Readable;
	output: Writable;
	cwd: string;
	userAgent?: string;
}

interface OwnPackage {
	version: string;
	devDependencies?: Record<string, string>;
}

/**
 * This package's version, which matches the `personal-mcp` release it scaffolds,
 * and its devDependencies, which pin the versions written into new projects.
 */
function ownPackage(): OwnPackage {
	return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as OwnPackage;
}

function detectPackageManager(userAgent: string | undefined) {
	const name = userAgent?.split("/")[0];
	return name === "pnpm" || name === "yarn" || name === "bun" ? name : "npm";
}

/** Runs the interactive setup. Returns the process exit code. */
export async function run({ argv, input, output, cwd, userAgent }: RunOptions): Promise<number> {
	const say = (text: string) => output.write(`${text}\n`);
	const rl = createInterface({ input, terminal: false });
	const lines = rl[Symbol.asyncIterator]();

	async function ask(question: string, fallback = ""): Promise<string | null> {
		output.write(fallback ? `${question} (${fallback}): ` : `${question}: `);
		const next = await lines.next();
		if (next.done) return null;
		return next.value.trim() || fallback;
	}

	async function askUntilValid(
		question: string,
		fallback: string,
		check: (answer: string) => string | null,
	): Promise<string | null> {
		for (;;) {
			const answer = await ask(question, fallback);
			if (answer === null) return null;
			const error = check(answer);
			if (!error) return answer;
			say(`  ${error}`);
		}
	}

	try {
		say("create-personal-mcp: your own MCP server on Cloudflare Workers, behind GitHub login.\n");

		const dirAnswer = await askUntilValid("Project directory", argv[0] ?? "my-personal-mcp", (answer) =>
			answer ? null : "Enter a directory name.",
		);
		if (dirAnswer === null) return abort(say);
		const targetDir = path.resolve(cwd, dirAnswer);
		if (!(await isUsableTarget(targetDir))) {
			say(`${targetDir} already exists and is not empty. Choose another directory.`);
			return 1;
		}

		const workerName = await askUntilValid(
			"Worker name",
			toWorkerName(path.basename(targetDir)) || "my-personal-mcp",
			validateWorkerName,
		);
		if (workerName === null) return abort(say);

		const allowlistAnswer = await askUntilValid(
			"GitHub usernames allowed to connect (comma-separated)",
			"",
			(answer) => parseAllowlist(answer).error,
		);
		if (allowlistAnswer === null) return abort(say);
		const { logins } = parseAllowlist(allowlistAnswer);

		const pkg = ownPackage();
		await scaffold({
			targetDir,
			workerName,
			allowlist: logins,
			personalMcpVersion: pkg.version,
			dependencyVersions: pkg.devDependencies ?? {},
		});

		say(`\nCreated ${targetDir}`);
		say(nextSteps({ dir: path.relative(cwd, targetDir) || ".", workerName, packageManager: detectPackageManager(userAgent) }));
		say(SECURITY_CHECKLIST);
		return 0;
	} finally {
		rl.close();
	}
}

function abort(say: (text: string) => void): number {
	say("\nCancelled. Nothing was created.");
	return 1;
}
