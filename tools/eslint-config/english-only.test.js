import markdown from "@eslint/markdown";
import { RuleTester } from "eslint";
import yml from "eslint-plugin-yml";
import { describe, expect, it } from "vitest";
import { english, findNonEnglish } from "./english-only.js";

const rule = english.rules.only;
// The non-English samples are written as escapes, because this file is linted by the rule it tests.
const JAPANESE = "\u{65E5}\u{672C}\u{8A9E}";
const KANA = "\u{3053}\u{3093}\u{306B}\u{3061}\u{306F}";
const FULL_WIDTH_COLON = "\u{FF1A}";

/**
 * The error expected on `line`.
 * @param {number} line
 */
const error = (line) => ({ messageId: "nonEnglish", line });

describe("english/only", () => {
	it("reports comments, strings and templates in code", () => {
		new RuleTester().run("code", rule, {
			valid: ['// An English comment\nconst text = "Hello";\nconst template = `Hi ${text}`;'],
			invalid: [
				{ code: `// ${JAPANESE}\nconst a = 1;`, errors: [error(1)] },
				{ code: `const a = "${KANA}";`, errors: [error(1)] },
				{ code: `const a = 1;\nconst b = \`${KANA} \${a}\`;`, errors: [error(2)] },
				{ code: `/* colon${FULL_WIDTH_COLON} */`, errors: [error(1)] },
			],
		});
	});

	it("reports Markdown", () => {
		new RuleTester({ plugins: { markdown }, language: "markdown/commonmark" }).run("markdown", rule, {
			valid: ["# Title\n\nEnglish text."],
			invalid: [{ code: `# Title\n\n${JAPANESE}`, errors: [error(3)] }],
		});
	});

	it("reports YAML", () => {
		new RuleTester({ plugins: { yml }, language: "yml/yaml" }).run("yaml", rule, {
			valid: ["# A comment\nname: CI\n"],
			invalid: [{ code: `# ${KANA}\nname: CI\n`, errors: [error(1)] }],
		});
	});
});

describe("findNonEnglish", () => {
	it("reports the first non-English character of each line", () => {
		expect(findNonEnglish(["ok", `ab${JAPANESE}`, "x"])).toEqual([{ line: 2, column: 2, text: "\u{65E5}" }]);
	});
});
