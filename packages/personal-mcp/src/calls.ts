import { type CallToolResult } from "@modelcontextprotocol/server";
import { type Logger } from "./effects.js";
import { rateLimitedResult, rateLimitKey, type RateLimiter, type RateLimitSettings } from "./rate-limit.js";
import { type ConfirmationOutcome, type InvokeTool, type ToolEffect } from "./tool.js";

/**
 * How a tool call ended: `"ok"` or `"error"` when the tool ran, `"rate_limited"` when the rate limit refused it,
 * or why it stopped at the approval step (`"confirmation_requested"`, `"approval_link_issued"`, `"approval_pending"`,
 * `"declined"`, `"unsupported"`). `"approved_via_link"` and `"declined_via_link"` record a person's answer on the
 * approval page, with a duration of 0.
 */
export type CallOutcome = "ok" | "error" | "rate_limited" | ConfirmationOutcome | "approved_via_link" | "declined_via_link";

/** Every value of `CallOutcome`. */
export const CALL_OUTCOMES = [
	"ok",
	"error",
	"rate_limited",
	"confirmation_requested",
	"approval_link_issued",
	"approval_pending",
	"approved_via_link",
	"declined_via_link",
	"declined",
	"unsupported",
] as const satisfies readonly CallOutcome[];

/** One tool call. Holds no input, output or secrets. */
export interface ToolCallRecord {
	/** When the call started, in milliseconds since the Unix epoch. */
	readonly at: number;
	/** GitHub username of the signed-in user. */
	readonly login: string;
	/** OAuth client ID of the MCP client that made the call. */
	readonly clientId: string;
	readonly tool: string;
	readonly effect: ToolEffect;
	readonly outcome: CallOutcome;
	readonly durationMs: number;
}

/** Which recorded calls to return. Every field is optional. */
export interface CallFilter {
	readonly tool?: string;
	readonly effect?: ToolEffect;
	readonly outcome?: CallOutcome;
	readonly clientId?: string;
	/** Only calls from the last this many minutes. Default: 1440 (one day). */
	readonly sinceMinutes?: number;
	/** The most calls to return, newest first. Default: 50, at most 500. */
	readonly limit?: number;
}

/** Where tool calls are recorded. */
export interface CallLog {
	/** Whether calls are stored. `false` when the D1 binding is missing. */
	readonly enabled: boolean;
	readonly record: (call: ToolCallRecord) => Promise<void>;
	readonly recent: (filter: CallFilter) => Promise<readonly ToolCallRecord[]>;
}

/** Name of the D1 binding that stores tool calls. */
export const CALL_LOG_BINDING = "CALL_LOG";
/** Calls older than this are deleted: 30 days. */
export const CALL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many calls are kept. */
export const MAX_STORED_CALLS = 10_000;
const DEFAULT_SINCE_MINUTES = 24 * 60;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

const TABLE = "personal_mcp_tool_calls";
const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, login TEXT NOT NULL, client_id TEXT NOT NULL, tool TEXT NOT NULL, effect TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS ${TABLE}_at ON ${TABLE} (at)`,
] as const;

/** A SQL statement and its parameters. */
export interface Query {
	readonly sql: string;
	readonly params: readonly (string | number)[];
}

/** The statements that store one call and delete calls past the retention period or count. */
export const recordQueries = (call: ToolCallRecord): readonly Query[] => [
	{
		sql: `INSERT INTO ${TABLE} (at, login, client_id, tool, effect, outcome, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		params: [call.at, call.login, call.clientId, call.tool, call.effect, call.outcome, Math.round(call.durationMs)],
	},
	{
		sql: `DELETE FROM ${TABLE} WHERE at < ? OR id <= (SELECT MAX(id) FROM ${TABLE}) - ?`,
		params: [call.at - CALL_RETENTION_MS, MAX_STORED_CALLS],
	},
];

/** The query for the newest calls that match `filter`. */
export function recentCallsQuery(filter: CallFilter, now: number): Query {
	const since = now - (filter.sinceMinutes ?? DEFAULT_SINCE_MINUTES) * 60_000;
	const limit = Math.min(Math.max(1, Math.trunc(filter.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
	const conditions = [
		["tool", filter.tool],
		["effect", filter.effect],
		["outcome", filter.outcome],
		["client_id", filter.clientId],
	].filter((condition): condition is [string, string] => condition[1] !== undefined);
	return {
		sql: [
			`SELECT at, login, client_id, tool, effect, outcome, duration_ms FROM ${TABLE} WHERE at >= ?`,
			...conditions.map(([column]) => `AND ${column} = ?`),
			"ORDER BY at DESC, id DESC LIMIT ?",
		].join(" "),
		params: [since, ...conditions.map(([, value]) => value), limit],
	};
}

interface CallRow {
	readonly at: number;
	readonly login: string;
	readonly client_id: string;
	readonly tool: string;
	readonly effect: ToolEffect;
	readonly outcome: CallOutcome;
	readonly duration_ms: number;
}

const toRecord = (row: CallRow): ToolCallRecord => ({
	at: row.at,
	login: row.login,
	clientId: row.client_id,
	tool: row.tool,
	effect: row.effect,
	outcome: row.outcome,
	durationMs: row.duration_ms,
});

/** Records tool calls in a D1 database. The table is created on first use. */
export function d1CallLog(db: D1Database, now: () => number): CallLog {
	const statement = (query: Query) => db.prepare(query.sql).bind(...query.params);
	const schema = () => SCHEMA.map((sql) => db.prepare(sql));
	return {
		enabled: true,
		record: async (call) => {
			const inserts = recordQueries(call).map((query) => statement(query));
			await db.batch([...schema(), ...inserts]);
		},
		recent: async (filter) => {
			const select = statement(recentCallsQuery(filter, now()));
			const results = await db.batch<CallRow>([...schema(), select]);
			const rows = results.at(-1)?.results ?? [];
			return rows.map((row) => toRecord(row));
		},
	};
}

/** Used when the D1 binding is missing: records nothing. */
export const disabledCallLog: CallLog = {
	enabled: false,
	/** Records nothing. */
	record: () => Promise.resolve(),
	/** Returns no calls. */
	recent: () => Promise.resolve([]),
};

/** The call log for an environment: D1 when the `CALL_LOG` binding exists, otherwise none. */
export const callLogFor = (env: unknown, now: () => number): CallLog => {
	const db = (env as { readonly CALL_LOG?: D1Database } | null | undefined)?.CALL_LOG;
	return db ? d1CallLog(db, now) : disabledCallLog;
};

/** What `monitorToolCalls` needs for one MCP request. */
export interface MonitorOptions {
	readonly login: string;
	readonly clientId: string;
	readonly log: CallLog;
	readonly limiter: RateLimiter | undefined;
	readonly settings: RateLimitSettings;
	readonly now: () => number;
	/** Keeps the Worker alive until the call is recorded. */
	readonly waitUntil: (promise: Promise<unknown>) => void;
	readonly logger: Logger;
}

/**
 * Applies the rate limit to every tool call and records it.
 * A failure to check the limit or to record the call is logged and never fails the call.
 */
export function monitorToolCalls(options: MonitorOptions): InvokeTool {
	const save = async (call: ToolCallRecord) => {
		try {
			await options.log.record(call);
		} catch (error) {
			options.logger.error("Could not record a tool call:", error);
		}
	};
	const record = (call: ToolCallRecord) => {
		options.waitUntil(save(call));
	};
	const isAllowed = async () => {
		if (!options.limiter) {
			return true;
		}
		try {
			const outcome = await options.limiter.limit({ key: rateLimitKey(options.clientId, options.login) });
			return outcome.success;
		} catch (error) {
			options.logger.error("Could not check the rate limit:", error);
			return true;
		}
	};
	return async (tool, run) => {
		const at = options.now();
		const base = { at, login: options.login, clientId: options.clientId, tool: tool.name, effect: tool.effect };
		if (!(await isAllowed())) {
			record({ ...base, outcome: "rate_limited", durationMs: 0 });
			return rateLimitedResult(options.settings);
		}
		try {
			const { reply, outcome } = await run();
			const isError = "isError" in reply && reply.isError === true;
			record({ ...base, outcome: outcome ?? (isError ? "error" : "ok"), durationMs: options.now() - at });
			return reply;
		} catch (error) {
			record({ ...base, outcome: "error", durationMs: options.now() - at });
			throw error;
		}
	};
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;

	const call: ToolCallRecord = {
		at: 1_000_000,
		login: "octocat",
		clientId: "client-1",
		tool: "search",
		effect: "read",
		outcome: "ok",
		durationMs: 12.4,
	};

	/** A D1 stand-in that answers every batch with `rows` and keeps the statements it ran. */
	const fakeD1 = (rows: readonly unknown[]) => {
		const batch = vi.fn((statements: readonly Query[]) => Promise.resolve(statements.map(() => ({ results: rows }))));
		const db = {
			prepare: (sql: string) => ({ sql, params: [], bind: (...params: readonly unknown[]) => ({ sql, params }) }),
			batch,
		};
		const executed = () => batch.mock.calls.flatMap(([statements]) => statements);
		return { db: db as unknown as D1Database, executed };
	};

	/** Monitors calls with a fake clock (100 ms, then 130 ms) and keeps what was recorded and logged. */
	const setupMonitor = (overrides: Partial<MonitorOptions> = {}) => {
		const record = vi.fn<CallLog["record"]>(() => Promise.resolve());
		const waitUntil = vi.fn<MonitorOptions["waitUntil"]>();
		const error = vi.fn<Logger["error"]>();
		const now = vi.fn<() => number>().mockReturnValueOnce(100).mockReturnValueOnce(130).mockReturnValue(999);
		const invoke = monitorToolCalls({
			login: "octocat",
			clientId: "client-1",
			log: { enabled: true, record, recent: () => Promise.resolve([]) },
			limiter: undefined,
			settings: { limit: 2, period: 60 },
			now,
			waitUntil,
			logger: { info: vi.fn(), warn: vi.fn(), error },
			...overrides,
		});
		return {
			invoke,
			recorded: () => record.mock.calls.map(([entry]) => entry),
			flush: () => Promise.all(waitUntil.mock.calls.map(([promise]) => promise)),
			errors: () => error.mock.calls,
		};
	};

	describe("recordQueries", () => {
		it("inserts the call and deletes old and excess calls", () => {
			const [insert, prune] = recordQueries(call);
			expect(insert?.params).toEqual([1_000_000, "octocat", "client-1", "search", "read", "ok", 12]);
			expect(prune?.sql).toMatch(/^DELETE FROM personal_mcp_tool_calls WHERE at < \? OR id <=/);
			expect(prune?.params).toEqual([1_000_000 - CALL_RETENTION_MS, MAX_STORED_CALLS]);
		});
	});

	describe("recentCallsQuery", () => {
		it("returns the last day's newest 50 calls by default", () => {
			const query = recentCallsQuery({}, 100_000_000);
			expect(query.sql).toBe(
				"SELECT at, login, client_id, tool, effect, outcome, duration_ms FROM personal_mcp_tool_calls WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?",
			);
			expect(query.params).toEqual([100_000_000 - 86_400_000, 50]);
		});

		it("filters by tool, effect, outcome, client and period with bound parameters", () => {
			const query = recentCallsQuery(
				{ tool: "x'; DROP TABLE", effect: "destructive", outcome: "error", clientId: "c", sinceMinutes: 10, limit: 9999 },
				600_000,
			);
			expect(query.sql).toContain("AND tool = ? AND effect = ? AND outcome = ? AND client_id = ? ORDER BY");
			expect(query.params).toEqual([0, "x'; DROP TABLE", "destructive", "error", "c", 500]);
		});
	});

	describe("d1CallLog", () => {
		it("creates the table and stores the call", async () => {
			const { db, executed } = fakeD1([]);
			await d1CallLog(db, () => 0).record(call);
			expect(executed().map((query) => query.sql.split(" (", 1)[0])).toEqual([
				"CREATE TABLE IF NOT EXISTS personal_mcp_tool_calls",
				"CREATE INDEX IF NOT EXISTS personal_mcp_tool_calls_at ON personal_mcp_tool_calls",
				"INSERT INTO personal_mcp_tool_calls",
				"DELETE FROM personal_mcp_tool_calls WHERE at < ? OR id <=",
			]);
		});

		it("reads calls as records", async () => {
			const row = { at: 5, login: "o", client_id: "c", tool: "t", effect: "write", outcome: "error", duration_ms: 3 };
			const { db } = fakeD1([row]);
			expect(await d1CallLog(db, () => 10).recent({})).toEqual([
				{ at: 5, login: "o", clientId: "c", tool: "t", effect: "write", outcome: "error", durationMs: 3 },
			]);
		});
	});

	describe("callLogFor", () => {
		it("uses D1 when the binding exists and records nothing otherwise", async () => {
			expect(callLogFor({}, () => 0)).toBe(disabledCallLog);
			expect(callLogFor({ CALL_LOG: {} }, () => 0).enabled).toBe(true);
			await disabledCallLog.record(call);
			expect(await disabledCallLog.recent({})).toEqual([]);
		});
	});

	describe("monitorToolCalls", () => {
		const tool = { name: "delete_note", effect: "destructive" } as const;
		const success: CallToolResult = { content: [{ type: "text", text: "secret output" }] };
		const succeed = () => Promise.resolve({ reply: success });

		it("records who called which tool, its effect, outcome and duration, without input or output", async () => {
			const { invoke, recorded, flush } = setupMonitor();
			expect(await invoke(tool, succeed)).toBe(success);
			await flush();
			expect(recorded()).toEqual([
				{ at: 100, login: "octocat", clientId: "client-1", tool: "delete_note", effect: "destructive", outcome: "ok", durationMs: 30 },
			]);
			expect(JSON.stringify(recorded())).not.toContain("secret output");
		});

		it("records error results and thrown errors", async () => {
			const { invoke, recorded, flush } = setupMonitor();
			await invoke(tool, () => Promise.resolve({ reply: { ...success, isError: true } }));
			await expect(invoke(tool, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
			await flush();
			expect(recorded().map((entry) => entry.outcome)).toEqual(["error", "error"]);
		});

		it("records why a call stopped at the approval step", async () => {
			const { invoke, recorded, flush } = setupMonitor();
			const declined = { ...success, isError: true };
			expect(await invoke(tool, () => Promise.resolve({ reply: declined, outcome: "declined" }))).toBe(declined);
			await flush();
			expect(recorded()[0]).toMatchObject({ outcome: "declined" });
		});

		it("refuses calls over the limit without running the tool", async () => {
			const limit = vi.fn(() => Promise.resolve({ success: false }));
			const { invoke, recorded, flush } = setupMonitor({ limiter: { limit } });
			const run = vi.fn(succeed);
			const result = await invoke(tool, run);
			await flush();
			expect(run).not.toHaveBeenCalled();
			expect(limit).toHaveBeenCalledWith({ key: "client-1:octocat" });
			expect(result).toEqual(rateLimitedResult({ limit: 2, period: 60 }));
			expect(recorded()[0]).toMatchObject({ outcome: "rate_limited", durationMs: 0 });
		});

		it("still runs the tool when the limit or the log fails", async () => {
			const { invoke, flush, errors } = setupMonitor({
				limiter: { limit: () => Promise.reject(new Error("limiter down")) },
				log: { enabled: true, record: () => Promise.reject(new Error("db down")), recent: () => Promise.resolve([]) },
			});
			expect(await invoke(tool, succeed)).toBe(success);
			await flush();
			expect(errors().map((entry) => entry[0])).toEqual(["Could not check the rate limit:", "Could not record a tool call:"]);
		});
	});
}
