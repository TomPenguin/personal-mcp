import path from "node:path";
import { addTool, EFFECT_QUESTION, validateToolEffect } from "./add-tool.js";
import { type CommandRunner, runChecks } from "./check.js";
import { nextSteps, type PackageManager, SECURITY_CHECKLIST } from "./messages.js";
import { type ProjectFile, type ProjectFileSystem, renderProject } from "./scaffold.js";
import { err, ok, type Result } from "./result.js";
import { parseAllowlist, toWorkerName, validateWorkerName } from "./validate.js";

/** Reading answers and writing text in the terminal. */
export interface Terminal {
	/** Returns the next line the user typed, or `undefined` when input has ended. */
	readonly readLine: () => Promise<string | undefined>;
	/** Prints `text` as it is, without adding a line break. */
	readonly write: (text: string) => void;
}

/** This package's version and the versions it pins in new projects. */
export interface OwnPackage {
	readonly version: string;
	readonly devDependencies?: Readonly<Record<string, string>>;
}

/** What the CLI works with: its arguments, the current directory, the terminal and the file system. */
export interface RunOptions {
	/** The command-line arguments after the program name. */
	readonly argv: readonly string[];
	/** The directory the CLI was started in. New projects and tools are created relative to it. */
	readonly cwd: string;
	/** `npm_config_user_agent`, which tells which package manager started the CLI. Defaults to npm when missing. */
	readonly userAgent?: string;
	readonly terminal: Terminal;
	readonly files: ProjectFileSystem;
	/** Runs the commands of `check`: the build, the type check, the tests and the listing of production secret names. */
	readonly exec: CommandRunner;
	/** Where the files of a new project are read from. */
	readonly templateDir: string;
	/** Where `add-tool` reads the files of a new tool from. */
	readonly toolTemplateDir: string;
	readonly ownPackage: OwnPackage;
}

/** The package manager that started the CLI, from `npm_config_user_agent`. */
export function detectPackageManager(userAgent: string | undefined): PackageManager {
	const name = userAgent?.split("/", 1)[0];
	return name === "pnpm" || name === "yarn" || name === "bun" ? name : "npm";
}

/** Formats a question, showing the answer used when the user just presses Enter. */
export const question = (text: string, fallback: string): string => (fallback ? `${text} (${fallback}): ` : `${text}: `);

/** A question to the user: its text, the answer used for an empty line, and the check the answer must pass. */
interface Prompt {
	readonly text: string;
	readonly fallback: string;
	/** Returns why the answer cannot be used, or `undefined` when it can. */
	readonly check: (answer: string) => string | undefined;
}

/**
 * Asks until `prompt.check` accepts the answer, printing `problem` (why the previous answer was refused) first.
 * Returns `undefined` when input ends first.
 */
async function askUntilValid(terminal: Terminal, prompt: Prompt, problem?: string): Promise<string | undefined> {
	if (problem) terminal.write(`  ${problem}\n`);
	terminal.write(question(prompt.text, prompt.fallback));
	const line = await terminal.readLine();
	if (line === undefined) return undefined;
	const answer = line.trim() || prompt.fallback;
	const error = prompt.check(answer);
	return error ? askUntilValid(terminal, prompt, error) : answer;
}

const CANCELLED = "\nCancelled. Nothing was created.\n";

/** The answers to the setup questions. */
interface Answers {
	readonly targetDirectory: string;
	readonly workerName: string;
	readonly allowlist: readonly string[];
}

/** Asks the setup questions. Fails with the process exit code when input ends or the directory cannot be used. */
async function askAnswers(options: RunOptions): Promise<Result<Answers, number>> {
	const { terminal, files, cwd } = options;
	const directoryAnswer = await askUntilValid(terminal, {
		text: "Project directory",
		fallback: options.argv[0] ?? "my-personal-mcp",
		check: (answer) => (answer ? undefined : "Enter a directory name."),
	});
	if (directoryAnswer === undefined) return err(cancel(terminal));
	const targetDirectory = path.resolve(cwd, directoryAnswer);
	if (!(await files.isUsableTarget(targetDirectory))) {
		terminal.write(`${targetDirectory} already exists and is not empty. Choose another directory.\n`);
		return err(1);
	}

	const workerName = await askUntilValid(terminal, {
		text: "Worker name",
		fallback: toWorkerName(path.basename(targetDirectory)) || "my-personal-mcp",
		check: validateWorkerName,
	});
	if (workerName === undefined) return err(cancel(terminal));

	const allowlistAnswer = await askUntilValid(terminal, {
		text: "GitHub usernames allowed to connect (comma-separated)",
		fallback: "",
		check: (answer) => {
			const parsed = parseAllowlist(answer);
			return parsed.ok ? undefined : parsed.error;
		},
	});
	if (allowlistAnswer === undefined) return err(cancel(terminal));
	const allowlist = parseAllowlist(allowlistAnswer);
	return ok({ targetDirectory, workerName, allowlist: allowlist.ok ? allowlist.value : [] });
}

/** Runs the interactive setup. Returns the process exit code. */
export async function run(options: RunOptions): Promise<number> {
	const { terminal, files, cwd } = options;
	const say = (text: string) => {
		terminal.write(`${text}\n`);
	};
	say("create-personal-mcp: your own MCP server on Cloudflare Workers, behind GitHub login.\n");

	const answers = await askAnswers(options);
	if (!answers.ok) return answers.error;
	const { targetDirectory, workerName, allowlist } = answers.value;

	const project = renderProject(await files.readFiles(options.templateDir), {
		workerName,
		allowlist,
		personalMcpVersion: options.ownPackage.version,
		dependencyVersions: options.ownPackage.devDependencies ?? {},
	});
	if (!project.ok) {
		say(project.error);
		return 1;
	}
	await files.writeFiles(targetDirectory, project.value);

	say(`\nCreated ${targetDirectory}`);
	say(
		nextSteps({
			dir: path.relative(cwd, targetDirectory) || ".",
			workerName,
			packageManager: detectPackageManager(options.userAgent),
		}),
	);
	say(SECURITY_CHECKLIST);
	return 0;
}

/**
 * Runs the command given on the command line: `add-tool <name> [effect]` adds a tool to the project in `cwd`
 * and asks for the effect when it is not given; `check` checks the project in `cwd` before deployment;
 * anything else creates a new project. Returns the process exit code.
 */
export async function main(options: RunOptions): Promise<number> {
	const [command, name, effect] = options.argv;
	if (command === "check") {
		return runChecks({ cwd: options.cwd, exec: options.exec, files: options.files, write: options.terminal.write });
	}
	if (command !== "add-tool") return run(options);
	const askEffect = () => askUntilValid(options.terminal, { text: EFFECT_QUESTION, fallback: "", check: validateToolEffect });
	return addTool({
		name,
		effect: effect ?? (name ? await askEffect() : undefined),
		cwd: options.cwd,
		files: options.files,
		write: options.terminal.write,
		templateDir: options.toolTemplateDir,
	});
}

function cancel(terminal: Terminal): number {
	terminal.write(CANCELLED);
	return 1;
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;

	const TEMPLATE: readonly ProjectFile[] = [
		{ path: "_gitignore", content: ".env*\n!.env.example\n" },
		{ path: ".env.example", content: "ALLOWED_GITHUB_USERS=\nGITHUB_CLIENT_ID=\n" },
		{ path: "package.json", content: '{ "name": "{{WORKER_NAME}}", "personal-mcp": "^{{PERSONAL_MCP_VERSION}}", "zod": "{{VERSION:zod}}" }' },
		{ path: "src/index.ts", content: 'name: "{{WORKER_NAME}}"' },
	];

	/**
	 * Runs the CLI against scripted answers, a template in memory and a file system in memory.
	 * Returns the exit code, everything printed and the files written, by absolute path.
	 */
	async function runWith(
		answers: readonly string[],
		overrides: Partial<Pick<RunOptions, "argv" | "userAgent" | "ownPackage" | "exec">> & {
			/** Directories that already exist and are not empty. */
			readonly existing?: readonly string[];
			readonly files?: Readonly<Record<string, string>>;
			readonly command?: typeof run;
		} = {},
	) {
		const remaining = answers.values();
		const files = new Map(Object.entries(overrides.files ?? {}));
		const write = vi.fn<(text: string) => void>();
		const writeFiles = vi.fn((_directory: string, _files: readonly ProjectFile[]) => Promise.resolve());
		const code = await (overrides.command ?? run)({
			argv: overrides.argv ?? [],
			cwd: "/work",
			userAgent: overrides.userAgent ?? "pnpm/12.0.0 node/v24",
			terminal: { readLine: () => Promise.resolve(remaining.next().value), write },
			files: {
				isUsableTarget: (directory) => Promise.resolve(!(overrides.existing ?? []).includes(directory)),
				readFile: (file) => Promise.resolve(files.get(file)),
				listFiles: (directory) =>
					Promise.resolve(
						files
							.keys()
							.filter((file) => file.startsWith(`${directory}/`))
							.map((file) => file.slice(directory.length + 1))
							.toArray(),
					),
				readFiles: (directory) => Promise.resolve(directory === "/template" ? TEMPLATE : []),
				writeFiles,
			},
			exec: overrides.exec ?? (() => Promise.resolve({ code: 0, stdout: "[]", stderr: "" })),
			templateDir: "/template",
			toolTemplateDir: "/tool-template",
			ownPackage: overrides.ownPackage ?? { version: "1.2.3", devDependencies: { zod: "^4.0.0" } },
		});
		const written = new Map(
			writeFiles.mock.calls.flatMap(([directory, projectFiles]) =>
				projectFiles.map((file) => [`${directory}/${file.path}`, file] as const),
			),
		);
		return { code, text: write.mock.calls.map(([text]) => text).join(""), written };
	}

	describe("run", () => {
		it("generates a project from the answers and prints the next steps", async () => {
			const { code, text, written } = await runWith(["", "", "", "bad--name", "octocat, monalisa"], { argv: ["my-server"] });
			expect(code).toBe(0);
			expect(text).toContain("Project directory (my-server): ");
			expect(text).toContain("Worker name (my-server): ");
			expect(text).toMatch(/Enter at least one GitHub username/);
			expect(text).toMatch(/Not a valid GitHub username: bad--name/);
			expect(text).toContain("Created /work/my-server");
			expect(text).toMatch(/pnpm exec cf workers secrets update ALLOWED_GITHUB_USERS --worker my-server/);
			expect(text).toMatch(/pnpm run dev:local/);
			expect(text).toMatch(/pnpm run preview/);
			expect(text).toMatch(/pnpm run check/);
			expect(text).toMatch(/pnpm exec cf deploy --secrets-file \.secrets\.production/);
			expect(text).toMatch(/nothing has been deployed/);
			expect(text).toMatch(/https:\/\/my-server\.<your-subdomain>\.workers\.dev\/mcp/);
			expect(text).toMatch(/Before you use it in production/);
			expect(text).toMatch(/cd my-server/);

			expect(written.keys().toArray()).toEqual([
				"/work/my-server/.env.example",
				"/work/my-server/.env.local",
				"/work/my-server/.gitignore",
				"/work/my-server/package.json",
				"/work/my-server/src/index.ts",
			]);
			expect(written.get("/work/my-server/.env.local")).toEqual({
				path: ".env.local",
				content: "ALLOWED_GITHUB_USERS=octocat,monalisa\nGITHUB_CLIENT_ID=\n",
				mode: 0o600,
			});
			expect(written.get("/work/my-server/package.json")?.content).toBe(
				'{ "name": "my-server", "personal-mcp": "^1.2.3", "zod": "^4.0.0" }',
			);
			expect(written.get("/work/my-server/src/index.ts")?.content).toBe('name: "my-server"');
		});

		it("uses defaults for empty answers and re-asks invalid Worker names", async () => {
			const { code, text, written } = await runWith(["", "Bad_Name", "", "octocat"]);
			expect(code).toBe(0);
			expect(text).toContain("Project directory (my-personal-mcp):");
			expect(text).toContain("Worker name (my-personal-mcp):");
			expect(text).toMatch(/Use lowercase letters, digits and hyphens/);
			expect(written.get("/work/my-personal-mcp/src/index.ts")?.content).toBe('name: "my-personal-mcp"');
		});

		it("derives the Worker name from the directory", async () => {
			const { code, text, written } = await runWith(["Notes Server", "", "octocat"]);
			expect(code).toBe(0);
			expect(text).toContain("Worker name (notes-server):");
			expect(written.get("/work/Notes Server/src/index.ts")?.content).toBe('name: "notes-server"');
		});

		it("de-duplicates usernames and accepts spaces as separators", async () => {
			const { written } = await runWith(["dedupe", "", "octocat octocat  monalisa"]);
			expect(written.get("/work/dedupe/.env.local")?.content).toMatch(/^ALLOWED_GITHUB_USERS=octocat,monalisa$/m);
		});

		it("prints npm commands when started with npm", async () => {
			const { code, text } = await runWith(["", "", "octocat"], { argv: ["npm-project"], userAgent: "npm/11.0.0 node/v24" });
			expect(code).toBe(0);
			expect(text).toContain("npm run dev");
			expect(text).toContain("npm run preview");
			expect(text).toContain("npm run check");
			expect(text).toContain("npx cf auth login");
		});

		it("refuses a non-empty directory", async () => {
			const { code, text, written } = await runWith(["taken"], { existing: ["/work/taken"] });
			expect(code).toBe(1);
			expect(text).toMatch(/not empty/);
			expect(written.size).toBe(0);
		});

		it.each([
			["the directory", []],
			["the Worker name", ["half-done"]],
			["an allowlist", ["half-done", ""]],
		] as const)("creates nothing when input ends before %s is given", async (_step, answers) => {
			const { code, text, written } = await runWith(answers);
			expect(code).toBe(1);
			expect(text).toMatch(/Nothing was created/);
			expect(written.size).toBe(0);
		});

		it("creates nothing when a template dependency has no version", async () => {
			const { code, text, written } = await runWith(["x", "", "octocat"], { ownPackage: { version: "1.0.0" } });
			expect(code).toBe(1);
			expect(text).toMatch(/No version is defined for the template dependency "zod"/);
			expect(written.size).toBe(0);
		});
	});

	describe("detectPackageManager", () => {
		it("reads the package manager from the user agent", () => {
			expect(detectPackageManager("pnpm/12.0.0 node/v24")).toBe("pnpm");
			expect(detectPackageManager("yarn/4.0.0")).toBe("yarn");
			expect(detectPackageManager("bun/1.2.0")).toBe("bun");
			expect(detectPackageManager("npm/11.0.0")).toBe("npm");
			expect(detectPackageManager(undefined)).toBe("npm");
		});
	});

	describe("main", () => {
		it("adds a tool with add-tool", async () => {
			const { code, text, written } = await runWith([], {
				command: main,
				argv: ["add-tool", "search_notes", "read"],
				files: {
					"/work/src/tools/index.ts": 'import { whoami } from "personal-mcp";\n\nexport const tools = [whoami];\n',
					"/tool-template/tool.ts.txt": "export const {{TOOL_IDENTIFIER}} = {{{TOOL_EFFECT}}};\n",
					"/tool-template/tool.test.ts.txt": "// {{TOOL_NAME}}\n",
				},
			});
			expect(code).toBe(0);
			expect(text).toContain('Added the tool "search_notes"');
			expect(written.keys().toArray()).toEqual([
				"/work/src/tools/search_notes.ts",
				"/work/src/tools/search_notes.test.ts",
				"/work/src/tools/index.ts",
			]);
		});

		it("asks for the effect until it gets a valid one", async () => {
			const { code, text, written } = await runWith(["", "delete", "destructive"], {
				command: main,
				argv: ["add-tool", "delete_note"],
				files: {
					"/work/src/tools/index.ts": "export const tools = [];\n",
					"/tool-template/tool.ts.txt": "{{TOOL_EFFECT}}",
					"/tool-template/tool.test.ts.txt": "",
				},
			});
			expect(code).toBe(0);
			expect(text.match(/Does the tool only read/g)).toHaveLength(3);
			expect(written.get("/work/src/tools/delete_note.ts")?.content).toBe("destructive");
		});

		it("adds nothing when the effect question is not answered", async () => {
			const { code, written } = await runWith([], {
				command: main,
				argv: ["add-tool", "x"],
				files: { "/work/src/tools/index.ts": "export const tools = [];\n" },
			});
			expect(code).toBe(1);
			expect(written.size).toBe(0);
		});

		it("checks the project in the current directory with check", async () => {
			const exec = vi.fn<RunOptions["exec"]>(() => Promise.resolve({ code: 0, stdout: "[]", stderr: "" }));
			const { code, text, written } = await runWith([], {
				command: main,
				argv: ["check"],
				exec,
				files: {
					"/work/cloudflare.config.ts": 'name: "my-mcp",\nTOOL_CALL_LIMITER: bindings.rateLimit({}),\nALLOWED_GITHUB_USERS: bindings.secret(),',
					"/work/.gitignore": ".env*\n.secrets.*\n",
					"/work/.cloudflare/output/v1/index.js": "export default {};",
				},
			});
			expect(text).toContain("FAIL     Production secrets: Not set on the Worker \"my-mcp\": ALLOWED_GITHUB_USERS.");
			expect(text).toContain("PASS     Production build:");
			expect(code).toBe(1);
			expect(exec.mock.calls.map(([command, args, cwd]) => `${cwd}: ${command} ${args.join(" ")}`)).toEqual([
				"/work: npx --no cf workers secrets list --worker my-mcp",
				"/work: npx --no cf build",
				"/work: npm run typecheck",
				"/work: npm test",
			]);
			expect(written.size).toBe(0);
		});

		it("creates a project otherwise", async () => {
			const { code, written } = await runWith(["", "", "octocat"], { command: main, argv: ["new-server"] });
			expect(code).toBe(0);
			expect(written.has("/work/new-server/.env.local")).toBe(true);
		});
	});
}
