import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/main.js";
import { parseAllowlist, toWorkerName, validateWorkerName } from "../src/validate.js";

describe("validation", () => {
	it("checks Worker names", () => {
		expect(validateWorkerName("my-mcp-1")).toBeNull();
		expect(validateWorkerName("My_MCP")).not.toBeNull();
		expect(validateWorkerName("-mcp")).not.toBeNull();
		expect(toWorkerName("My Cool_MCP!")).toBe("my-cool-mcp");
	});

	it("parses allowlists", () => {
		expect(parseAllowlist("octocat, Monalisa octocat")).toEqual({ logins: ["octocat", "Monalisa"], error: null });
		expect(parseAllowlist(" ").error).toMatch(/at least one/);
		expect(parseAllowlist("good, bad--name").error).toMatch(/bad--name/);
	});
});

describe("run", () => {
	let cwd: string;
	beforeEach(async () => {
		cwd = await mkdtemp(path.join(tmpdir(), "create-personal-mcp-"));
	});
	afterEach(async () => {
		await rm(cwd, { recursive: true, force: true });
	});

	async function runWith(answers: string[], argv: string[] = []) {
		const output = new PassThrough();
		let text = "";
		output.on("data", (chunk) => {
			text += chunk;
		});
		const code = await run({
			argv,
			input: Readable.from(answers.map((a) => `${a}\n`)),
			output,
			cwd,
			userAgent: "pnpm/12.0.0 node/v24",
		});
		return { code, text };
	}

	it("generates a project from the answers", async () => {
		const { code, text } = await runWith(["", "", "", "bad--name", "octocat, monalisa"], ["my-server"]);
		expect(code).toBe(0);
		expect(text).toMatch(/Enter at least one GitHub username/);
		expect(text).toMatch(/Not a valid GitHub username: bad--name/);
		expect(text).toMatch(/pnpm exec wrangler secret put GITHUB_CLIENT_SECRET/);
		expect(text).toMatch(/nothing has been deployed/);
		expect(text).toMatch(/https:\/\/my-server\.<your-subdomain>\.workers\.dev\/mcp/);
		expect(text).toMatch(/Before you use it in production/);
		expect(text).toMatch(/pnpm install/);

		const dir = path.join(cwd, "my-server");
		const index = await readFile(path.join(dir, "src/index.ts"), "utf8");
		expect(index).not.toContain("{{");
		expect(text).toMatch(/pnpm exec wrangler secret put ALLOWED_GITHUB_USERS/);
		const vars = await readFile(path.join(dir, ".dev.vars"), "utf8");
		expect(vars).toMatch(/^ALLOWED_GITHUB_USERS=octocat,monalisa$/m);
		const wrangler = await readFile(path.join(dir, "wrangler.jsonc"), "utf8");
		expect(wrangler).toContain('"name": "my-server"');
		expect(wrangler).toContain('"binding": "OAUTH_KV"');
		const readme = await readFile(path.join(dir, "README.md"), "utf8");
		expect(readme).not.toContain("{{");
		const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
		expect(pkg.name).toBe("my-server");
		expect(pkg.dependencies["personal-mcp"]).toMatch(/^\^\d+\.\d+\.\d+$/);
		expect(existsSync(path.join(dir, ".gitignore"))).toBe(true);
		expect(existsSync(path.join(dir, "_gitignore"))).toBe(false);
		const gitignore = await readFile(path.join(dir, ".gitignore"), "utf8");
		expect(gitignore.split("\n")).toContain(".dev.vars");
	});

	it("uses defaults for empty answers and re-asks invalid Worker names", async () => {
		const { code, text } = await runWith(["", "Bad_Name", "", "octocat"]);
		expect(code).toBe(0);
		expect(text).toContain("Project directory (my-personal-mcp):");
		expect(text).toContain("Worker name (my-personal-mcp):");
		expect(text).toMatch(/Use lowercase letters, digits and hyphens/);
		const wrangler = await readFile(path.join(cwd, "my-personal-mcp", "wrangler.jsonc"), "utf8");
		expect(wrangler).toContain('"name": "my-personal-mcp"');
	});

	it("derives the Worker name from the directory", async () => {
		const { code, text } = await runWith(["Notes Server", "", "octocat"]);
		expect(code).toBe(0);
		expect(text).toContain("Worker name (notes-server):");
		const index = await readFile(path.join(cwd, "Notes Server", "src/index.ts"), "utf8");
		expect(index).toContain('name: "notes-server"');
	});

	it("de-duplicates usernames and accepts spaces as separators", async () => {
		const { code } = await runWith(["dedupe", "", "octocat octocat  monalisa"]);
		expect(code).toBe(0);
		const vars = await readFile(path.join(cwd, "dedupe", ".dev.vars"), "utf8");
		expect(vars).toMatch(/^ALLOWED_GITHUB_USERS=octocat,monalisa$/m);
	});

	it("prints npm commands when started with npm", async () => {
		const output = new PassThrough();
		let text = "";
		output.on("data", (chunk) => {
			text += chunk;
		});
		const code = await run({
			argv: ["npm-project"],
			input: Readable.from(["\n", "\n", "octocat\n"]),
			output,
			cwd,
			userAgent: "npm/11.0.0 node/v24",
		});
		expect(code).toBe(0);
		expect(text).toContain("npm run dev");
		expect(text).toContain("npx wrangler secret put GITHUB_CLIENT_ID");
	});

	it("refuses a non-empty directory", async () => {
		await mkdir(path.join(cwd, "taken"));
		await writeFile(path.join(cwd, "taken", "file.txt"), "x");
		const { code, text } = await runWith(["taken"]);
		expect(code).toBe(1);
		expect(text).toMatch(/not empty/);
	});

	it("creates nothing when input ends before an allowlist is given", async () => {
		const { code, text } = await runWith(["half-done", ""]);
		expect(code).toBe(1);
		expect(text).toMatch(/Nothing was created/);
		expect(existsSync(path.join(cwd, "half-done"))).toBe(false);
	});
});
