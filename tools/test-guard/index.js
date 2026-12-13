// Finds tests that a change removed or weakened, by comparing facts collected from the base branch and the change.

/**
 * Facts about one tree of the repository.
 * @typedef {object} Snapshot
 * @property {number} tests Tests that run: every test except skipped and todo tests.
 * @property {Readonly<Record<string, string>>} configs Source of every `vitest.config.ts`, by path.
 * @property {number} disables Number of `eslint-disable` comments in code files.
 */

/** Paths of files that hold tests. */
const TEST_FILE = /(^|\/)(test|test-api)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/** The `thresholds: { ... }` object of a Vitest coverage config. */
const THRESHOLDS = /thresholds\s*:\s*\{([^}]*)\}/;

/** One `name: number` entry of the thresholds object. */
const THRESHOLD_ENTRY = /(\w+)\s*:\s*([\d.]+)/g;

/**
 * Counts the tests that run in a report of the Vitest JSON reporter.
 * @param {{ numTotalTests: number, numPendingTests: number, numTodoTests: number }} report
 * @returns {number} Total tests minus skipped and todo tests.
 */
export const countRunningTests = (report) => report.numTotalTests - report.numPendingTests - report.numTodoTests;

/**
 * Reads the coverage thresholds of a Vitest config.
 * @param {string} source The source of a `vitest.config.ts`.
 * @returns {ReadonlyMap<string, number>} Each threshold by name; empty when the config has none.
 */
export const parseThresholds = (source) => {
	const body = THRESHOLDS.exec(source)?.[1] ?? "";
	return new Map(body.matchAll(THRESHOLD_ENTRY).map((match) => /** @type {const} */ ([match[1], Number(match[2])])));
};

/**
 * Lists the deleted paths that hold tests.
 * @param {readonly string[]} deleted Paths deleted by the change, relative to the repository root.
 * @returns {readonly string[]} One finding for each deleted test file.
 */
export const findDeletedTests = (deleted) => deleted.filter((file) => TEST_FILE.test(file)).map((file) => `Test file deleted: ${file}`);

/**
 * Compares the coverage thresholds of every Vitest config that the base branch has.
 * @param {Readonly<Record<string, string>>} base Config sources of the base branch, by path.
 * @param {Readonly<Record<string, string>>} head Config sources of the change, by path.
 * @returns {readonly string[]} One finding for each threshold that is lower or gone.
 */
export const findLoweredThresholds = (base, head) => {
	const heads = new Map(Object.entries(head));
	return Object.entries(base).flatMap(([file, source]) => {
		const after = parseThresholds(heads.get(file) ?? "");
		return [...parseThresholds(source)]
			.filter(([name, value]) => (after.get(name) ?? 0) < value)
			.map(([name, value]) => `Coverage threshold lowered in ${file}: ${name} ${value} -> ${String(after.get(name) ?? "removed")}`);
	});
};

/**
 * Compares the base branch with the change.
 * @param {{ base: Snapshot, head: Snapshot, deleted: readonly string[] }} input
 * @returns {readonly string[]} Every finding; empty when no test was removed or weakened.
 */
export const findWeakenedTests = ({ base, head, deleted }) => [
	...findDeletedTests(deleted),
	...(head.tests < base.tests ? [`Fewer tests run: ${base.tests} -> ${head.tests}`] : []),
	...findLoweredThresholds(base.configs, head.configs),
	...(head.disables > base.disables ? [`More eslint-disable comments: ${base.disables} -> ${head.disables}`] : []),
];
