import path from "node:path";
import { fileURLToPath } from "node:url";
import { err, ok, type Result } from "./result.js";
import { type ProjectFile } from "./scaffold.js";

/** Reading and writing files in an existing project. */
export interface ToolFileSystem {
	/** Returns the content of a file, or `undefined` when it does not exist. */
	readonly readFile: (file: string) => Promise<string | undefined>;
	/** Writes `files` below `directory`, creating directories as needed. */
	readonly writeFiles: (directory: string, files: readonly ProjectFile[]) => Promise<void>;
}

/** Where the tools of a project live, relative to the project directory. */
export const TOOLS_DIR = "src/tools";
/** How to run `add-tool`, printed when the command is incomplete. */
export const ADD_TOOL_USAGE =
	"Usage: create-personal-mcp add-tool <name> <read|write|destructive>   (for example: add-tool search_notes read)";
/** The file that lists the tools a project exposes. */
export const TOOLS_INDEX = `${TOOLS_DIR}/index.ts`;
const TOOL_NAME_CHARACTERS = /^[a-z][a-z0-9_-]*$/;
const REPEATED_OR_TRAILING_SEPARATOR = /[_-]{2}|[_-]$/;
const MAX_TOOL_NAME_LENGTH = 64;
const TOOLS_LIST = /export const tools = \[([^\]]*)\];/;

/** Returns why `name` cannot be used as a tool name, or `undefined` when it can. */
export function validateToolName(name: string): string | undefined {
	return TOOL_NAME_CHARACTERS.test(name) && !REPEATED_OR_TRAILING_SEPARATOR.test(name) && name.length <= MAX_TOOL_NAME_LENGTH
		? undefined
		: `Use lowercase letters and digits, separated by single "_" or "-", starting with a letter (up to ${MAX_TOOL_NAME_LENGTH} characters). For example: search_notes`;
}

/** The variable name for a tool, for example `searchNotes` for `search_notes`. */
export const toIdentifier = (name: string): string =>
	name.replaceAll(/[_-]([a-z0-9])/g, (_match, next: string) => next.toUpperCase());

/** What a tool does to the data it reaches, as `defineTool` expects it in `effect`. */
export type ToolEffect = "read" | "write" | "destructive";

/** The effects a tool can have, from the least to the most harmful. */
export const TOOL_EFFECTS: readonly ToolEffect[] = ["read", "write", "destructive"];

/** The question `add-tool` asks when no effect was given on the command line. */
export const EFFECT_QUESTION =
	"Does the tool only read (read), change data (write), or do something that cannot be undone, such as deleting or sending (destructive)?";

/** Returns why `text` is not a tool effect, or `undefined` when it is one. */
export function validateToolEffect(text: string): string | undefined {
	return (TOOL_EFFECTS as readonly string[]).includes(text) ? undefined : "Answer read, write or destructive.";
}

/** Where the files of a new tool are copied from. */
export const TOOL_TEMPLATE_DIR = fileURLToPath(new URL("../tool-template", import.meta.url));

/** The templates of a new tool and its test. */
export interface ToolTemplates {
	readonly tool: string;
	readonly test: string;
}

/** The `confirm` option of a new destructive tool: the question a person approves before each call. */
const CONFIRM_OPTION = `
	// Destructive tools run only after a person approves this question, in their MCP client or on the approval page.
	// Say exactly what will change, using the input, for example the ID and name of what is deleted.
	confirm: ({ text }) => \`Echo "\${text}"? This cannot be undone.\`,`;

/** The tests of a new destructive tool that check it runs only after a person approves. */
const CONFIRM_TESTS = `

	it("asks a person before it runs", async () => {
		expect(await confirmationMessage({{TOOL_IDENTIFIER}}, { text: "hello" })).toBe('Echo "hello"? This cannot be undone.');
		const declined = await callTool({{TOOL_IDENTIFIER}}, { text: "hello" }, { confirm: "decline" });
		expect(resultText(declined)).toContain("was not run");
	});

	it("runs from a client that cannot ask only after the person approves the approval link", async () => {
		const link = await callTool({{TOOL_IDENTIFIER}}, { text: "hello" }, { confirm: "link" });
		expect(resultText(link)).toContain("/approve?request=");
		const approved = await callTool({{TOOL_IDENTIFIER}}, { text: "hello" }, { confirm: "link-approve" });
		expect(resultText(approved)).toBe("hello (asked by octocat)");
	});`;

/** Fills a tool template with the tool's name, variable name and effect. Destructive tools get an approval question. */
export const fillToolTemplate = (template: string, name: string, effect: ToolEffect): string => {
	const isDestructive = effect === "destructive";
	return template
		.replaceAll("{{CONFIRM}}", () => (isDestructive ? CONFIRM_OPTION : ""))
		.replaceAll("{{CONFIRM_TESTS}}", () => (isDestructive ? CONFIRM_TESTS : ""))
		.replaceAll("{{CALL_OPTIONS}}", () => (isDestructive ? ', { confirm: "accept" }' : ""))
		.replaceAll("{{TESTING_IMPORTS}}", () => (isDestructive ? "confirmationMessage, listTool, resultText" : "listTool, resultText"))
		.replaceAll("{{TOOL_NAME}}", () => name)
		.replaceAll("{{TOOL_IDENTIFIER}}", () => toIdentifier(name))
		.replaceAll("{{TOOL_EFFECT}}", () => effect)
		.replaceAll("{{READ_ONLY}}", () => String(effect === "read"))
		.replaceAll("{{DESTRUCTIVE}}", () => String(isDestructive));
};

/** Adds the tool to the list in `src/tools/index.ts`. */
export function registerTool(indexSource: string, name: string): Result<string> {
	const identifier = toIdentifier(name);
	const list = TOOLS_LIST.exec(indexSource);
	if (!list) {
		return err(`${TOOLS_INDEX} has no "export const tools = [...];" list to add the tool to.`);
	}
	const entries = (list[1] ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	if (entries.includes(identifier)) {
		return err(`${identifier} is already in the tools list.`);
	}
	const updatedList = `export const tools = [${[...entries, identifier].join(", ")}];`;
	const lines = indexSource.replace(TOOLS_LIST, () => updatedList).split("\n");
	const lastImport = lines.findLastIndex((line) => line.startsWith("import "));
	const importLine = `import { ${identifier} } from "./${name}.js";`;
	return ok([...lines.slice(0, lastImport + 1), importLine, ...lines.slice(lastImport + 1)].join("\n"));
}

/** The files to write for a new tool, given the current tools list and which tool files already exist. */
export function planTool(
	name: string,
	effect: ToolEffect,
	project: { readonly indexSource: string | undefined; readonly existing: readonly string[] },
	templates: ToolTemplates,
): Result<readonly ProjectFile[]> {
	const invalid = validateToolName(name);
	if (invalid !== undefined) {
		return err(`Invalid tool name "${name}". ${invalid}`);
	}
	const files = [
		{ path: `${TOOLS_DIR}/${name}.ts`, content: fillToolTemplate(templates.tool, name, effect) },
		{ path: `${TOOLS_DIR}/${name}.test.ts`, content: fillToolTemplate(templates.test, name, effect) },
	];
	const taken = files.filter((file) => project.existing.includes(file.path));
	if (taken.length > 0) {
		return err(`${taken.map((file) => file.path).join(" and ")} already exist. Nothing was changed.`);
	}
	if (project.indexSource === undefined) {
		return err(`${TOOLS_INDEX} was not found. Run this in a project created with create-personal-mcp.`);
	}
	const index = registerTool(project.indexSource, name);
	return index.ok ? ok([...files, { path: TOOLS_INDEX, content: index.value }]) : index;
}

/**
 * Creates a tool and its test in the project at `cwd`. Returns the process exit code.
 * `effect` is required; `undefined` means the user did not answer, and nothing is written.
 */
export async function addTool(options: {
	readonly name: string | undefined;
	readonly effect: string | undefined;
	readonly cwd: string;
	readonly files: ToolFileSystem;
	readonly write: (text: string) => void;
	readonly templateDir: string;
}): Promise<number> {
	const { name, cwd, files, write } = options;
	if (!name) {
		write(`${ADD_TOOL_USAGE}\n`);
		return 1;
	}
	if (options.effect === undefined) {
		write("\nCancelled. Nothing was changed.\n");
		return 1;
	}
	const effect = options.effect;
	const invalidEffect = validateToolEffect(effect);
	if (invalidEffect !== undefined) {
		write(`Invalid effect "${effect}". ${invalidEffect}\n${ADD_TOOL_USAGE}\n`);
		return 1;
	}
	const candidates = [`${TOOLS_DIR}/${name}.ts`, `${TOOLS_DIR}/${name}.test.ts`];
	const found = await Promise.all(
		candidates.map(async (file) => ({ file, exists: (await files.readFile(path.join(cwd, file))) !== undefined })),
	);
	const [tool, test] = await Promise.all(
		["tool.ts.txt", "tool.test.ts.txt"].map((file) => files.readFile(path.join(options.templateDir, file))),
	);
	if (tool === undefined || test === undefined) {
		write(`The tool templates are missing from ${options.templateDir}.\n`);
		return 1;
	}
	const plan = planTool(
		name,
		effect as ToolEffect,
		{
			indexSource: await files.readFile(path.join(cwd, TOOLS_INDEX)),
			existing: found.filter((candidate) => candidate.exists).map((candidate) => candidate.file),
		},
		{ tool, test },
	);
	if (!plan.ok) {
		write(`${plan.error}\n`);
		return 1;
	}
	await files.writeFiles(cwd, plan.value);
	write(
		[
			`Added the tool "${name}":`,
			...plan.value.map((file) => `  ${file.path}`),
			"",
			"Next: change the description, input and run function, update the test, then run the tests.",
			`The tool is marked "${effect}". MCP clients ask before running tools that change or delete data, so keep it true to what the tool does.`,
			"",
		].join("\n"),
	);
	return 0;
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;

	const errorOf = <T>(result: Result<T>): string | undefined => (result.ok ? undefined : result.error);

	const INDEX = [
		'import { whoami } from "personal-mcp";',
		"",
		"/** The tools this server exposes. */",
		"export const tools = [whoami];",
		"",
	].join("\n");

	describe("validateToolName", () => {
		it("accepts snake_case and kebab-case names", () => {
			const names = ["search", "search_notes", "get-weather2", "a1_2-b", `a${"b".repeat(63)}`];
			expect(names.filter((name) => validateToolName(name) !== undefined)).toEqual([]);
		});

		it("refuses other names", () => {
			const names = ["", "Search", "2fa", "a__b", "a_-b", "a_", "_a", "a b", "a.b", "../x", `a${"b".repeat(64)}`];
			expect(names.filter((name) => validateToolName(name) === undefined)).toEqual([]);
		});
	});

	describe("toIdentifier", () => {
		it("turns tool names into camelCase", () => {
			expect(toIdentifier("search_notes")).toBe("searchNotes");
			expect(toIdentifier("get-weather-2")).toBe("getWeather2");
			expect(toIdentifier("whoami")).toBe("whoami");
		});
	});

	const { readFile } = await import("node:fs/promises");
	const templates: ToolTemplates = {
		tool: await readFile(path.join(TOOL_TEMPLATE_DIR, "tool.ts.txt"), "utf8"),
		test: await readFile(path.join(TOOL_TEMPLATE_DIR, "tool.test.ts.txt"), "utf8"),
	};

	describe("validateToolEffect", () => {
		it("accepts read, write and destructive only", () => {
			expect(TOOL_EFFECTS.map((effect) => validateToolEffect(effect))).toEqual([undefined, undefined, undefined]);
			const answers = ["", "Read", "delete", "readonly"];
			expect(answers.map((text) => validateToolEffect(text))).toEqual(answers.map(() => "Answer read, write or destructive."));
		});
	});

	describe("fillToolTemplate", () => {
		it("defines the tool with its effect and tests it through callTool", () => {
			const tool = fillToolTemplate(templates.tool, "search_notes", "destructive");
			expect(tool).toContain('export const searchNotes = defineTool({\n\tname: "search_notes",');
			expect(tool).toContain('effect: "destructive",');
			const test = fillToolTemplate(templates.test, "search_notes", "destructive");
			expect(test).toContain("readOnlyHint: false, destructiveHint: true");
			expect(fillToolTemplate(templates.test, "x", "read")).toContain("readOnlyHint: true, destructiveHint: false");
			expect(test).toContain('import { searchNotes } from "./search_notes.js";');
			expect(test).toContain("await callTool(searchNotes, {");
			expect(test).not.toContain("{{");
		});

		it("gives destructive tools an approval question and tests it", () => {
			const tool = fillToolTemplate(templates.tool, "search_notes", "destructive");
			expect(tool).toContain('confirm: ({ text }) => `Echo "${text}"? This cannot be undone.`,');
			const test = fillToolTemplate(templates.test, "search_notes", "destructive");
			expect(test).toContain('import { callTool, confirmationMessage, listTool, resultText } from "personal-mcp/testing";');
			expect(test).toContain('await callTool(searchNotes, { text: "hello" }, { confirm: "accept" });');
			expect(test).toContain("expect(listTool(searchNotes).confirm).toBe(true);");
			expect(test).toContain('expect(await confirmationMessage(searchNotes, { text: "hello" }))');
			expect(test).toContain('{ confirm: "link-approve" }');
			expect(test).not.toContain("{{");
		});

		it("asks nothing of read and write tools", () => {
			const tool = fillToolTemplate(templates.tool, "x", "write");
			expect(tool).not.toContain("confirm");
			const test = fillToolTemplate(templates.test, "x", "write");
			expect(test).toContain('import { callTool, listTool, resultText } from "personal-mcp/testing";');
			expect(test).toContain('await callTool(x, { text: "hello" });');
			expect(test).toContain("expect(listTool(x).confirm).toBe(false);");
			expect(test).not.toContain("confirmationMessage");
		});
	});

	describe("registerTool", () => {
		it("imports the tool and appends it to the list", () => {
			expect(registerTool(INDEX, "search_notes")).toEqual({
				ok: true,
				value: [
					'import { whoami } from "personal-mcp";',
					'import { searchNotes } from "./search_notes.js";',
					"",
					"/** The tools this server exposes. */",
					"export const tools = [whoami, searchNotes];",
					"",
				].join("\n"),
			});
		});

		it("handles an empty list and a file without imports", () => {
			expect(registerTool("export const tools = [];\n", "a")).toEqual({
				ok: true,
				value: 'import { a } from "./a.js";\nexport const tools = [a];\n',
			});
		});

		it("refuses a tool already in the list or a file without the list", () => {
			expect(registerTool(INDEX, "whoami")).toEqual(err("whoami is already in the tools list."));
			expect(registerTool("export default [];", "a")).toEqual(
				err('src/tools/index.ts has no "export const tools = [...];" list to add the tool to.'),
			);
		});
	});

	describe("planTool", () => {
		it("plans the tool, its test and the updated list", () => {
			const plan = planTool("search_notes", "read", { indexSource: INDEX, existing: [] }, templates);
			expect(plan.ok && plan.value.map((file) => file.path)).toEqual([
				"src/tools/search_notes.ts",
				"src/tools/search_notes.test.ts",
				"src/tools/index.ts",
			]);
		});

		it("refuses invalid names, existing files and projects without a tools list", () => {
			expect(errorOf(planTool("Bad Name", "read", { indexSource: INDEX, existing: [] }, templates))).toMatch(/Invalid tool name/);
			expect(planTool("x", "read", { indexSource: INDEX, existing: ["src/tools/x.test.ts"] }, templates)).toEqual(
				err("src/tools/x.test.ts already exist. Nothing was changed."),
			);
			expect(errorOf(planTool("x", "read", { indexSource: undefined, existing: [] }, templates))).toMatch(/not found/);
			expect(errorOf(planTool("whoami", "read", { indexSource: INDEX, existing: [] }, templates))).toMatch(/already/);
		});
	});

	/** A project in memory. `written()` and `output()` return what the command wrote so far. */
	const project = (initial: Readonly<Record<string, string>>) => {
		const existing = new Map(
			Object.entries({ ...initial, "/templates/tool.ts.txt": templates.tool, "/templates/tool.test.ts.txt": templates.test }),
		);
		const writeFiles = vi.fn((_directory: string, _files: readonly ProjectFile[]) => Promise.resolve());
		const write = vi.fn<(text: string) => void>();
		return {
			written: () =>
				new Map(
					writeFiles.mock.calls.flatMap(([directory, files]) =>
						files.map((file) => [`${directory}/${file.path}`, file.content] as const),
					),
				),
			output: () => write.mock.calls.map(([text]) => text).join(""),
			options: {
				cwd: "/project",
				templateDir: "/templates",
				files: { readFile: (file: string) => Promise.resolve(existing.get(file)), writeFiles },
				write,
			},
		};
	};

	describe("addTool", () => {
		it("writes the tool, its test and the updated list", async () => {
			const { written, output, options } = project({ "/project/src/tools/index.ts": INDEX });
			expect(await addTool({ ...options, name: "search_notes", effect: "write" })).toBe(0);
			expect(written().keys().toArray()).toEqual([
				"/project/src/tools/search_notes.ts",
				"/project/src/tools/search_notes.test.ts",
				"/project/src/tools/index.ts",
			]);
			expect(written().get("/project/src/tools/index.ts")).toContain("export const tools = [whoami, searchNotes];");
			expect(written().get("/project/src/tools/search_notes.ts")).toContain('effect: "write",');
			expect(output()).toContain('Added the tool "search_notes"');
		});

		it("never overwrites an existing tool", async () => {
			const { written, output, options } = project({
				"/project/src/tools/index.ts": INDEX,
				"/project/src/tools/notes.ts": "keep",
			});
			expect(await addTool({ ...options, name: "notes", effect: "read" })).toBe(1);
			expect(written().size).toBe(0);
			expect(output()).toContain("src/tools/notes.ts already exist");
		});

		it("reports missing templates", async () => {
			const { output, options } = project({ "/project/src/tools/index.ts": INDEX });
			expect(await addTool({ ...options, templateDir: "/elsewhere", name: "x", effect: "read" })).toBe(1);
			expect(output()).toContain("tool templates are missing");
		});

		it("prints the usage without a name", async () => {
			const { output, options } = project({});
			expect(await addTool({ ...options, name: undefined, effect: "read" })).toBe(1);
			expect(output()).toMatch(/^Usage: create-personal-mcp add-tool <name> <read\|write\|destructive>/);
		});

		it("refuses a missing or unknown effect without writing", async () => {
			const { written, output, options } = project({ "/project/src/tools/index.ts": INDEX });
			expect(await addTool({ ...options, name: "x", effect: undefined })).toBe(1);
			expect(await addTool({ ...options, name: "x", effect: "delete" })).toBe(1);
			expect(written().size).toBe(0);
			expect(output()).toContain("Cancelled. Nothing was changed.");
			expect(output()).toContain('Invalid effect "delete"');
		});
	});
}
