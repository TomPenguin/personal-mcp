#!/usr/bin/env node
/// <reference types="node" />
// Generates a project with the built CLI, installs the packed `personal-mcp` and `create-personal-mcp` into it,
// checks its GitHub workflow and Dependabot config, adds a tool with `add-tool`, runs the project's
// type check and tests, builds it for production, checks that the production build contains no
// local-development code, and runs the pre-deploy `check`.
// Run `pnpm build` first. Pass --keep to keep the generated project.
// It also starts `dev:local`, `dev` and `preview` at https://localhost:8788 and checks their answers,
// and checks that a running `dev:local` serves a new copy of personal-mcp after it is installed again.
// The workflow is also checked with actionlint when it is on PATH or the ACTIONLINT variable points to it.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = path.join(root, "packages/create-personal-mcp/dist/cli.js");
const shouldKeep = process.argv.includes("--keep");
const work = mkdtempSync(path.join(tmpdir(), "personal-mcp-template-"));
const DEV_MARKER = "personal-mcp/dev: local development only";
const WORKFLOW = ".github/workflows/ci.yml";
const DEPENDABOT = ".github/dependabot.yml";
const PINNED_ACTION = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
/** Every item of `create-personal-mcp check` passes in CI, except the production secrets, which need a Cloudflare login. */
const EXPECTED_CHECK = [
	"UNKNOWN Production secrets",
	"PASS Production build",
	"PASS Secrets in files",
	"PASS Ignored files",
	"PASS Local secrets",
	"PASS Tool effects",
	"PASS Rate limit",
	"PASS Type check",
	"PASS Tests",
	"PASS Redirect URLs",
];

/**
 * Prints a command and runs it with its output shown.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {import("node:child_process").ExecFileSyncOptions} [options]
 */
function run(command, args, options = {}) {
	console.log(`$ ${command} ${args.join(" ")}`);
	return execFileSync(command, args, { stdio: "inherit", ...options });
}

/**
 * Lists every file below a directory.
 * @param {string} directory
 */
function filesBelow(directory) {
	return readdirSync(directory, { recursive: true, encoding: "utf8" })
		.map((name) => path.join(directory, name))
		.filter((file) => statSync(file).isFile());
}

/**
 * @typedef {{ uses?: string, run?: string, with?: Record<string, unknown> }} Step
 * @typedef {{ on?: { pull_request?: unknown, push?: { branches?: string[] } }, permissions?: { contents?: string }, jobs?: Record<string, { steps?: Step[] }> }} Workflow
 * @typedef {{ updates?: { "package-ecosystem"?: string }[] }} Dependabot
 */

/**
 * Reads and parses a YAML file of the generated project.
 * @param {string} file
 * @returns {unknown}
 */
function readYaml(file) {
	if (!existsSync(file)) throw new Error(`The generated project has no ${file}`);
	/** @type {unknown} */
	const parsed = parse(readFileSync(file, "utf8"));
	if (typeof parsed !== "object" || parsed === null) throw new Error(`${file} is not a YAML mapping.`);
	return parsed;
}

/**
 * Returns what is wrong with the generated workflow: its triggers, permissions, pinned actions and commands.
 * @param {Workflow} workflow
 */
function workflowProblems(workflow) {
	const steps = Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? []);
	const unpinned = steps.map((step) => step.uses ?? "").filter((uses) => uses !== "" && !PINNED_ACTION.test(uses));
	const checkouts = steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
	const commands = new Set(steps.map((step) => step.run).filter((command) => command !== undefined));
	const required = ["npm ci", "npm run typecheck", "npm test", "npm run build", "npm run check"];
	return [
		[workflow.on?.pull_request !== undefined, "it must run on pull requests"],
		[workflow.on?.push?.branches?.includes("main") === true, "it must run on pushes to main"],
		[workflow.permissions?.contents === "read", "it must set permissions: contents: read"],
		[unpinned.length === 0, `actions not pinned to a commit: ${unpinned.join(", ")}`],
		[checkouts.every((step) => step.with?.["persist-credentials"] === false), "checkout must set persist-credentials: false"],
		[[...commands].every((command) => !/\bdeploy\b/.test(command)), "it must never deploy"],
		[required.every((command) => commands.has(command)), `it must run ${required.join(", ")}`],
	]
		.filter(([isFine]) => !isFine)
		.map(([, problem]) => problem);
}

/**
 * Validates the workflow with actionlint when it is available.
 * @param {string} project
 */
function lintWorkflow(project) {
	const actionlint = process.env.ACTIONLINT ?? "actionlint";
	const probe = spawnSync(actionlint, ["-version"], { stdio: "ignore" });
	if (probe.error === undefined && probe.status === 0) {
		run(actionlint, [WORKFLOW], { cwd: project });
	} else {
		console.log("actionlint was not found; checked the workflow by parsing it only.");
	}
}

/**
 * Checks the generated workflow and Dependabot config: valid YAML, CI that never deploys, actions pinned to commits.
 * @param {string} project
 */
function checkGitHubFiles(project) {
	const problems = workflowProblems(/** @type {Workflow} */ (readYaml(path.join(project, WORKFLOW))));
	if (problems.length > 0) throw new Error(`${WORKFLOW}: ${problems.join("; ")}`);
	const dependabot = /** @type {Dependabot} */ (readYaml(path.join(project, DEPENDABOT)));
	const ecosystems = new Set((dependabot.updates ?? []).map((update) => update["package-ecosystem"]));
	if (!ecosystems.has("npm") || !ecosystems.has("github-actions")) {
		throw new Error(`${DEPENDABOT} must update npm packages and GitHub Actions.`);
	}
	lintWorkflow(project);
	console.log(`${WORKFLOW} and ${DEPENDABOT} are valid.`);
}

/**
 * Runs `create-personal-mcp check` without Cloudflare credentials and checks each item's status.
 * @param {string} project
 */
function runPreDeployCheck(project) {
	const home = path.join(work, "home");
	mkdirSync(home, { recursive: true });
	const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), CLOUDFLARE_AUTH_USE_KEYRING: "false" };
	delete env.CLOUDFLARE_API_TOKEN;
	delete env.CLOUDFLARE_AUTH_PROFILE;
	console.log("$ npm run check (without Cloudflare credentials)");
	const output = execFileSync("npm", ["run", "check"], { cwd: project, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
	console.log(output);
	const statuses = output
		.split("\n")
		.map((line) => /^(PASS|FAIL|UNKNOWN) +([^:]+):/.exec(line))
		.filter((match) => match !== null)
		.map((match) => `${match[1]} ${match[2]}`);
	if (JSON.stringify(statuses) !== JSON.stringify(EXPECTED_CHECK)) {
		throw new Error(`Unexpected check results:\n${statuses.join("\n")}\nExpected:\n${EXPECTED_CHECK.join("\n")}`);
	}
}

const LOCAL_URL = "https://localhost:8788";

/**
 * Sends `tools/list` to an MCP endpoint of the running server, accepting its self-signed certificate.
 * @param {string} path
 * @returns {{ status: number, body: string }}
 */
function listTools(path) {
	return postRpc(path, "tools/list", {});
}

/**
 * Sends one JSON-RPC request to an MCP endpoint of the running server, accepting its self-signed certificate.
 * @param {string} path
 * @param {string} method
 * @param {unknown} params
 * @returns {{ status: number, body: string }}
 */
function postRpc(path, method, params) {
	const output = execFileSync(
		"curl",
		[
			"-sk",
			"-w",
			"\n%{http_code}",
			"-X",
			"POST",
			`${LOCAL_URL}${path}`,
			"-H",
			"Content-Type: application/json",
			"-H",
			"Accept: application/json, text/event-stream",
			"-d",
			JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		],
		{ encoding: "utf8" },
	);
	const lines = output.trimEnd().split("\n");
	return { status: Number(lines.at(-1)), body: lines.slice(0, -1).join("\n") };
}

/**
 * Waits until the server answers, up to 90 seconds.
 * @returns {Promise<void>}
 */
function waitForServer() {
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const timer = setInterval(() => {
			const result = spawnSync("curl", ["-sk", "-o", "/dev/null", `${LOCAL_URL}/.well-known/oauth-authorization-server`]);
			if (result.status !== 0 && Date.now() - started <= 90_000) return;
			clearInterval(timer);
			if (result.status === 0) resolve();
			else reject(new Error(`No server at ${LOCAL_URL}`));
		}, 1000);
	});
}

/**
 * Starts `npm run <script>`, runs `check` against it and stops it.
 * @param {string} project
 * @param {string} script
 * @param {() => void | Promise<void>} check
 */
async function withServer(project, script, check) {
	console.log(`$ npm run ${script} (checking ${LOCAL_URL})`);
	const server = spawn("npm", ["run", script], { cwd: project, detached: true, stdio: "ignore" });
	try {
		await waitForServer();
		await check();
	} finally {
		if (server.pid !== undefined) process.kill(-server.pid, "SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
}

/**
 * Copies the packed personal-mcp with a different name for the local developer, so a test can tell the copies apart.
 * @param {string} tarball
 */
function renamedDeveloperTarball(tarball) {
	const directory = path.join(work, "reinstalled");
	mkdirSync(directory, { recursive: true });
	run("tar", ["-xzf", tarball, "-C", directory]);
	const devModule = path.join(directory, "package/dist/dev.js");
	const original = readFileSync(devModule, "utf8");
	const renamed = original.replace('"Local developer"', '"Reinstalled developer"');
	if (renamed === original) throw new Error(`${devModule} does not name the local developer.`);
	writeFileSync(devModule, renamed);
	const output = path.join(work, "personal-mcp-reinstalled.tgz");
	run("tar", ["-czf", output, "-C", directory, "package"]);
	return output;
}

/**
 * The display name `whoami` returns on the running server, or an empty string when it does not answer.
 * @returns {string}
 */
function developerName() {
	const response = postRpc("/mcp", "tools/call", { name: "whoami", arguments: {} });
	return /Local developer|Reinstalled developer/.exec(response.body)?.[0] ?? "";
}

/**
 * Waits up to 60 seconds until the running server answers with the given developer name.
 * @param {string} name
 * @returns {Promise<boolean>}
 */
function didServeDeveloper(name) {
	const started = Date.now();
	return new Promise((resolve) => {
		const timer = setInterval(() => {
			const isServed = developerName() === name;
			if (!isServed && Date.now() - started <= 60_000) return;
			clearInterval(timer);
			resolve(isServed);
		}, 1000);
	});
}

/**
 * Installs another copy of personal-mcp while `dev:local` runs and checks that the server then runs the new copy.
 * @param {string} project
 * @param {string} tarball
 */
async function checkReinstall(project, tarball) {
	const reinstalled = renamedDeveloperTarball(tarball);
	await withServer(project, "dev:local", async () => {
		if (!(await didServeDeveloper("Local developer"))) throw new Error("dev:local did not answer whoami.");
		run("npm", ["install", "--no-audit", "--no-fund", "--no-save", `personal-mcp@file:${reinstalled}`], { cwd: project });
		if (!(await didServeDeveloper("Reinstalled developer"))) {
			throw new Error("dev:local still runs the old copy of personal-mcp after it was installed again.");
		}
	});
	console.log("dev:local runs the new copy of personal-mcp after it is installed again.");
}

/**
 * Checks the three ways to run the project locally: without sign-in, with sign-in, and the production build.
 * @param {string} project
 */
async function checkLocalServers(project) {
	mkdirSync(path.join(project, ".certs"), { recursive: true });
	run("openssl", [
		"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
		"-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
		"-keyout", path.join(project, ".certs/localhost-key.pem"),
		"-out", path.join(project, ".certs/localhost.pem"),
	]);
	writeFileSync(
		path.join(project, ".env.local"),
		["ALLOWED_GITHUB_USERS=octocat", "GITHUB_CLIENT_ID=test-client-id", "GITHUB_CLIENT_SECRET=test-client-secret", "COOKIE_ENCRYPTION_KEY=test-cookie-encryption-key-0123456789abcdef", ""].join("\n"),
	);
	await withServer(project, "dev:local", () => {
		const tools = listTools("/mcp");
		if (tools.status !== 200 || !tools.body.includes("whoami")) throw new Error(`dev:local did not list the tools: ${tools.status} ${tools.body}`);
		const admin = listTools("/mcp/admin");
		if (admin.status !== 200 || !admin.body.includes("revoke_client")) throw new Error(`dev:local did not list the admin tools: ${admin.status}`);
	});
	await withServer(project, "dev", () => {
		const response = listTools("/mcp");
		if (response.status !== 401) throw new Error(`dev answered ${response.status} without sign-in instead of 401`);
	});
	await withServer(project, "preview", () => {
		const response = listTools("/mcp");
		if (response.status !== 401) throw new Error(`preview answered ${response.status} without sign-in instead of 401`);
	});
	console.log("dev:local serves the tools without sign-in; dev and preview require sign-in.");
}

try {
	run("pnpm", ["--filter", "personal-mcp", "--filter", "create-personal-mcp", "pack", "--pack-destination", work], { cwd: root });
	const tarballs = readdirSync(work).filter((file) => file.endsWith(".tgz"));
	const tarball = tarballs.find((file) => file.startsWith("personal-mcp-"));
	const cliTarball = tarballs.find((file) => file.startsWith("create-personal-mcp-"));
	if (!tarball || !cliTarball) throw new Error("pnpm pack did not produce both tarballs");

	console.log("$ create-personal-mcp (answers: my-mcp, default Worker name, octocat)");
	execFileSync("node", [cli], {
		cwd: work,
		input: "my-mcp\n\noctocat\n",
		stdio: ["pipe", "inherit", "inherit"],
		env: { ...process.env, npm_config_user_agent: "npm" },
	});

	const project = path.join(work, "my-mcp");
	const manifestPath = path.join(project, "package.json");
	/** @type {unknown} */
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (
		typeof manifest !== "object" ||
		manifest === null ||
		!("dependencies" in manifest) ||
		typeof manifest.dependencies !== "object" ||
		!("devDependencies" in manifest) ||
		typeof manifest.devDependencies !== "object"
	) {
		throw new Error("The generated package.json has no dependencies.");
	}
	const localManifest = {
		...manifest,
		dependencies: { ...manifest.dependencies, "personal-mcp": `file:${path.join(work, tarball)}` },
		devDependencies: { ...manifest.devDependencies, "create-personal-mcp": `file:${path.join(work, cliTarball)}` },
	};
	writeFileSync(manifestPath, `${JSON.stringify(localManifest, undefined, 2)}\n`);

	checkGitHubFiles(project);
	run("npm", ["install", "--no-audit", "--no-fund"], { cwd: project });
	run("npm", ["run", "add-tool", "--", "sample_tool", "write"], { cwd: project });
	run("npm", ["run", "add-tool", "--", "sample_removal", "destructive"], { cwd: project });
	run("npm", ["run", "typecheck"], { cwd: project });
	run("npm", ["test"], { cwd: project });
	const output = path.join(project, ".cloudflare/output/v1");
	const filesWithMarker = () => {
		const built = filesBelow(output);
		if (built.length === 0) throw new Error(`The build wrote nothing to ${output}`);
		return built.filter((file) => readFileSync(file, "utf8").includes(DEV_MARKER));
	};

	// The local build must contain the marker, or the check below would prove nothing.
	run("npx", ["cf", "build", "--mode", "local-dev"], { cwd: project });
	if (filesWithMarker().length === 0) throw new Error("The local build does not contain the marker of personal-mcp/dev.");

	run("npx", ["cf", "build"], { cwd: project });
	const leaks = filesWithMarker();
	if (leaks.length > 0) {
		throw new Error(`The production build contains local-development code:\n${leaks.join("\n")}`);
	}
	console.log("The production build contains no local-development code.");
	runPreDeployCheck(project);
	await checkLocalServers(project);
	await checkReinstall(project, path.join(work, tarball));
	console.log("Generated project passed the GitHub files check, add-tool, its type check, its tests, the production build check, the pre-deploy check, the local servers and a reinstall while dev:local runs.");
} finally {
	if (shouldKeep) console.log(`Kept ${work}`);
	else rmSync(work, { recursive: true, force: true });
}
