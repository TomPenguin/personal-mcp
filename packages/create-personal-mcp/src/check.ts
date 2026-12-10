import { type ProjectFile } from "./scaffold.js";

/** The outcome of one item: it passed, it failed, or it could not be checked. */
export type CheckStatus = "PASS" | "FAIL" | "UNKNOWN";

/** One line of the pre-deploy check. */
export interface CheckResult {
	readonly title: string;
	readonly status: CheckStatus;
	/** What was found, in one line. Never contains secret values. */
	readonly detail: string;
	/** How to fix a failure, in one line. */
	readonly fix?: string;
}

/** What a finished command returned. */
export interface CommandResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs a command without a shell in `cwd`, with no input, and returns its exit code and output. */
export type CommandRunner = (command: string, args: readonly string[], cwd: string) => Promise<CommandResult>;

/** Reading the files of the project that is checked. */
export interface CheckFileSystem {
	/** Returns the content of a file, or `undefined` when it does not exist. */
	readonly readFile: (file: string) => Promise<string | undefined>;
	/**
	 * Returns the paths of the files below `directory`, relative to it and separated by "/".
	 * Does not enter directories for which `isSkipped` returns true. Returns nothing when `directory` does not exist.
	 */
	readonly listFiles: (directory: string, isSkipped: (relativePath: string) => boolean) => Promise<readonly string[]>;
}

/** The titles of the items, in the order they are printed. */
export const CHECK_TITLES = {
	secrets: "Production secrets",
	build: "Production build",
	secretsInFiles: "Secrets in files",
	ignoredFiles: "Ignored files",
	localSecrets: "Local secrets",
	effects: "Tool effects",
	rateLimit: "Rate limit",
	typecheck: "Type check",
	tests: "Tests",
	redirectUrls: "Redirect URLs",
} as const;

/** The text in the local-development code of `personal-mcp/dev` that must never be in a production build. */
export const DEV_MARKER = "personal-mcp/dev: local development only";

/** Where `cf build` writes the build output, relative to the project. */
export const BUILD_OUTPUT_DIR = ".cloudflare/output";

/** Directories that hold dependencies, build output, certificates or version control data instead of project files. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".cloudflare", ".wrangler", "dist", ".certs", "coverage"]);

/** Files git ignores because they hold real secret values or Cloudflare credentials. */
const LOCAL_SECRET_FILES = [".env", ".env.local", ".secrets.production"];

/** The file for local values of secrets. */
const LOCAL_ENV = ".env.local";

/** Returns true for `.dev.vars` and `.dev.vars.<mode>`. While one exists, local development reads it and ignores the `.env` files. */
const isDevVarsFile = (name: string): boolean => name === ".dev.vars" || (name.startsWith(".dev.vars.") && name !== ".dev.vars.example");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_SCANNED_SIZE = 1_000_000;
const MAX_DETAIL_LENGTH = 160;
const MAX_LISTED = 5;

const pass = (title: string, detail: string): CheckResult => ({ title, status: "PASS", detail });
const fail = (title: string, detail: string, fix: string): CheckResult => ({ title, status: "FAIL", detail, fix });
const unknown = (title: string, detail: string): CheckResult => ({ title, status: "UNKNOWN", detail });

/** Lists up to five items, then how many more there are. */
const listSome = (items: readonly string[]): string =>
	items.length > MAX_LISTED ? `${items.slice(0, MAX_LISTED).join(", ")} and ${items.length - MAX_LISTED} more` : items.join(", ");

const shorten = (text: string): string => (text.length > MAX_DETAIL_LENGTH ? `${text.slice(0, MAX_DETAIL_LENGTH - 3)}...` : text);

/** Blanks comments that fill whole lines, keeping the line numbers. */
export function withoutComments(source: string): string {
	return source
		.replaceAll(/\/\*[\s\S]*?\*\//g, (comment) => comment.replaceAll(/[^\n]/g, ""))
		.split("\n")
		.map((line) => (line.trimStart().startsWith("//") ? "" : line))
		.join("\n");
}

/** Returns true when `directory` (relative to the project) holds no project files to scan. */
export const isSkippedDirectory = (directory: string): boolean => SKIPPED_DIRECTORIES.has(directory.split("/").at(-1) ?? "");

/** Returns true when the file belongs to the project and is scanned for secrets: not a `.env` file other than `.env.example`, not `.dev.vars` and not a secrets file. */
export function isScannedFile(file: string): boolean {
	const name = file.split("/").at(-1) ?? "";
	const isEnvFile = name === ".env" || name.startsWith(".env.");
	return name === ".env.example" || !(isEnvFile || isDevVarsFile(name) || name.startsWith(".secrets."));
}

/** Returns true for TypeScript source files under `src/` that are not tests. */
export const isSourceFile = (file: string): boolean =>
	file.startsWith("src/") && file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts");

/** The Worker name in `cloudflare.config.ts`. */
export const workerNameOf = (config: string): string | undefined => /\bname\s*:\s*["']([^"']+)["']/.exec(withoutComments(config))?.[1];

/** The names of the secrets `cloudflare.config.ts` declares with `bindings.secret()`. */
export function requiredSecrets(config: string): readonly string[] {
	return withoutComments(config)
		.matchAll(/^\s*([A-Za-z_]\w*)\s*:\s*bindings\.secret\(/gm)
		.map((match) => match[1] ?? "")
		.toArray();
}

/** Reads secret names from the JSON that `cf workers secrets list` prints. Returns `undefined` for anything else. */
export function parseSecretNames(stdout: string): readonly string[] | undefined {
	const parsed = ((): unknown => {
		try {
			return JSON.parse(stdout);
		} catch {
			return undefined;
		}
	})();
	const list: unknown = parsed !== null && typeof parsed === "object" && "result" in parsed ? parsed.result : parsed;
	if (!Array.isArray(list)) return undefined;
	const names = list.map((entry: unknown) =>
		entry !== null && typeof entry === "object" && "name" in entry && typeof entry.name === "string" ? entry.name : undefined,
	);
	return names.every((name) => name !== undefined) ? names : undefined;
}

/** The first line of a command's messages, without the frame `cf` draws around them. */
export function firstMessage(output: string): string {
	const first = output
		.split("\n")
		.map((line) => line.replaceAll(/[│┌└├◆┐┘─]/g, "").trim())
		.find((line) => line !== "" && line !== "Error" && !line.startsWith("npm notice"));
	return shorten(first ?? "no message");
}

/** Why `cf workers secrets list` could not list the secrets. */
function secretsListProblem(output: string, workerName: string): string {
	if (/no authentication token|not logged in|auth login/i.test(output)) {
		return "Not logged in to Cloudflare, so the production secrets could not be listed. Run `npx cf auth login` and check again.";
	}
	if (/10007|not found|does not exist/i.test(output)) {
		return `The Worker "${workerName}" is not deployed yet, so it has no production secrets. The first \`cf deploy --secrets-file\` sets them.`;
	}
	return `\`cf workers secrets list\` failed: ${firstMessage(output)}`;
}

/** Checks that every secret the config declares is set on the deployed Worker, from the output of `cf workers secrets list`. */
export function checkSecrets(options: {
	readonly workerName: string | undefined;
	readonly required: readonly string[];
	readonly listing: CommandResult | undefined;
}): CheckResult {
	const title = CHECK_TITLES.secrets;
	const { workerName, required, listing } = options;
	if (workerName === undefined || listing === undefined) return unknown(title, "cloudflare.config.ts has no Worker name.");
	if (listing.code !== 0) return unknown(title, secretsListProblem(`${listing.stderr}\n${listing.stdout}`, workerName));
	const names = parseSecretNames(listing.stdout);
	if (names === undefined) return unknown(title, "The output of `cf workers secrets list` could not be read.");
	const missing = required.filter((name) => !names.includes(name));
	return missing.length > 0
		? fail(
				title,
				`Not set on the Worker "${workerName}": ${listSome(missing)}.`,
				`Set each one with \`npx cf workers secrets update <NAME> --worker ${workerName}\`.`,
			)
		: pass(title, `All ${required.length} secrets in cloudflare.config.ts are set: ${listSome(required)}.`);
}

/** Checks that `cf build` succeeded and that its output contains no local-development code. */
export function checkProductionBuild(build: CommandResult, output: readonly ProjectFile[]): CheckResult {
	const title = CHECK_TITLES.build;
	if (build.code !== 0) {
		return fail(title, `\`cf build\` failed: ${firstMessage(`${build.stderr}\n${build.stdout}`)}`, "Run `npx cf build` and fix the errors it shows.");
	}
	if (output.length === 0) return fail(title, `\`cf build\` wrote nothing to ${BUILD_OUTPUT_DIR}.`, "Run `npx cf build` and check its output.");
	const leaks = output.filter((file) => file.content.includes(DEV_MARKER)).map((file) => file.path);
	return leaks.length > 0
		? fail(
				title,
				`Contains local-development code without sign-in: ${listSome(leaks)}.`,
				"Make sure src/index.ts never imports src/dev.ts or personal-mcp/dev, and never build with --mode local-dev.",
			)
		: pass(title, `Built ${output.length} files with \`cf build\`. No local-development code.`);
}

/** Patterns of credentials that must never be in project files, by kind. */
const SECRET_PATTERNS: readonly (readonly [string, RegExp])[] = [
	["GitHub token", /\bgh[opusr]_[A-Za-z0-9]{36,}/],
	["GitHub token", /\bgithub_pat_\w{22,}/],
	["Cloudflare API token", /\bCLOUDFLARE_API_(?:TOKEN|KEY)\s*[:=]\s*["']?[\w-]{37,}/],
	["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
	["API key", /\bsk-[\w-]{20,}/],
	["Stripe key", /\b[rs]k_live_[A-Za-z0-9]{20,}/],
	["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
	["Google API key", /\bAIza[\w-]{35}/],
	["Private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

/** The kind of credential in a line, or `undefined` when there is none. */
const secretKind = (line: string): string | undefined => SECRET_PATTERNS.find(([, pattern]) => pattern.test(line))?.[0];

/** Returns `file:line (kind)` for each line of a text file that holds a credential. */
const secretsInFile = (file: ProjectFile): readonly string[] =>
	file.content
		.split("\n")
		.map((line, index) => ({ line: index + 1, kind: secretKind(line) }))
		.filter((found) => found.kind !== undefined)
		.map((found) => `${file.path}:${found.line} (${found.kind ?? ""})`);

/** Finds credentials in file contents. Returns `file:line (kind)` for each, never the value. Skips binary and very large files. */
export function findSecrets(files: readonly ProjectFile[]): readonly string[] {
	return files.filter((file) => file.content.length <= MAX_SCANNED_SIZE && !file.content.includes("\0")).flatMap((file) => secretsInFile(file));
}

/** Checks the project files for credentials. */
export function checkSecretsInFiles(files: readonly ProjectFile[]): CheckResult {
	const title = CHECK_TITLES.secretsInFiles;
	const found = findSecrets(files);
	return found.length > 0
		? fail(
				title,
				`Looks like a secret: ${listSome(found)}.`,
				"Move the value to .env.local and `cf workers secrets update`, read it from env, and revoke it if it was ever committed.",
			)
		: pass(title, `Scanned ${files.length} files. No tokens, API keys or private keys.`);
}

/** Matches `text` against a gitignore glob with `*` and `?`, which never match "/". */
export function isGlobMatch(pattern: string, text: string): boolean {
	const [head, ...rest] = pattern;
	if (head === undefined) return text === "";
	const tail = rest.join("");
	if (head === "*") return isGlobMatch(tail, text) || (text !== "" && !text.startsWith("/") && isGlobMatch(pattern, text.slice(1)));
	if (text === "") return false;
	return (head === "?" ? !text.startsWith("/") : text.startsWith(head)) && isGlobMatch(tail, text.slice(1));
}

/** Returns true when the rules of `.gitignore` ignore the file at the project root. */
export function isIgnored(gitignore: string, file: string): boolean {
	const last = gitignore
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#") && !line.endsWith("/"))
		.findLast((rule) => isGlobMatch(rule.replace(/^!/, "").replace(/^\//, ""), file));
	return last !== undefined && !last.startsWith("!");
}

/** Checks that git ignores the files that hold real secret values. */
export function checkIgnoredFiles(gitignore: string | undefined): CheckResult {
	const title = CHECK_TITLES.ignoredFiles;
	const notIgnored = LOCAL_SECRET_FILES.filter((file) => gitignore === undefined || !isIgnored(gitignore, file));
	return notIgnored.length > 0
		? fail(title, `Not ignored by .gitignore: ${notIgnored.join(", ")}.`, "Add `.env*`, `!.env.example` and `.secrets.*` to .gitignore.")
		: pass(title, `.gitignore ignores ${LOCAL_SECRET_FILES.join(", ")}.`);
}

/** Checks that local values of secrets are in `.env.local`, not in a `.dev.vars` file that hides it. Takes the project file paths. */
export function checkLocalSecrets(files: readonly string[]): CheckResult {
	const title = CHECK_TITLES.localSecrets;
	const devVars = files.filter((file) => isDevVarsFile(file));
	return devVars.length > 0
		? fail(
				title,
				`Found ${devVars.join(", ")}. While it exists, \`cf dev\` and \`npm run preview\` ignore ${LOCAL_ENV}.`,
				`Move the values to ${LOCAL_ENV}, then delete ${devVars.join(", ")}.`,
			)
		: pass(title, `Local values of secrets are read from ${LOCAL_ENV}.`);
}

/** A tool found in the source: its name and its declared effect, when there is one. */
export interface ToolDeclaration {
	readonly file: string;
	readonly name: string;
	readonly effect: string | undefined;
}

/** Finds the `defineTool` calls in source files with their names and effects. */
export function findTools(files: readonly ProjectFile[]): readonly ToolDeclaration[] {
	return files.flatMap((file) =>
		withoutComments(file.content)
			.split(/\bdefineTool\b[^(;{}]*\(/)
			.slice(1)
			.map((segment) => {
				const call = segment.split(/\n\}\)/, 1)[0] ?? segment;
				return {
					file: file.path,
					name: /\bname\s*:\s*["'`]([^"'`]+)["'`]/.exec(call)?.[1] ?? "(unnamed)",
					effect: /\beffect\s*:\s*["'](read|write|destructive)["']/.exec(call)?.[1],
				};
			}),
	);
}

/** Checks that every tool declares an effect. */
export function checkToolEffects(sources: readonly ProjectFile[]): CheckResult {
	const title = CHECK_TITLES.effects;
	const tools = findTools(sources);
	const missing = tools.filter((tool) => tool.effect === undefined).map((tool) => `${tool.name} in ${tool.file}`);
	if (missing.length > 0) {
		return fail(title, `No effect: ${listSome(missing)}.`, 'Add `effect: "read"`, `"write"` or `"destructive"` to each defineTool, true to what the tool does.');
	}
	const declared = tools.map((tool) => `${tool.name} (${tool.effect ?? ""})`);
	return pass(
		title,
		declared.length === 0 ? "No tools of your own yet. The built-in tools declare theirs." : `Every tool declares its effect: ${listSome(declared)}.`,
	);
}

/** Reads `limit` and `period` from the first object in `text` that has both. */
function readLimit(text: string): { readonly limit: string; readonly period: string } | undefined {
	const limit = /\blimit\s*:\s*(\d+)/.exec(text)?.[1];
	const period = /\bperiod\s*:\s*(\d+)/.exec(text)?.[1];
	return limit && period ? { limit, period } : undefined;
}

/** Describes how the applied limit differs from the reported one, or returns `undefined` when they agree or one is unknown. */
function limitMismatch(
	applied: ReturnType<typeof readLimit>,
	reported: ReturnType<typeof readLimit>,
): string | undefined {
	const areConsistent = !applied || !reported || (applied.limit === reported.limit && applied.period === reported.period);
	return areConsistent
		? undefined
		: `cloudflare.config.ts applies ${applied.limit} per ${applied.period} seconds, but src/limits.ts says ${reported.limit} per ${reported.period} seconds.`;
}

/**
 * Checks that the rate limit binding is configured with the same values as `src/limits.ts`,
 * and reports the limit and whether the admin endpoint is on.
 */
export function checkRateLimit(options: { readonly config: string; readonly limits: string | undefined; readonly index: string | undefined }): CheckResult {
	const title = CHECK_TITLES.rateLimit;
	const binding = /^\s*TOOL_CALL_LIMITER\s*:\s*bindings\.rateLimit\((.*)$/m.exec(withoutComments(options.config));
	if (!binding) {
		return fail(
			title,
			"cloudflare.config.ts has no TOOL_CALL_LIMITER binding, so tool calls are not limited.",
			'Add `TOOL_CALL_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 60, period: 60 } })` to `env` in cloudflare.config.ts.',
		);
	}
	const applied = readLimit(binding[1] ?? "");
	const reported = readLimit(withoutComments(options.limits ?? ""));
	const mismatch = limitMismatch(applied, reported);
	if (mismatch !== undefined) {
		return fail(title, mismatch, "Use the same limit and period in TOOL_CALL_LIMITER in cloudflare.config.ts and in src/limits.ts.");
	}
	const shown = applied ?? reported;
	const rate = shown ? `${shown.limit} tool calls per ${shown.period} seconds per client and user` : "TOOL_CALL_LIMITER is set";
	const isAdminOff = /\badminMcp\s*:\s*false\b/.test(withoutComments(options.index ?? ""));
	return pass(title, `${rate}. Admin MCP at /mcp/admin: ${isAdminOff ? "off" : "on"}.`);
}

/** The last line of a command's output that is not empty. */
const lastLine = (text: string): string | undefined =>
	text
		.split("\n")
		.map((line) => line.trim())
		.findLast((line) => line !== "");

/** Checks that a command such as the type check or the tests exited with 0. */
export function checkCommand(title: string, command: string, result: CommandResult): CheckResult {
	if (result.code === 0) return pass(title, `\`${command}\` passed.`);
	const message = lastLine(result.stdout) ?? lastLine(result.stderr) ?? "no output";
	return fail(title, `\`${command}\` failed (exit code ${result.code}): ${shorten(message)}`, `Run \`${command}\` and fix what it reports.`);
}

const HTTP_URL = /http:\/\/(\[[^\]\s]*\]|[^\s"'`/:?#]+)[^\s"'`]*/g;

/** Finds `http://` redirect or callback URLs to hosts other than localhost. Returns `file:line` for each. */
export function findInsecureRedirects(sources: readonly ProjectFile[]): readonly string[] {
	return sources.flatMap((file) =>
		withoutComments(file.content)
			.split("\n")
			.flatMap((line, index) =>
				line
					.matchAll(HTTP_URL)
					.filter((match) => /redirect|callback/i.test(line) && !LOCAL_HOSTS.has(match[1]?.toLowerCase() ?? ""))
					.map(() => `${file.path}:${index + 1}`)
					.toArray(),
			),
	);
}

/** Checks that redirect and callback URLs in the source use https, except for localhost. */
export function checkRedirectUrls(sources: readonly ProjectFile[]): CheckResult {
	const title = CHECK_TITLES.redirectUrls;
	const insecure = findInsecureRedirects(sources);
	return insecure.length > 0
		? fail(title, `Redirect or callback URL over http: ${listSome(insecure)}.`, "Use https:// for every redirect URL except http://localhost.")
		: pass(title, "Every redirect and callback URL in src uses https, or http only for localhost.");
}

/** Formats one result as the line printed for it, with the fix on the next line for failures. */
export function formatResult(result: CheckResult): string {
	const line = `${result.status.padEnd(8)} ${result.title}: ${result.detail}\n`;
	return result.fix === undefined ? line : `${line}${" ".repeat(9)}Fix: ${result.fix}\n`;
}

/** The lines printed after the results: the counts, what could not be checked, and what to do next. */
export function formatSummary(results: readonly CheckResult[]): string {
	const count = (status: CheckStatus) => results.filter((result) => result.status === status).length;
	const notChecked = results.filter((result) => result.status === "UNKNOWN").map((result) => result.title);
	return [
		"",
		`${count("PASS")} passed, ${count("FAIL")} failed, ${count("UNKNOWN")} could not be checked.`,
		...(notChecked.length > 0 ? [`Not checked: ${notChecked.join(", ")}. Check these yourself before you deploy.`] : []),
		count("FAIL") > 0
			? "Fix the failures before you deploy. Nothing was deployed."
			: "Nothing was deployed. After reading this, deploy yourself with `npx cf deploy`.",
		"",
	].join("\n");
}

/** What `runChecks` works with: the project directory, a command runner, the project files and the output. */
export interface CheckOptions {
	readonly cwd: string;
	readonly exec: CommandRunner;
	readonly files: CheckFileSystem;
	readonly write: (text: string) => void;
}

const join = (directory: string, file: string): string => `${directory.replace(/\/$/, "")}/${file}`;

/** Reads the files with the given relative paths below `directory`, leaving out missing ones. */
async function readAll(files: CheckFileSystem, directory: string, paths: readonly string[]): Promise<readonly ProjectFile[]> {
	const read = await Promise.all(paths.map(async (file) => ({ path: file, content: await files.readFile(join(directory, file)) })));
	return read.filter((file): file is ProjectFile => file.content !== undefined);
}

/** The steps of the check, each returning one result. They run one after another. */
function checkSteps(options: CheckOptions, config: string): readonly (() => Promise<CheckResult>)[] {
	const { cwd, exec, files } = options;
	const workerName = workerNameOf(config);
	const npx = (args: readonly string[]) => exec("npx", ["--no", ...args], cwd);
	const projectFiles = async () => readAll(files, cwd, await files.listFiles(cwd, isSkippedDirectory));
	const sources = async () => {
		const all = await projectFiles();
		return all.filter((file) => isSourceFile(file.path));
	};
	return [
		async () =>
			checkSecrets({
				workerName,
				required: requiredSecrets(config),
				listing: workerName === undefined ? undefined : await npx(["cf", "workers", "secrets", "list", "--worker", workerName]),
			}),
		async () => {
			const build = await npx(["cf", "build"]);
			const output = join(cwd, BUILD_OUTPUT_DIR);
			return checkProductionBuild(build, await readAll(files, output, await files.listFiles(output, () => false)));
		},
		async () => {
			const all = await projectFiles();
			return checkSecretsInFiles(all.filter((file) => isScannedFile(file.path)));
		},
		async () => checkIgnoredFiles(await files.readFile(join(cwd, ".gitignore"))),
		async () => checkLocalSecrets(await files.listFiles(cwd, isSkippedDirectory)),
		async () => checkToolEffects(await sources()),
		async () =>
			checkRateLimit({
				config,
				limits: await files.readFile(join(cwd, "src/limits.ts")),
				index: await files.readFile(join(cwd, "src/index.ts")),
			}),
		async () => checkCommand(CHECK_TITLES.typecheck, "npm run typecheck", await exec("npm", ["run", "typecheck"], cwd)),
		async () => checkCommand(CHECK_TITLES.tests, "npm test", await exec("npm", ["test"], cwd)),
		async () => checkRedirectUrls(await sources()),
	];
}

/** Runs the steps one after another, printing each result as soon as it is known. */
async function runInOrder(steps: readonly (() => Promise<CheckResult>)[], write: (text: string) => void): Promise<readonly CheckResult[]> {
	const [step, ...rest] = steps;
	if (step === undefined) return [];
	const result = await step();
	write(formatResult(result));
	return [result, ...(await runInOrder(rest, write))];
}

/**
 * Checks the project in `cwd` before deployment and prints one line per item. Builds the project, runs its
 * type check and tests, and lists the names of the Worker's production secrets. Never deploys and never changes
 * anything on Cloudflare. Returns the process exit code: 1 when an item failed.
 */
export async function runChecks(options: CheckOptions): Promise<number> {
	const { write } = options;
	const config = await options.files.readFile(join(options.cwd, "cloudflare.config.ts"));
	if (config === undefined) {
		write("cloudflare.config.ts was not found. Run this in the root of a project created with create-personal-mcp.\n");
		return 1;
	}
	write("Checking the project before deployment. This builds it and runs its type check and tests. Nothing is deployed.\n\n");
	const results = await runInOrder(checkSteps(options, config), write);
	write(formatSummary(results));
	return results.some((result) => result.status === "FAIL") ? 1 : 0;
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;

	const ok: CommandResult = { code: 0, stdout: "", stderr: "" };
	const file = (path: string, content: string): ProjectFile => ({ path, content });
	// Built from parts so that the fake credentials below never appear whole in this file.
	const fake = (prefix: string, body: string) => `${prefix}${body}`;
	// Built from parts so that the URLs below are not mistaken for links to fix.
	const insecure = (rest: string) => ["http", rest].join("://");
	const listed = (names: readonly string[]): CommandResult => ({
		...ok,
		stdout: JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))),
	});
	const tool = (name: string, effect: string) => `export const ${name} = defineTool({\n\tname: "${name}",\n\t${effect}\n\trun: () => "ok",\n});\n`;
	const relative = (directory: string) => (directory === "/project" ? "" : `${directory.slice("/project/".length)}/`);
	const ancestors = (file: string) =>
		file
			.split("/")
			.slice(0, -1)
			.map((_part, index, parts) => parts.slice(0, index + 1).join("/"));

	const CONFIG = [
		'import { bindings, defineConfig } from "cf/config";',
		"export default defineConfig(() => ({",
		"\tworker: {",
		'\t\tname: "my-mcp",',
		"\t\tenv: {",
		'\t\t\tTOOL_CALL_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 30, period: 10 } }),',
		"\t\t\tALLOWED_GITHUB_USERS: bindings.secret(),",
		"\t\t\tGITHUB_CLIENT_ID: bindings.secret(),",
		"\t\t\t// WEATHER_API_KEY: bindings.secret(),",
		"\t\t},",
		"\t},",
		"}));",
	].join("\n");

	describe("config parsing", () => {
		it("reads the Worker name and the declared secrets, skipping comments", () => {
			expect(workerNameOf(CONFIG)).toBe("my-mcp");
			expect(workerNameOf("export default {};")).toBeUndefined();
			expect(requiredSecrets(CONFIG)).toEqual(["ALLOWED_GITHUB_USERS", "GITHUB_CLIENT_ID"]);
			expect(requiredSecrets("/*\n\tA: bindings.secret(),\n*/\n\tB: bindings.secret(),")).toEqual(["B"]);
		});
	});

	describe("checkSecrets", () => {
		const required = ["ALLOWED_GITHUB_USERS", "GITHUB_CLIENT_ID"];

		it("passes when every declared secret is set", () => {
			const result = checkSecrets({ workerName: "my-mcp", required, listing: listed([...required, "EXTRA"]) });
			expect(result.status).toBe("PASS");
			expect(result.detail).toContain("All 2 secrets");
		});

		it("fails with the missing names and how to set them", () => {
			const result = checkSecrets({ workerName: "my-mcp", required, listing: listed(["GITHUB_CLIENT_ID"]) });
			expect(result).toMatchObject({ status: "FAIL", detail: 'Not set on the Worker "my-mcp": ALLOWED_GITHUB_USERS.' });
			expect(result.fix).toContain("npx cf workers secrets update <NAME> --worker my-mcp");
		});

		it("reads the API envelope too", () => {
			const listing = { ...ok, stdout: JSON.stringify({ result: [{ name: "ALLOWED_GITHUB_USERS" }, { name: "GITHUB_CLIENT_ID" }] }) };
			expect(checkSecrets({ workerName: "x", required, listing }).status).toBe("PASS");
		});

		it.each([
			["not logged in", "┌ Error\n│ No authentication token found.\n└", /Not logged in to Cloudflare/],
			["the Worker is not deployed", "│ This Worker does not exist on your account. [code: 10007]", /not deployed yet/],
			["the command fails otherwise", "┌ Error\n│ Network unreachable\n└", /failed: Network unreachable/],
		])("cannot check when %s", (_case, stderr, detail) => {
			const result = checkSecrets({ workerName: "my-mcp", required, listing: { code: 1, stdout: "", stderr } });
			expect(result.status).toBe("UNKNOWN");
			expect(result.detail).toMatch(detail);
		});

		it("cannot check without a Worker name or with unreadable output", () => {
			expect(checkSecrets({ workerName: undefined, required, listing: undefined }).status).toBe("UNKNOWN");
			expect(checkSecrets({ workerName: "x", required, listing: { ...ok, stdout: "not json" } }).status).toBe("UNKNOWN");
			expect(parseSecretNames('[{"type":"secret_text"}]')).toBeUndefined();
			expect(parseSecretNames('{"result":null}')).toBeUndefined();
		});
	});

	describe("checkProductionBuild", () => {
		it("passes when the output has no local-development code", () => {
			const result = checkProductionBuild(ok, [file("workers/default/bundle/index.js", "export default {}")]);
			expect(result).toMatchObject({ status: "PASS", detail: "Built 1 files with `cf build`. No local-development code." });
		});

		it("fails when the output contains the local-development marker", () => {
			const result = checkProductionBuild(ok, [file("index.js", `const x = "${DEV_MARKER}";`), file("other.js", "")]);
			expect(result).toMatchObject({ status: "FAIL", detail: "Contains local-development code without sign-in: index.js." });
		});

		it("fails when the build fails or writes nothing", () => {
			const failed = checkProductionBuild({ code: 1, stdout: "", stderr: "┌ Error\n│ Could not resolve ./tools\n└" }, []);
			expect(failed).toMatchObject({ status: "FAIL", detail: "`cf build` failed: Could not resolve ./tools" });
			expect(checkProductionBuild(ok, []).status).toBe("FAIL");
		});
	});

	describe("checkSecretsInFiles", () => {
		it("passes for files without credentials, including test values", () => {
			const result = checkSecretsInFiles([
				file("vitest.config.ts", 'GITHUB_CLIENT_SECRET: "test-client-secret",\nCOOKIE_ENCRYPTION_KEY: "test-cookie-encryption-key-0123456789abcdef",'),
				file("src/tools/task.ts", 'const name = "task-list-of-the-day-for-everyone";'),
			]);
			expect(result).toMatchObject({ status: "PASS", detail: "Scanned 2 files. No tokens, API keys or private keys." });
		});

		it.each([
			["GitHub token", `const token = "${fake("ghp_", "a".repeat(36))}";`],
			["GitHub token", `token: ${fake("github_pat_", "A1".repeat(20))}`],
			["Cloudflare API token", `CLOUDFLARE_API_TOKEN=${fake("", "x".repeat(40))}`],
			["AWS access key", `key = "${fake("AKIA", "ABCDEFGHIJ234567")}"`],
			["API key", `apiKey: "${fake("sk-proj-", "a".repeat(30))}"`],
			["Private key", fake("-----BEGIN ", "RSA PRIVATE KEY-----")],
		])("fails on a %s with its file and line, never its value", (kind, line) => {
			const result = checkSecretsInFiles([file("src/a.ts", "\n"), file("src/b.ts", `// first\n${line}\n`)]);
			expect(result).toMatchObject({ status: "FAIL", detail: `Looks like a secret: src/b.ts:2 (${kind}).` });
			expect(result.fix).toContain("revoke");
		});

		it("skips binary and very large files", () => {
			const token = fake("ghp_", "b".repeat(36));
			const large = `${token}${" ".repeat(MAX_SCANNED_SIZE)}`;
			expect(findSecrets([file("image.png", `\0${token}`), file("big.txt", large)])).toEqual([]);
		});

		it("lists at most five findings", () => {
			const token = fake("ghp_", "c".repeat(36));
			const lines = Array.from({ length: 7 }, () => token);
			const result = checkSecretsInFiles([file("a.ts", lines.join("\n"))]);
			expect(result.detail).toBe("Looks like a secret: a.ts:1 (GitHub token), a.ts:2 (GitHub token), a.ts:3 (GitHub token), a.ts:4 (GitHub token), a.ts:5 (GitHub token) and 2 more.");
		});
	});

	describe("project files", () => {
		it("skips dependencies, build output, certificates and local secret files", () => {
			expect(["node_modules", "a/node_modules", ".cloudflare", ".certs", "dist", ".git"].every((directory) => isSkippedDirectory(directory))).toBe(true);
			expect(isSkippedDirectory("src")).toBe(false);
			expect([".env", ".env.local", ".env.production.local", ".dev.vars", ".dev.vars.production", ".secrets.production"].some((name) => isScannedFile(name))).toBe(false);
			expect([".env.example", "src/index.ts", "README.md", ".envrc.md"].every((name) => isScannedFile(name))).toBe(true);
			expect(["src/index.ts", "src/tools/a.ts"].every((name) => isSourceFile(name))).toBe(true);
			expect(["src/tools/a.test.ts", "test/index.test.ts", "src/env.d.ts", "README.md"].some((name) => isSourceFile(name))).toBe(false);
		});
	});

	describe("checkIgnoredFiles", () => {
		it("passes when .env files and secrets files are ignored", () => {
			expect(checkIgnoredFiles("node_modules/\n.secrets.*\n.env*\n!.env.example\n")).toMatchObject({
				status: "PASS",
				detail: ".gitignore ignores .env, .env.local, .secrets.production.",
			});
			expect(checkIgnoredFiles("/.env\n/.env.local\n/.secrets.production\n").status).toBe("PASS");
		});

		it("fails when one is not ignored, un-ignored again, or there is no .gitignore", () => {
			expect(checkIgnoredFiles(".secrets.*\n.env\n")).toMatchObject({ status: "FAIL", detail: "Not ignored by .gitignore: .env.local." });
			expect(checkIgnoredFiles(".env*\n.secrets.*\n!.env.local\n").status).toBe("FAIL");
			expect(checkIgnoredFiles(".dev.vars*\n.env*/\n# .secrets.*\n").detail).toBe("Not ignored by .gitignore: .env, .env.local, .secrets.production.");
			expect(checkIgnoredFiles(undefined).status).toBe("FAIL");
		});

		it("matches globs like git", () => {
			expect(isGlobMatch("*.vars", ".dev.vars")).toBe(true);
			expect(isGlobMatch(".dev.v?rs", ".dev.vars")).toBe(true);
			expect(isGlobMatch("*", "a/b")).toBe(false);
			expect(isGlobMatch(".dev.vars", ".dev.vars.example")).toBe(false);
			expect(isGlobMatch("a?", "a")).toBe(false);
		});
	});

	describe("checkLocalSecrets", () => {
		it("passes without a .dev.vars file", () => {
			expect(checkLocalSecrets([".env.example", ".env.local", "src/index.ts"]).status).toBe("PASS");
			expect(checkLocalSecrets(["src/.dev.vars.md", ".dev.vars.example"]).status).toBe("PASS");
		});

		it("fails while .dev.vars or .dev.vars.<mode> exists, without showing values", () => {
			expect(checkLocalSecrets([".dev.vars", ".env.local"])).toEqual({
				title: "Local secrets",
				status: "FAIL",
				detail: "Found .dev.vars. While it exists, `cf dev` and `npm run preview` ignore .env.local.",
				fix: "Move the values to .env.local, then delete .dev.vars.",
			});
			expect(checkLocalSecrets([".dev.vars.production"]).detail).toMatch(/^Found \.dev\.vars\.production\./);
		});
	});

	describe("checkToolEffects", () => {

		it("passes when every tool declares an effect", () => {
			const result = checkToolEffects([
				file("src/tools/a.ts", tool("search", 'effect: "read",')),
				file("src/tools/b.ts", `${tool("save", 'effect: "write",')}${tool("drop", "effect: 'destructive',")}`),
				file("src/index.ts", 'import { defineTool } from "personal-mcp";\nexport const x = defineTool<undefined, Env>({ name: "typed", effect: "read" });'),
			]);
			expect(result).toMatchObject({ status: "PASS", detail: "Every tool declares its effect: search (read), save (write), drop (destructive), typed (read)." });
		});

		it("fails for a tool without an effect or with a commented-out one", () => {
			const result = checkToolEffects([
				file("src/tools/a.ts", `${tool("search", "")}${tool("save", 'effect: "write",')}`),
				file("src/tools/b.ts", tool("drop", '// effect: "destructive",')),
			]);
			expect(result).toMatchObject({ status: "FAIL", detail: "No effect: search in src/tools/a.ts, drop in src/tools/b.ts." });
		});

		it("passes without tools of its own", () => {
			expect(checkToolEffects([file("src/tools/index.ts", "export const tools = [whoami];")]).detail).toMatch(/No tools of your own/);
		});
	});

	describe("checkRateLimit", () => {
		const limits = "export const TOOL_CALL_LIMIT = { limit: 30, period: 10 } as const;";

		it("reports the limit and that the admin endpoint is on", () => {
			const result = checkRateLimit({ config: CONFIG, limits, index: "createPersonalMcp({ tools });" });
			expect(result).toMatchObject({ status: "PASS", detail: "30 tool calls per 10 seconds per client and user. Admin MCP at /mcp/admin: on." });
		});

		it("reports when the admin endpoint is off and when the limit cannot be read", () => {
			const result = checkRateLimit({ config: CONFIG, limits: undefined, index: "createPersonalMcp({ adminMcp: false });" });
			expect(result.detail).toBe("30 tool calls per 10 seconds per client and user. Admin MCP at /mcp/admin: off.");
			const config = CONFIG.replace("simple: { limit: 30, period: 10 }", "simple: LIMIT");
			expect(checkRateLimit({ config, limits: undefined, index: undefined }).detail).toBe("TOOL_CALL_LIMITER is set. Admin MCP at /mcp/admin: on.");
		});

		it("fails when cloudflare.config.ts and src/limits.ts disagree", () => {
			const result = checkRateLimit({ config: CONFIG, limits: limits.replace("limit: 30", "limit: 60"), index: undefined });
			expect(result.status).toBe("FAIL");
			expect(result.detail).toContain("applies 30 per 10 seconds, but src/limits.ts says 60 per 10 seconds");
		});

		it("fails without the binding", () => {
			const config = CONFIG.replace("\t\t\tTOOL_CALL_LIMITER", "\t\t\t// TOOL_CALL_LIMITER");
			expect(checkRateLimit({ config, limits, index: undefined })).toMatchObject({ status: "FAIL" });
		});
	});

	describe("checkCommand", () => {
		it("passes on exit code 0 and fails with the last line of output otherwise", () => {
			expect(checkCommand("Tests", "npm test", ok)).toMatchObject({ status: "PASS", detail: "`npm test` passed." });
			expect(checkCommand("Tests", "npm test", { code: 1, stdout: "FAIL a.test.ts\n Tests  1 failed\n\n", stderr: "" })).toEqual({
				title: "Tests",
				status: "FAIL",
				detail: "`npm test` failed (exit code 1): Tests  1 failed",
				fix: "Run `npm test` and fix what it reports.",
			});
			expect(checkCommand("Tests", "npm test", { code: 2, stdout: "", stderr: "" }).detail).toContain("no output");
			expect(checkCommand("Tests", "npm test", { code: 1, stdout: "", stderr: "spawn npm ENOENT" }).detail).toContain("spawn npm ENOENT");
		});
	});

	describe("checkRedirectUrls", () => {
		it("passes for https and for http on localhost", () => {
			const result = checkRedirectUrls([
				file(
					"src/oauth.ts",
					[
						'const redirectUri = "https://my-mcp.example.workers.dev/oauth/notion/callback";',
						`const local = { redirect_uri: "${insecure("localhost:8788/oauth/notion/callback")}" };`,
						`const loopback = "${insecure("127.0.0.1:8788/callback")}"; const v6 = "${insecure("[::1]:8788/callback")}";`,
						`const api = "${insecure("api.example.com/v1")}";`,
						`// redirect_uri: "${insecure("example.com/callback")}"`,
					].join("\n"),
				),
			]);
			expect(result.status).toBe("PASS");
		});

		it("fails for an http redirect URL to another host", () => {
			const result = checkRedirectUrls([
				file("src/oauth.ts", `\nconst query = new URLSearchParams({ redirect_uri: "${insecure("my-mcp.example.workers.dev/oauth/callback")}" });`),
			]);
			expect(result).toMatchObject({ status: "FAIL", detail: "Redirect or callback URL over http: src/oauth.ts:2." });
		});
	});

	describe("formatResult and formatSummary", () => {
		it("prints one line per item and the fix under a failure", () => {
			expect(formatResult({ title: "Tests", status: "PASS", detail: "ok." })).toBe("PASS     Tests: ok.\n");
			expect(formatResult({ title: "Tests", status: "FAIL", detail: "bad.", fix: "Fix it." })).toBe(
				"FAIL     Tests: bad.\n         Fix: Fix it.\n",
			);
		});

		it("counts the results and names the items that were not checked", () => {
			const summary = formatSummary([
				{ title: "A", status: "PASS", detail: "" },
				{ title: "Production secrets", status: "UNKNOWN", detail: "" },
			]);
			expect(summary).toContain("1 passed, 0 failed, 1 could not be checked.");
			expect(summary).toContain("Not checked: Production secrets. Check these yourself before you deploy.");
			expect(summary).toContain("deploy yourself with `npx cf deploy`");
			expect(formatSummary([{ title: "A", status: "FAIL", detail: "" }])).toContain("Fix the failures before you deploy.");
		});
	});

	describe("runChecks", () => {
		const PROJECT: Readonly<Record<string, string>> = {
			"cloudflare.config.ts": CONFIG,
			".gitignore": ".env*\n!.env.example\n.secrets.*\n",
			".env.local": `GITHUB_CLIENT_SECRET=${fake("ghp_", "d".repeat(36))}`,
			"src/index.ts": "createPersonalMcp({ tools });",
			"src/limits.ts": "export const TOOL_CALL_LIMIT = { limit: 30, period: 10 } as const;",
			"src/tools/notes.ts": 'export const notes = defineTool({\n\tname: "notes",\n\teffect: "read",\n});\n',
			".cloudflare/output/v1/workers/default/bundle/index.js": "export default {};",
		};

		const runWith = async (project: Readonly<Record<string, string>>, results: Readonly<Record<string, CommandResult>> = {}) => {
			const exec = vi.fn((command: string, args: readonly string[]) => Promise.resolve(results[[command, ...args].join(" ")] ?? ok));
			const write = vi.fn<(text: string) => void>();
			const code = await runChecks({
				cwd: "/project",
				exec,
				files: {
					readFile: (path) => Promise.resolve(project[path.slice("/project/".length)]),
					listFiles: (directory, skip) => {
						const prefix = relative(directory);
						const below = Object.keys(project)
							.filter((path) => path.startsWith(prefix))
							.map((path) => path.slice(prefix.length));
						return Promise.resolve(below.filter((path) => ancestors(path).every((ancestor) => !skip(ancestor))));
					},
				},
				write,
			});
			return {
				code,
				commands: exec.mock.calls.map(([command, args]) => [command, ...args].join(" ")),
				text: write.mock.calls.map(([text]) => text).join(""),
			};
		};

		const SECRETS = "npx --no cf workers secrets list --worker my-mcp";

		it("runs every item in order and passes when only the secrets cannot be checked", async () => {
			const { code, commands, text } = await runWith(PROJECT, { [SECRETS]: { code: 1, stdout: "", stderr: "No authentication token found." } });
			expect(code).toBe(0);
			expect(commands).toEqual([SECRETS, "npx --no cf build", "npm run typecheck", "npm test"]);
			const statuses = text.split("\n").flatMap((line) => /^(PASS|FAIL|UNKNOWN) +([^:]+):/.exec(line)?.slice(1, 3).join(" ") ?? []);
			expect(statuses).toEqual([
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
			]);
			expect(text).toContain("Not checked: Production secrets.");
			expect(text).not.toContain("dddd");
		});

		it("returns 1 when an item fails", async () => {
			const { code, text } = await runWith(PROJECT, { "npm test": { code: 1, stdout: "1 failed", stderr: "" } });
			expect(code).toBe(1);
			expect(text).toContain("FAIL     Tests: `npm test` failed (exit code 1): 1 failed");
			expect(text).toContain("Fix the failures before you deploy.");
		});

		it("stops outside a project", async () => {
			const { code, commands, text } = await runWith({});
			expect(code).toBe(1);
			expect(commands).toEqual([]);
			expect(text).toMatch(/cloudflare.config.ts was not found/);
		});
	});
}
