import { describe, expect, it } from "vitest";
import { countRunningTests, findDeletedTests, findLoweredThresholds, findWeakenedTests, parseThresholds } from "./index.js";

const CONFIG = "coverage: { thresholds: { statements: 99, branches: 90.5 } }";

/**
 * A snapshot with the given values.
 * @param {Partial<import("./index.js").Snapshot>} [values]
 * @returns {import("./index.js").Snapshot}
 */
const snapshot = (values = {}) => ({ tests: 10, configs: { "a/vitest.config.ts": CONFIG }, disables: 2, ...values });

describe("countRunningTests", () => {
	it("leaves out skipped and todo tests", () => {
		expect(countRunningTests({ numTotalTests: 10, numPendingTests: 2, numTodoTests: 1 })).toBe(7);
	});
});

describe("parseThresholds", () => {
	it("reads every threshold", () => {
		expect(Object.fromEntries(parseThresholds(CONFIG))).toStrictEqual({ statements: 99, branches: 90.5 });
	});

	it("returns nothing for a config without thresholds", () => {
		expect(parseThresholds("export default {}").size).toBe(0);
	});
});

describe("findDeletedTests", () => {
	it("reports test files and test directories only", () => {
		expect(findDeletedTests(["src/a.ts", "src/a.test.ts", "packages/x/test-api/b.ts", "packages/x/test/c.ts", "docs/test.md"])).toStrictEqual([
			"Test file deleted: src/a.test.ts",
			"Test file deleted: packages/x/test-api/b.ts",
			"Test file deleted: packages/x/test/c.ts",
		]);
	});
});

describe("findLoweredThresholds", () => {
	it("accepts equal and higher thresholds", () => {
		expect(findLoweredThresholds({ c: CONFIG }, { c: "thresholds: { statements: 100, branches: 90.5 }" })).toStrictEqual([]);
	});

	it("reports lowered, removed and deleted thresholds", () => {
		expect(findLoweredThresholds({ c: CONFIG, d: CONFIG }, { c: "thresholds: { statements: 98 }" })).toStrictEqual([
			"Coverage threshold lowered in c: statements 99 -> 98",
			"Coverage threshold lowered in c: branches 90.5 -> removed",
			"Coverage threshold lowered in d: statements 99 -> removed",
			"Coverage threshold lowered in d: branches 90.5 -> removed",
		]);
	});
});

describe("findWeakenedTests", () => {
	it("accepts a change that keeps or adds tests", () => {
		expect(findWeakenedTests({ base: snapshot(), head: snapshot({ tests: 12, disables: 1 }), deleted: ["src/old.ts"] })).toStrictEqual([]);
	});

	it("reports every way a change weakens the tests", () => {
		expect(
			findWeakenedTests({
				base: snapshot(),
				head: snapshot({ tests: 9, configs: {}, disables: 3 }),
				deleted: ["src/a.test.ts"],
			}),
		).toStrictEqual([
			"Test file deleted: src/a.test.ts",
			"Fewer tests run: 10 -> 9",
			"Coverage threshold lowered in a/vitest.config.ts: statements 99 -> removed",
			"Coverage threshold lowered in a/vitest.config.ts: branches 90.5 -> removed",
			"More eslint-disable comments: 2 -> 3",
		]);
	});
});
