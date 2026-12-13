// Lint rules of this repository. Every rule is an error; `pnpm lint` also fails on warnings.
import { recommended as commentsRecommended } from "@eslint-community/eslint-plugin-eslint-comments/configs";
import js from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import functional from "eslint-plugin-functional";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import { flatConfigs as importX } from "eslint-plugin-import-x";
import { configs as jsdocConfigs } from "eslint-plugin-jsdoc";
import security from "eslint-plugin-security";
import unicorn from "eslint-plugin-unicorn";
import globals from "globals";
import { configs as tseslintConfigs } from "typescript-eslint";
import markdown from "@eslint/markdown";
import yml from "eslint-plugin-yml";
import { defineConfig } from "eslint/config";
import { english } from "./english-only.js";

/** Code that talks to the outside world: network, crypto, clock, environment, console, files. */
const BOUNDARIES = [
	"packages/personal-mcp/src/effects.ts",
	"packages/personal-mcp/src/worker.ts",
	"packages/create-personal-mcp/src/cli.ts",
	"packages/create-personal-mcp/src/scaffold.ts",
	"scripts/**",
];

/** Library and CLI sources, which hold their unit tests at the end of each file. */
const SOURCES = ["packages/*/src/**/*.ts"];
const TESTS = ["packages/*/src/**/*.ts", "packages/*/test-api/**/*.ts", "packages/*/test/**/*.ts", "packages/create-personal-mcp/template/**/*.ts"];
const TEMPLATE = ["packages/create-personal-mcp/template/**/*.ts"];

const DEV_IMPORT_BAN = {
	paths: [{ name: "personal-mcp/dev", message: "Only the local entry point (src/dev.ts) may import personal-mcp/dev." }],
	patterns: [
		{ group: ["./dev", "./dev.js", "../src/dev.js"], message: "The local-development server must never reach the deployed code." },
	],
};

/** JavaScript and TypeScript files. The code rules below apply only to these. */
const CODE = ["**/*.{js,mjs,cjs,ts,mts,cts}"];

/**
 * Limits every config in `configs` to code files, so Markdown and YAML files only get their own rules.
 * @param {readonly import("eslint").Linter.Config[]} configs
 */
const forCode = (configs) => configs.map((config) => ({ ...config, files: config.files ?? CODE }));

export default defineConfig(
	{ ignores: ["**/node_modules/**", "**/dist/**", "**/.cloudflare/**", "**/coverage/**", "**/*.d.ts", "pnpm-lock.yaml", "**/CHANGELOG.md"] },
	{
		// All text is English: comments, strings and templates in code, and Markdown and YAML files.
		plugins: { english },
		rules: { "english/only": "error" },
	},
	{ files: ["**/*.md"], plugins: { markdown }, language: "markdown/commonmark", rules: { "english/only": "error" } },
	{ files: ["**/*.{yml,yaml}"], plugins: { yml }, language: "yml/yaml", rules: { "english/only": "error" } },
	...forCode([
	js.configs.recommended,
	...tseslintConfigs.strictTypeChecked,
	...tseslintConfigs.stylisticTypeChecked,
	importX.recommended,
	importX.typescript,
	unicorn.configs.recommended,
	{
		// These two unicorn rules rewrite JSDoc into a style that eslint-plugin-jsdoc and editors do not read.
		rules: {
			"unicorn/no-asterisk-prefix-in-documentation-comments": "off",
			"unicorn/single-line-block-comment-style": "off",
		},
	},
	security.configs.recommended,
	commentsRecommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					// Build and test configs of the packages sit outside the packages' tsconfig.
					allowDefaultProject: ["scripts/*.mjs", "eslint.config.js", "tools/eslint-config/*.js", "tools/test-guard/*.js", "packages/*/*.config.ts"],
					maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 16,
				},
			},
			globals: { ...globals.es2024 },
		},
		settings: { "import-x/resolver-next": [createTypeScriptImportResolver({ alwaysTryTypes: true })] },
		linterOptions: { reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" },
		plugins: { functional },
		rules: {
			// Functional style: no classes, no `this`, no reassignment, no mutation, no loops.
			"no-restricted-syntax": [
				"error",
				{ selector: "ClassDeclaration", message: "Use functions and plain objects instead of classes." },
				{ selector: "ClassExpression", message: "Use functions and plain objects instead of classes." },
			],
			"functional/no-classes": "error",
			"functional/no-class-inheritance": "error",
			"functional/no-this-expressions": "error",
			"functional/no-let": "error",
			"functional/no-loop-statements": "error",
			"functional/immutable-data": ["error", { ignoreImmediateMutation: true, ignoreClasses: true }],
			"functional/no-throw-statements": ["error", { allowToRejectPromises: true }],
			// Side effects come in as arguments: no direct network, environment or console outside the boundaries.
			"no-restricted-globals": [
				"error",
				{ name: "fetch", message: "Take fetch as an argument (see Effects) instead of calling it directly." },
				{ name: "process", message: "Read the environment only at the entry point and pass values in." },
			],
			"no-restricted-imports": ["error", DEV_IMPORT_BAN],
			"no-console": "error",
			// Size and complexity.
			complexity: ["error", 10],
			"max-depth": ["error", 3],
			"max-params": ["error", 4],
			// Types and unused code.
			"@typescript-eslint/no-explicit-any": "error",
			"@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
			"@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
			"@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
			"import-x/no-cycle": "error",
			"import-x/no-extraneous-dependencies": "error",
			"import-x/consistent-type-specifier-style": ["error", "prefer-inline"],
			"import-x/no-unresolved": ["error", { ignore: ["^cloudflare:", "^cf/config$"] }],
			// Names that come from the platform APIs: Workers `env`/`ctx`, URL `params`, D1 `db`, `.dev.vars`,
			// the `personal-mcp/dev` entry, and the `err` constructor of `Result`.
			"unicorn/name-replacements": [
				"error",
				{ replacements: { env: false, ctx: false, params: false, args: false, db: false, dev: false, vars: false, err: false } },
			],
			// Disable comments need a reason.
			"@eslint-community/eslint-comments/require-description": "error",
			"@eslint-community/eslint-comments/no-unlimited-disable": "error",
		},
	},
	{
		// Public API documentation.
		files: SOURCES,
		...jsdocConfigs["flat/recommended-typescript-error"],
		rules: {
			...jsdocConfigs["flat/recommended-typescript-error"].rules,
			"jsdoc/require-jsdoc": [
				"error",
				{
					publicOnly: true,
					require: { FunctionDeclaration: true, ArrowFunctionExpression: true },
					contexts: ["TSInterfaceDeclaration", "TSTypeAliasDeclaration", "ExportNamedDeclaration > VariableDeclaration"],
				},
			],
			"jsdoc/require-param": "off",
			"jsdoc/require-returns": "off",
			"jsdoc/check-tag-names": ["error", { definedTags: ["example"] }],
		},
	},
	{
		files: ["packages/personal-mcp/src/{worker,tool,routes,testing,dev}.ts"],
		rules: {
			// The main entry points show how they are used.
			"jsdoc/require-example": ["error", { contexts: ["ExportNamedDeclaration > FunctionDeclaration[id.name=/^(createPersonalMcp|defineTool|defineRoute|callTool|listTool|createDevMcp)$/]"] }],
		},
	},
	{
		files: TESTS,
		plugins: { vitest },
		rules: { ...vitest.configs.recommended.rules },
	},
	{
		// The local entry points and their tests are the only places that may use personal-mcp/dev.
		files: ["packages/personal-mcp/src/dev.ts", "packages/create-personal-mcp/template/src/dev.ts", "packages/create-personal-mcp/template/test/dev.test.ts"],
		rules: { "no-restricted-imports": "off" },
	},
	{
		// Boundaries: the real side effects live here and are passed to everything else.
		files: BOUNDARIES,
		rules: {
			"no-restricted-globals": "off",
			"no-console": "off",
			"functional/immutable-data": "off",
		},
	},
	{
		// The CLI file-system adapter and the scripts read and write paths built from the project directory.
		files: ["packages/create-personal-mcp/src/cli.ts", "packages/create-personal-mcp/src/scaffold.ts", "scripts/**"],
		rules: { "security/detect-non-literal-fs-filename": "off" },
	},
	{
		files: ["scripts/**", "tools/**", "eslint.config.js"],
		languageOptions: { globals: { ...globals.node } },
		rules: { "import-x/no-extraneous-dependencies": "off", "functional/no-throw-statements": "off" },
	},
	{
		// The template's packages are installed only in generated projects, so its types are not available here.
		files: TEMPLATE,
		...tseslintConfigs.disableTypeChecked,
		rules: {
			...tseslintConfigs.disableTypeChecked.rules,
			"import-x/no-unresolved": "off",
			"import-x/no-extraneous-dependencies": "off",
			"@typescript-eslint/consistent-type-imports": "off",
		},
	}
	]),
);
