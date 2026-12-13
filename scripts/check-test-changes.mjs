#!/usr/bin/env node
/// <reference types="node" />
// Fails when a change removes or weakens tests compared with its base branch: a test file is deleted,
// fewer tests run, a coverage threshold in a Vitest config is lower, or there are more eslint-disable comments.
// Both trees must be checked out with their dependencies installed.
// Usage: node scripts/check-test-changes.mjs --base <base checkout> --head <change checkout> [--allow]
// With --allow, the findings are printed as warnings and the check passes.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { countRunningTests, findWeakenedTests } from "../tools/test-guard/index.js";

const { values } = parseArgs({
	options: { base: { type: "string" }, head: { type: "string" }, allow: { type: "boolean", default: false } },
});
if (values.base === undefined || values.head === undefined) throw new Error("Pass --base and --head.");
const base = path.resolve(values.base);
const head = path.resolve(values.head);
const reports = mkdtempSync(path.join(tmpdir(), "test-guard-"));
const CODE = ["*.js", "*.mjs", "*.cjs", "*.ts", "*.mts", "*.cts", "*.tsx"];
// The guard itself names the comment it counts.
const NOT_COUNTED = [":(exclude)tools/test-guard/*", ":(exclude)scripts/check-test-changes.mjs"];

/**
 * Runs a command and returns its standard output.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {string} cwd
 * @param {readonly number[]} [okStatus] Exit codes that count as success.
 */
function run(command, args, cwd, okStatus = [0]) {
	const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (!okStatus.includes(result.status ?? -1)) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${result.stderr}`);
	return result.stdout;
}

/**
 * Reads and parses a JSON file.
 * @param {string} file
 * @returns {unknown}
 */
function readJson(file) {
	/** @type {unknown} */
	const parsed = JSON.parse(readFileSync(file, "utf8"));
	return parsed;
}

/**
 * Lists the Vitest runs of a tree: `vitest run` in every workspace package with a test script,
 * and `vitest run --config vitest.api.config.ts` where that config exists.
 * @param {string} root
 */
function suites(root) {
	return ["packages", "tools"]
		.flatMap((group) => (existsSync(path.join(root, group)) ? readdirSync(path.join(root, group)).map((name) => path.join(root, group, name)) : []))
		.filter((directory) => existsSync(path.join(directory, "package.json")))
		.flatMap((directory) => {
			const manifest = /** @type {{ scripts?: { test?: string } }} */ (readJson(path.join(directory, "package.json")));
			const unit = manifest.scripts?.test === undefined ? [] : [{ directory, args: [] }];
			const api = existsSync(path.join(directory, "vitest.api.config.ts")) ? [{ directory, args: ["--config", "vitest.api.config.ts"] }] : [];
			return [...unit, ...api];
		});
}

/**
 * Runs every test suite of a tree and counts the tests that run.
 * @param {string} root
 * @param {string} label
 */
function countTests(root, label) {
	return suites(root)
		.map(({ directory, args }, index) => {
			const output = path.join(reports, `${label}-${index}.json`);
			// Failing tests are reported by the main CI job; only the count matters here.
			run("pnpm", ["exec", "vitest", "run", ...args, "--reporter=json", `--outputFile=${output}`], directory, [0, 1]);
			if (!existsSync(output)) throw new Error(`Vitest wrote no report in ${directory}.`);
			const count = countRunningTests(/** @type {{ numTotalTests: number, numPendingTests: number, numTodoTests: number }} */ (readJson(output)));
			console.log(`${label}: ${path.relative(root, directory)} ${args.join(" ")}: ${count} tests`);
			return count;
		})
		.reduce((sum, count) => sum + count, 0);
}

/**
 * Reads every Vitest config of a tree, by path.
 * @param {string} root
 */
function readConfigs(root) {
	const files = run("git", ["ls-files", "-z", "--", "vitest*.config.ts", "*/vitest*.config.ts"], root).split("\0").filter(Boolean);
	return Object.fromEntries(files.map((file) => [file, readFileSync(path.join(root, file), "utf8")]));
}

/**
 * Counts the eslint-disable comments in the code files of a tree.
 * @param {string} root
 */
function countDisables(root) {
	return run("git", ["grep", "-o", "-h", "-I", "-e", "eslint-disable", "--", ...CODE, ...NOT_COUNTED], root, [0, 1]).split("\n").filter(Boolean).length;
}

/**
 * Collects the facts of a tree.
 * @param {string} root
 * @param {string} label
 * @returns {import("../tools/test-guard/index.js").Snapshot}
 */
function snapshot(root, label) {
	return { tests: countTests(root, label), configs: readConfigs(root), disables: countDisables(root) };
}

const baseCommit = run("git", ["rev-parse", "HEAD"], base).trim();
const deleted = run("git", ["diff", "--name-only", "-z", "--diff-filter=D", "-M", baseCommit, "HEAD"], head).split("\0").filter(Boolean);
const findings = findWeakenedTests({ base: snapshot(base, "base"), head: snapshot(head, "head"), deleted });

if (findings.length === 0) {
	console.log("No test was removed or weakened.");
} else if (values.allow) {
	console.log(findings.map((finding) => `::warning::${finding}`).join("\n"));
	console.log("The label allow-test-change is set, so these changes are accepted.");
} else {
	console.error(findings.map((finding) => `::error::${finding}`).join("\n"));
	console.error("Tests were removed or weakened. If this is intended, a person adds the label allow-test-change to the pull request.");
	process.exit(1);
}
