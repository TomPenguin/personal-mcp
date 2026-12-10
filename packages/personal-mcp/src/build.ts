/** Set by the package build to the version and build time. Missing when the sources run directly, as in the tests. */
declare const PERSONAL_MCP_BUILD: string | undefined;

/**
 * The installed build of this package, for example `personal-mcp 0.1.0 (built 2026-12-10T08:00:00.000Z)`.
 * The server logs it when it starts, so the logs show which build is running.
 */
export const BUILD: string = typeof PERSONAL_MCP_BUILD === "string" ? PERSONAL_MCP_BUILD : "personal-mcp (source)";

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;

	describe("BUILD", () => {
		it("names the sources when they run without the package build", () => {
			expect(BUILD).toBe("personal-mcp (source)");
		});
	});
}
