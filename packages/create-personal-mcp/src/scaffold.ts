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
		"{{ALLOWLIST}}": JSON.stringify(options.allowlist),
		"{{PERSONAL_MCP_VERSION}}": options.personalMcpVersion,
	};
	for (const file of ["package.json", "wrangler.jsonc", "README.md", "src/index.ts"]) {
		const filePath = path.join(targetDir, file);
		let content = await readFile(filePath, "utf8");
		for (const [placeholder, value] of Object.entries(replacements)) {
			content = content.replaceAll(placeholder, value);
		}
		await writeFile(filePath, content);
	}
}
