// The `english/only` rule: reports Japanese and other CJK text, including full-width symbols.
// It reads the raw text of the file, so it covers comments, strings and templates in code,
// and every line of Markdown and YAML files.

/** Hiragana, katakana, CJK ideographs, CJK symbols and full-width forms. */
// eslint-disable-next-line security/detect-unsafe-regex -- a single character class cannot backtrack; the check reads `\u{...}` as a quantifier
export const NON_ENGLISH = /[\u{3000}-\u{303F}\u{3040}-\u{30FF}\u{3400}-\u{4DBF}\u{4E00}-\u{9FFF}\u{FF00}-\u{FFEF}]/u;

/**
 * Returns where each line of `lines` first contains non-English text.
 * @param {readonly string[]} lines
 * @returns {{ line: number, column: number, text: string }[]}
 */
export function findNonEnglish(lines) {
	return lines.flatMap((text, index) => {
		const match = NON_ENGLISH.exec(text);
		return match ? { line: index + 1, column: match.index, text: match[0] } : [];
	});
}

/** @type {import("eslint").Rule.RuleModule} */
const only = {
	meta: {
		type: "problem",
		docs: { description: "Require English text in comments, strings, templates and documents" },
		schema: [],
		messages: { nonEnglish: "Write this in English. Found {{text}}." },
	},
	create(context) {
		/** Reports every line of the file that has non-English text. */
		const report = () =>
			findNonEnglish(context.sourceCode.lines).map(({ line, column, text }) => {
				context.report({ loc: { start: { line, column }, end: { line, column: column + 1 } }, messageId: "nonEnglish", data: { text } });
				return line;
			});
		// Code and YAML files have a Program root; Markdown files have a root node.
		return { Program: report, root: report };
	},
};

/** The local plugin that holds the `only` rule. */
export const english = { meta: { name: "english" }, rules: { only } };
