import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { devVars, fillVersions, isUsableTarget, scaffold, TEMPLATE_DIR } from "../src/scaffold.js";

const ownPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
	version: string;
	devDependencies: Record<string, string>;
};

let root: string;
beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), "scaffold-test-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function generate(name = "my-server", allowlist = ["octocat", "monalisa"]) {
	const targetDir = path.join(root, name);
	await scaffold({
		targetDir,
		workerName: name,
		allowlist,
		personalMcpVersion: ownPackage.version,
		dependencyVersions: ownPackage.devDependencies,
	});
	return targetDir;
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const files = await Promise.all(
		entries.map((entry) =>
			entry.isDirectory()
				? listFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`)
				: [`${prefix}${entry.name}`],
		),
	);
	return files.flat().sort();
}

describe("fillVersions", () => {
	it("replaces version placeholders", () => {
		expect(fillVersions('"a": "{{VERSION:a}}", "@b/c": "{{VERSION:@b/c}}"', { a: "^1.0.0", "@b/c": "~2.0.0" })).toBe(
			'"a": "^1.0.0", "@b/c": "~2.0.0"',
		);
	});

	it("throws when a version is missing", () => {
		expect(() => fillVersions("{{VERSION:missing}}", {})).toThrow(/missing/);
	});
});

describe("devVars", () => {
	it("fills ALLOWED_GITHUB_USERS and keeps the other lines", () => {
		const example = "# Copy to .dev.vars for local development.\n# note\nALLOWED_GITHUB_USERS=\nGITHUB_CLIENT_ID=\n";
		expect(devVars(example, ["octocat", "monalisa"])).toBe("# note\nALLOWED_GITHUB_USERS=octocat,monalisa\nGITHUB_CLIENT_ID=\n");
	});
});

describe("isUsableTarget", () => {
	it("accepts a missing or empty directory and refuses a non-empty one", async () => {
		expect(await isUsableTarget(path.join(root, "missing"))).toBe(true);
		await mkdir(path.join(root, "empty"));
		expect(await isUsableTarget(path.join(root, "empty"))).toBe(true);
		await writeFile(path.join(root, "empty", "file"), "x");
		expect(await isUsableTarget(path.join(root, "empty"))).toBe(false);
	});
});

describe("scaffold", () => {
	it("writes the expected files", async () => {
		const dir = await generate();
		expect(await listFiles(dir)).toEqual([
			".dev.vars",
			".dev.vars.example",
			".gitignore",
			"README.md",
			"package.json",
			"src/index.ts",
			"test/index.test.ts",
			"tsconfig.json",
			"vitest.config.ts",
			"wrangler.jsonc",
		]);
	});

	it("leaves no placeholders behind", async () => {
		const dir = await generate();
		for (const file of await listFiles(dir)) {
			expect(await readFile(path.join(dir, file), "utf8"), file).not.toMatch(/\{\{[A-Z_]+(:[^}]+)?\}\}/);
		}
	});

	it("puts the name into the code and config and keeps the allowlist out of them", async () => {
		const dir = await generate("notes-mcp", ["octocat"]);
		const index = await readFile(path.join(dir, "src/index.ts"), "utf8");
		expect(index).toContain('name: "notes-mcp"');
		expect(index).not.toContain("allowlist:");
		expect(index).not.toContain('"octocat"');
		expect(index).toContain("tools: [whoami]");
		const wrangler = await readFile(path.join(dir, "wrangler.jsonc"), "utf8");
		expect(wrangler).toContain('"name": "notes-mcp"');
		expect(wrangler).toContain('"binding": "OAUTH_KV"');
		expect(wrangler).toContain("nodejs_compat");
		expect(wrangler).toContain("global_fetch_strictly_public");
		expect(wrangler).not.toMatch(/"id":/);
		expect(wrangler).not.toContain("octocat");
		expect(wrangler).not.toMatch(/"vars"/);
		expect(wrangler).toMatch(/"required": \[[^\]]*"ALLOWED_GITHUB_USERS"/);
	});

	it("pins dependencies to the versions this package was released with", async () => {
		const dir = await generate();
		const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
		expect(pkg.name).toBe("my-server");
		expect(pkg.dependencies["personal-mcp"]).toBe(`^${ownPackage.version}`);
		const templateDeps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
		for (const [name, version] of Object.entries(templateDeps)) {
			if (name === "personal-mcp") continue;
			expect(version, name).toBe(ownPackage.devDependencies[name]);
		}
		expect(pkg.scripts).toMatchObject({ dev: "wrangler dev", deploy: "wrangler deploy", test: "vitest run" });
	});

	it("writes the allowlist to .dev.vars, which git ignores", async () => {
		const dir = await generate();
		const vars = await readFile(path.join(dir, ".dev.vars"), "utf8");
		expect(vars).toMatch(/^ALLOWED_GITHUB_USERS=octocat,monalisa$/m);
		expect(vars).toMatch(/^GITHUB_CLIENT_ID=$/m);
		expect(vars).toMatch(/^GITHUB_CLIENT_SECRET=$/m);
		expect(vars).toMatch(/^COOKIE_ENCRYPTION_KEY=$/m);
		expect(vars).not.toContain("Copy to .dev.vars");
		expect(existsSync(path.join(dir, "_gitignore"))).toBe(false);
		const gitignore = await readFile(path.join(dir, ".gitignore"), "utf8");
		expect(gitignore).toContain(".dev.vars");
		expect(gitignore).toContain("node_modules/");
	});

	it("refuses a non-empty target directory", async () => {
		const dir = path.join(root, "taken");
		await mkdir(dir);
		await writeFile(path.join(dir, "keep.txt"), "x");
		await expect(generate("taken")).rejects.toThrow(/not empty/);
		expect(await readdir(dir)).toEqual(["keep.txt"]);
	});

	it("has a version for every template dependency", async () => {
		const template = await readFile(path.join(TEMPLATE_DIR, "package.json"), "utf8");
		expect(() => fillVersions(template, ownPackage.devDependencies)).not.toThrow();
	});
});
