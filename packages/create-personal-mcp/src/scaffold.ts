import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { err, ok, type Result } from "./result.js";

/** Where the files of a new project are copied from. */
export const TEMPLATE_DIR = fileURLToPath(new URL("../template", import.meta.url));

/** One file of a project: its path relative to the project directory and its content. */
export interface ProjectFile {
	readonly path: string;
	readonly content: string;
	/** File permissions, for files that hold secrets. */
	readonly mode?: number;
}

/** The values filled into the template: the Worker name, the allowlist and the dependency versions. */
export interface ProjectOptions {
	readonly workerName: string;
	readonly allowlist: readonly string[];
	readonly personalMcpVersion: string;
	/** Version ranges for the template's other dependencies, by package name. */
	readonly dependencyVersions: Readonly<Record<string, string>>;
}

/** Reading and writing the files of a project. */
export interface ProjectFileSystem {
	/** Returns true when `directory` does not exist or is empty. */
	readonly isUsableTarget: (directory: string) => Promise<boolean>;
	/** Returns every file below `directory`. */
	readonly readFiles: (directory: string) => Promise<readonly ProjectFile[]>;
	/** Writes `files` below `directory`, creating directories as needed. */
	readonly writeFiles: (directory: string, files: readonly ProjectFile[]) => Promise<void>;
	/** Returns the content of a file, or `undefined` when it does not exist. */
	readonly readFile: (file: string) => Promise<string | undefined>;
	/**
	 * Returns the paths of the files below `directory`, relative to it and separated by "/".
	 * Does not enter directories for which `isSkipped` returns true. Returns nothing when `directory` does not exist.
	 */
	readonly listFiles: (directory: string, isSkipped: (relativePath: string) => boolean) => Promise<readonly string[]>;
}

const VERSION_PLACEHOLDER = /\{\{VERSION:([^}]+)\}\}/g;
const FILLED_FILES = new Set(["package.json", "cloudflare.config.ts", "README.md", "AGENTS.md", "src/index.ts", "src/dev.ts"]);
const LOCAL_ENV_EXAMPLE = ".env.example";
const LOCAL_ENV = ".env.local";
const SECRET_FILE_MODE = 0o600;

/** Replaces `{{VERSION:<package>}}` with the range from `versions`. Fails when one is missing. */
export function fillVersions(content: string, versions: Readonly<Record<string, string>>): Result<string> {
	const known = new Map(Object.entries(versions));
	const missing = content
		.matchAll(VERSION_PLACEHOLDER)
		.map((match) => match[1] ?? "")
		.filter((name) => !known.get(name))
		.toArray();
	return missing.length > 0
		? err(`No version is defined for the template dependency "${missing[0] ?? ""}".`)
		: ok(content.replaceAll(VERSION_PLACEHOLDER, (_match, name: string) => known.get(name) ?? ""));
}

/** Fills `ALLOWED_GITHUB_USERS` in the content of `.env.example`. */
export function localEnv(example: string, allowlist: readonly string[]): string {
	return example
		.split("\n")
		.filter((line) => !line.startsWith("# Copy to .env.local"))
		.map((line) => (line.startsWith("ALLOWED_GITHUB_USERS=") ? `ALLOWED_GITHUB_USERS=${allowlist.join(",")}` : line))
		.join("\n");
}

const fillPlaceholders = (content: string, options: ProjectOptions): Result<string> =>
	fillVersions(
		content
			.replaceAll("{{WORKER_NAME}}", () => options.workerName)
			.replaceAll("{{PERSONAL_MCP_VERSION}}", () => options.personalMcpVersion),
		options.dependencyVersions,
	);

const renderFile = (file: ProjectFile, options: ProjectOptions): Result<ProjectFile> => {
	const renamed = file.path === "_gitignore" ? { ...file, path: ".gitignore" } : file;
	if (!FILLED_FILES.has(renamed.path)) {
		return ok(renamed);
	}
	const content = fillPlaceholders(renamed.content, options);
	return content.ok ? ok({ ...renamed, content: content.value }) : content;
};

/** Turns the template files into the files of a new project, including its local `.env.local`. */
export function renderProject(template: readonly ProjectFile[], options: ProjectOptions): Result<readonly ProjectFile[]> {
	const rendered = template.map((file) => renderFile(file, options));
	const failed = rendered.find((file) => !file.ok);
	if (failed) {
		return failed;
	}
	const files = rendered.flatMap((file) => (file.ok ? [file.value] : []));
	const example = files.find((file) => file.path === LOCAL_ENV_EXAMPLE);
	const localValues = example
		? [{ path: LOCAL_ENV, content: localEnv(example.content, options.allowlist), mode: SECRET_FILE_MODE }]
		: [];
	return ok([...files, ...localValues].toSorted(byPath));
}

const byPath = (a: ProjectFile, b: ProjectFile): number => (a.path < b.path ? -1 : 1);

/** Writes `files` below `directory` one after another, creating directories as needed. */
const writeInOrder = async (directory: string, files: readonly ProjectFile[]): Promise<void> => {
	const [file, ...rest] = files;
	if (!file) {
		return;
	}
	const target = path.join(directory, file.path);
	await mkdir(path.dirname(target), { recursive: true });
	await writeFile(target, file.content, file.mode === undefined ? undefined : { mode: file.mode });
	await writeInOrder(directory, rest);
};

/** Lists the files below `root`/`relative`, without entering the directories `isSkipped` returns true for. */
const listBelow = async (root: string, relative: string, isSkipped: (relativePath: string) => boolean): Promise<readonly string[]> => {
	const entries = await readdir(path.join(root, relative), { withFileTypes: true });
	const nested = await Promise.all(
		entries.map(async (entry) => {
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) return isSkipped(child) ? [] : listBelow(root, child, isSkipped);
			return entry.isFile() ? [child] : [];
		}),
	);
	return nested.flat();
};

/** The project files on the local disk. */
export const nodeFileSystem: ProjectFileSystem = {
	/** Returns the content of a file, or `undefined` when it does not exist. */
	readFile: async (file) => (existsSync(file) ? readFile(file, "utf8") : undefined),
	/** Returns true when `directory` does not exist or is empty. */
	isUsableTarget: async (directory) => {
		const entries = existsSync(directory) ? await readdir(directory) : [];
		return entries.length === 0;
	},
	/** Returns every file below `directory`, with paths separated by "/". */
	readFiles: async (directory) => {
		const entries = await readdir(directory, { recursive: true, withFileTypes: true });
		return Promise.all(
			entries
				.filter((entry) => entry.isFile())
				.map(async (entry) => {
					const absolute = path.join(entry.parentPath, entry.name);
					return { path: path.relative(directory, absolute).split(path.sep).join("/"), content: await readFile(absolute, "utf8") };
				}),
		);
	},
	writeFiles: writeInOrder,
	/** Returns the files below `directory`, skipping the directories `isSkipped` returns true for. */
	listFiles: async (directory, isSkipped) => (existsSync(directory) ? listBelow(directory, "", isSkipped) : []),
};

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { mkdtemp, rm, stat } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const ownPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
		readonly version: string;
		readonly devDependencies: Readonly<Record<string, string>>;
	};

	const options: ProjectOptions = {
		workerName: "my-server",
		allowlist: ["octocat", "monalisa"],
		personalMcpVersion: ownPackage.version,
		dependencyVersions: ownPackage.devDependencies,
	};

	const render = async (overrides: Partial<ProjectOptions> = {}) => {
		const project = renderProject(await nodeFileSystem.readFiles(TEMPLATE_DIR), { ...options, ...overrides });
		if (!project.ok) throw new Error(project.error);
		return project.value;
	};

	const contentOf = (files: readonly ProjectFile[], name: string): string => {
		const file = files.find((candidate) => candidate.path === name);
		expect(file, `${name} was not generated`).toBeDefined();
		return file?.content ?? "";
	};

	const withTemporaryDirectory = async <T>(use: (directory: string) => Promise<T>): Promise<T> => {
		const directory = await mkdtemp(path.join(tmpdir(), "scaffold-test-"));
		try {
			return await use(directory);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	};

	describe("fillVersions", () => {
		it("replaces version placeholders", () => {
			expect(fillVersions('"a": "{{VERSION:a}}", "@b/c": "{{VERSION:@b/c}}"', { a: "^1.0.0", "@b/c": "~2.0.0" })).toEqual({
				ok: true,
				value: '"a": "^1.0.0", "@b/c": "~2.0.0"',
			});
		});

		it("fails when a version is missing", () => {
			expect(fillVersions("{{VERSION:missing}}", {})).toEqual(err('No version is defined for the template dependency "missing".'));
		});
	});

	describe("localEnv", () => {
		it("fills ALLOWED_GITHUB_USERS and keeps the other lines", () => {
			const example = "# Copy to .env.local for local development.\n# note\nALLOWED_GITHUB_USERS=\nGITHUB_CLIENT_ID=\n";
			expect(localEnv(example, ["octocat", "monalisa"])).toBe("# note\nALLOWED_GITHUB_USERS=octocat,monalisa\nGITHUB_CLIENT_ID=\n");
		});
	});

	describe("renderProject", () => {
		it("writes the expected files", async () => {
			const files = await render();
			expect(files.map((file) => file.path)).toEqual([
				".env.example",
				".env.local",
				".github/dependabot.yml",
				".github/workflows/ci.yml",
				".gitignore",
				"AGENTS.md",
				"README.md",
				"cloudflare.config.ts",
				"package.json",
				"src/dev.ts",
				"src/index.ts",
				"src/limits.ts",
				"src/tools/index.ts",
				"src/tools/whoami.test.ts",
				"test/dev.test.ts",
				"test/index.test.ts",
				"tsconfig.json",
				"vite.config.ts",
				"vitest.config.ts",
			]);
		});

		it("leaves no placeholders behind", async () => {
			const files = await render();
			const unfilled = files.filter((file) => /\{\{[A-Z_]+(?::|\}\})/.test(file.content)).map((file) => file.path);
			expect(unfilled).toEqual([]);
		});

		it("puts the name into the code and config and keeps the allowlist out of them", async () => {
			const files = await render({ workerName: "notes-mcp", allowlist: ["octocat"] });
			const index = contentOf(files, "src/index.ts");
			expect(index).toContain('name: "notes-mcp"');
			expect(index).not.toContain("allowlist:");
			expect(index).not.toContain('"octocat"');
			expect(index).not.toContain("personal-mcp/dev");
			expect(contentOf(files, "src/dev.ts")).toContain('name: "notes-mcp"');
			const config = contentOf(files, "cloudflare.config.ts");
			expect(config).toContain('name: "notes-mcp"');
			expect(config).toContain("OAUTH_KV: bindings.kv()");
			expect(config).toContain("ALLOWED_GITHUB_USERS: bindings.secret()");
			expect(config).toContain("CALL_LOG: bindings.d1()");
			expect(config).toContain("TOOL_CALL_LIMITER: bindings.rateLimit(");
			expect(config).toContain("nodejs_compat");
			expect(config).toContain("global_fetch_strictly_public");
			expect(config).toContain('entrypoint: mode === "local-dev" ? "./src/dev.ts" : "./src/index.ts"');
			expect(config).not.toMatch(/bindings\.text\(/);
		});

		it("pins dependencies to the versions this package was released with", async () => {
			const package_ = JSON.parse(contentOf(await render(), "package.json")) as {
				readonly name: string;
				readonly scripts: Readonly<Record<string, string>>;
				readonly dependencies: Readonly<Record<string, string>>;
				readonly devDependencies: Readonly<Record<string, string>>;
			};
			expect(package_.name).toBe("my-server");
			expect(package_.dependencies["personal-mcp"]).toBe(`^${ownPackage.version}`);
			expect(package_.devDependencies["create-personal-mcp"]).toBe(`^${ownPackage.version}`);
			const templateDependencies = Object.entries({ ...package_.dependencies, ...package_.devDependencies }).filter(
				([name]) => name !== "personal-mcp" && name !== "create-personal-mcp",
			);
			const released = new Map(Object.entries(ownPackage.devDependencies));
			expect(templateDependencies.filter(([name, version]) => released.get(name) !== version)).toEqual([]);
			expect(package_.scripts).toMatchObject({
				dev: "cf dev",
				"dev:local": "cf dev --mode local-dev",
				deploy: "cf deploy",
				preview: "cf build && vite preview",
				check: "create-personal-mcp check",
				test: "vitest run",
				"add-tool": "create-personal-mcp add-tool",
			});
		});

		it("adds CI that never deploys and weekly update pull requests", async () => {
			const files = await render();
			const workflow = contentOf(files, ".github/workflows/ci.yml");
			expect(workflow).toContain("permissions:\n  contents: read");
			expect(workflow).toContain("persist-credentials: false");
			expect(workflow).toContain("run: npm ci");
			expect(workflow).toContain("run: npm run check");
			expect(workflow.split("\n").filter((line) => /run:.*\bdeploy\b/.test(line))).toEqual([]);
			expect(workflow).not.toContain("secrets.");
			const actions = workflow.matchAll(/uses: (\S+)/g).map((match) => match[1] ?? "").toArray();
			expect(actions.length).toBeGreaterThan(0);
			expect(actions.filter((action) => !/@[0-9a-f]{40}$/.test(action))).toEqual([]);
			const dependabot = contentOf(files, ".github/dependabot.yml");
			expect(dependabot).toContain("package-ecosystem: npm");
			expect(dependabot).toContain("package-ecosystem: github-actions");
			expect(dependabot).toContain("- personal-mcp\n");
			expect(dependabot).not.toMatch(/automerge/i);
		});

		it("writes the allowlist to .env.local, which git ignores", async () => {
			const files = await render();
			const local = files.find((file) => file.path === ".env.local");
			expect(local?.mode).toBe(0o600);
			expect(local?.content).toMatch(/^ALLOWED_GITHUB_USERS=octocat,monalisa$/m);
			expect(local?.content).toMatch(/^GITHUB_CLIENT_ID=$/m);
			expect(local?.content).toMatch(/^GITHUB_CLIENT_SECRET=$/m);
			expect(local?.content).toMatch(/^COOKIE_ENCRYPTION_KEY=$/m);
			expect(local?.content).not.toContain("Copy to .env.local");
			const gitignore = contentOf(files, ".gitignore").split("\n");
			expect(gitignore).toContain(".env*");
			expect(gitignore).toContain(".dev.vars*");
			expect(gitignore).toContain("node_modules/");
		});

		it("fails when a template dependency has no version", async () => {
			const template = await nodeFileSystem.readFiles(TEMPLATE_DIR);
			expect(renderProject(template, { ...options, dependencyVersions: {} }).ok).toBe(false);
		});

		it("works without a .env example", () => {
			expect(renderProject([{ path: "README.md", content: "# {{WORKER_NAME}}" }], options)).toEqual({
				ok: true,
				value: [{ path: "README.md", content: "# my-server" }],
			});
		});
	});

	describe("nodeFileSystem", () => {
		it("accepts a missing or empty directory and refuses a non-empty one", async () => {
			await withTemporaryDirectory(async (root) => {
				expect(await nodeFileSystem.isUsableTarget(path.join(root, "missing"))).toBe(true);
				expect(await nodeFileSystem.isUsableTarget(root)).toBe(true);
				await nodeFileSystem.writeFiles(root, [{ path: "file", content: "x" }]);
				expect(await nodeFileSystem.isUsableTarget(root)).toBe(false);
			});
		});

		it("writes nested files with their modes and reads them back", async () => {
			await withTemporaryDirectory(async (root) => {
				const files = [
					{ path: "a/b/c.txt", content: "c" },
					{ path: "secret", content: "s", mode: 0o600 },
				];
				await nodeFileSystem.writeFiles(root, files);
				expect(await nodeFileSystem.readFile(path.join(root, "secret"))).toBe("s");
				expect(await nodeFileSystem.readFile(path.join(root, "missing"))).toBeUndefined();
				const readBack = await nodeFileSystem.readFiles(root);
				expect(readBack.toSorted(byPath)).toEqual([
					{ path: "a/b/c.txt", content: "c" },
					{ path: "secret", content: "s" },
				]);
				const secret = await stat(path.join(root, "secret"));
				expect(secret.mode & 0o777).toBe(0o600);
			});
		});

		it("lists files without entering skipped directories", async () => {
			await withTemporaryDirectory(async (root) => {
				await nodeFileSystem.writeFiles(root, [
					{ path: "src/a.ts", content: "" },
					{ path: "src/node_modules/x.js", content: "" },
					{ path: ".gitignore", content: "" },
				]);
				const files = await nodeFileSystem.listFiles(root, (directory) => directory.endsWith("node_modules"));
				expect(files.toSorted((a, b) => a.localeCompare(b))).toEqual([".gitignore", "src/a.ts"]);
				expect(await nodeFileSystem.listFiles(path.join(root, "missing"), () => false)).toEqual([]);
			});
		});
	});
}
