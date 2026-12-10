import { type CallToolResult } from "@modelcontextprotocol/server";
import { err, ok, type Result } from "./result.js";

/** How many tool calls one client may make for one user in each period. */
export interface RateLimitSettings {
	/** The most tool calls allowed in one period. */
	readonly limit: number;
	/** The length of the period in seconds: 10 or 60. */
	readonly period: 10 | 60;
}

/** The limit used when the configuration sets none: 60 tool calls per minute. */
export const DEFAULT_RATE_LIMIT: RateLimitSettings = { limit: 60, period: 60 };

/** Name of the Rate Limiting binding that enforces the limit. */
export const RATE_LIMIT_BINDING = "TOOL_CALL_LIMITER";

/** The Cloudflare Rate Limiting binding. */
export interface RateLimiter {
	readonly limit: (options: { readonly key: string }) => Promise<{ readonly success: boolean }>;
}

const isRateLimitSettings = (value: unknown): value is RateLimitSettings => {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const { limit, period } = value as Partial<Record<keyof RateLimitSettings, unknown>>;
	return typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && (period === 10 || period === 60);
};

/** Checks the rate limit settings of the configuration. */
export function validateRateLimit(value: unknown): Result<RateLimitSettings> {
	if (value === undefined) {
		return ok(DEFAULT_RATE_LIMIT);
	}
	return isRateLimitSettings(value)
		? ok({ limit: value.limit, period: value.period })
		: err("`rateLimit` must be { limit: a positive whole number, period: 10 or 60 }.");
}

/** The key one client and one user share a limit under. */
export const rateLimitKey = (clientId: string, login: string): string => `${clientId}:${login}`;

/** The tool result sent instead of running a tool when the limit is reached. */
export const rateLimitedResult = (settings: RateLimitSettings): CallToolResult => ({
	isError: true,
	content: [
		{
			type: "text",
			text: `Rate limit reached: at most ${settings.limit} tool calls per ${settings.period} seconds. Try again later.`,
		},
	],
});

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;

	describe("validateRateLimit", () => {
		it("uses the default when none is set", () => {
			expect(validateRateLimit(undefined)).toEqual(ok(DEFAULT_RATE_LIMIT));
		});

		it("accepts a positive limit per 10 or 60 seconds", () => {
			expect(validateRateLimit({ limit: 5, period: 10 })).toEqual(ok({ limit: 5, period: 10 }));
		});

		it("refuses other values", () => {
			const values: readonly unknown[] = [JSON.parse("null"), {}, { limit: 0, period: 60 }, { limit: 1.5, period: 60 }, { limit: 5, period: 30 }];
			expect(values.filter((value) => validateRateLimit(value).ok)).toEqual([]);
		});
	});

	describe("rateLimitedResult", () => {
		it("is an error result that names the limit", () => {
			const result = rateLimitedResult({ limit: 5, period: 10 });
			expect(result.isError).toBe(true);
			expect(result.content[0]).toEqual({ type: "text", text: "Rate limit reached: at most 5 tool calls per 10 seconds. Try again later." });
		});
	});

	it("keys the limit by client and user", () => {
		expect(rateLimitKey("client-1", "octocat")).toBe("client-1:octocat");
	});
}
