import { existsSync } from "node:fs";
import { cp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_DIR = fileURLToPath(new URL("../template", import.meta.url));

export interface ScaffoldOptions {
	targetDir: string;
	workerName: string;
	allowlist: readonly string[];
	personalMcpVersion: string;
	/** Version ranges for the template's other dependencies, by package name. */
	dependencyVersions: Readonly<Record<string, string>>;
}

const VERSION_PLACEHOLDER = /\{\{VERSION:([^}]+)\}\}/g;

/** Replaces `{{VERSION:<package>}}` with the range from `versions`. Throws when one is missing. */
export function fillVersions(content: string, versions: Readonly<Record<string, string>>): string {
	return content.replace(VERSION_PLACEHOLDER, (_match, name: string) => {
		const version = versions[name];
		if (!version) {
			throw new Error(`No version is defined for the template dependency "${name}".`);
		}
		return version;
	});
}

export async function isUsableTarget(dir: string): Promise<boolean> {
	if (!existsSync(dir)) return true;
	return (await readdir(dir)).length === 0;
}

/** Copies the template into `targetDir` and fills in the answers. */
export async function scaffold(options: ScaffoldOptions): Promise<void> {
	const { targetDir } = options;
	if (!(await isUsableTarget(targetDir))) {
		throw new Error(`${targetDir} already exists and is not empty.`);
	}
	await cp(TEMPLATE_DIR, targetDir, { recursive: true });
	await rename(path.join(targetDir, "_gitignore"), path.join(targetDir, ".gitignore"));

	const replacements: Record<string, string> = {
		"{{WORKER_NAME}}": options.workerName,
		"{{PERSONAL_MCP_VERSION}}": options.personalMcpVersion,
	};
	for (const file of ["package.json", "wrangler.jsonc", "README.md", "src/index.ts"]) {
		const filePath = path.join(targetDir, file);
		let content = await readFile(filePath, "utf8");
		for (const [placeholder, value] of Object.entries(replacements)) {
			content = content.replaceAll(placeholder, value);
		}
		await writeFile(filePath, fillVersions(content, options.dependencyVersions));
	}

	// Local settings, ignored by git. Production uses `wrangler secret put` instead.
	const example = await readFile(path.join(targetDir, ".dev.vars.example"), "utf8");
	await writeFile(path.join(targetDir, ".dev.vars"), devVars(example, options.allowlist), { mode: 0o600 });
}

/** Fills `ALLOWED_GITHUB_USERS` in the content of `.dev.vars.example`. */
export function devVars(example: string, allowlist: readonly string[]): string {
	return example
		.split("\n")
		.filter((line) => !line.startsWith("# Copy to .dev.vars"))
		.map((line) => (line.startsWith("ALLOWED_GITHUB_USERS=") ? `ALLOWED_GITHUB_USERS=${allowlist.join(",")}` : line))
		.join("\n");
}
