import { type CallToolResult } from "@modelcontextprotocol/server";
import { type Effects } from "./effects.js";
import { err, ok, type Result } from "./result.js";
import { signValue, verifyValue } from "./signing.js";
import { type ToolEffect } from "./tool.js";

/** Path of the page where a person approves or declines a tool call from an approval link. */
export const APPROVAL_PATH = "/approve";

/** How long an approval link stays valid, and how long an approval waits for the tool to be called again. */
export const APPROVAL_LINK_LIFETIME_MS = 10 * 60 * 1000;

const KEY_PREFIX = "personal-mcp:approval:";
const MIN_KV_TTL_SECONDS = 60;

/** Whether the person has answered an approval link yet, and how. */
export type ApprovalStatus = "pending" | "approved" | "declined";

/** What an approval is bound to: the tool, the user and a digest of the exact input. */
export interface ApprovalClaims {
	readonly tool: string;
	readonly login: string;
	readonly digest: string;
}

/** One approval link and its answer. Holds the text the person reads, never the input itself. */
export interface ApprovalRecord extends ApprovalClaims {
	/** Random identifier of this link. A new link for the same call gets a new one. */
	readonly id: string;
	readonly effect: ToolEffect;
	/** The MCP client that called the tool. */
	readonly clientId: string;
	/** The approval text shown to the person. */
	readonly message: string;
	readonly status: ApprovalStatus;
	/** When the link and the approval expire, in milliseconds since the Unix epoch. */
	readonly expires: number;
}

/** Where approval links and their answers are kept until they are used or expire. */
export interface ApprovalStore {
	readonly get: (key: string) => Promise<ApprovalRecord | undefined>;
	readonly put: (key: string, record: ApprovalRecord) => Promise<void>;
	readonly delete: (key: string) => Promise<void>;
}

/** The store key of the approval for one call: one per user, tool and input. */
export const approvalKey = (claims: ApprovalClaims): string =>
	`${KEY_PREFIX}${claims.login.toLowerCase()}:${claims.tool}:${claims.digest}`;

const STATUSES: ReadonlySet<unknown> = new Set(["pending", "approved", "declined"]);

const isRecord = (value: Partial<ApprovalRecord> | null | undefined): value is ApprovalRecord =>
	typeof value?.id === "string" &&
	typeof value.tool === "string" &&
	typeof value.login === "string" &&
	typeof value.digest === "string" &&
	typeof value.message === "string" &&
	typeof value.expires === "number" &&
	STATUSES.has(value.status);

/** Reads a stored approval, or `undefined` when the text is not one. */
export function parseApprovalRecord(text: string | null | undefined): ApprovalRecord | undefined {
	if (typeof text !== "string") {
		return undefined;
	}
	try {
		const value = JSON.parse(text) as Partial<ApprovalRecord> | null;
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Seconds until `expires`, at least the shortest lifetime KV accepts. */
const ttlSeconds = (expires: number, now: number): number => {
	const seconds = Math.ceil((expires - now) / 1000);
	return Math.max(MIN_KV_TTL_SECONDS, seconds);
};

/** Keeps approvals in a KV namespace. Each entry expires with its link. */
export function kvApprovalStore(kv: KVNamespace, now: () => number): ApprovalStore {
	return {
		get: async (key) => parseApprovalRecord(await kv.get(key)),
		put: (key, record) => kv.put(key, JSON.stringify(record), { expirationTtl: ttlSeconds(record.expires, now()) }),
		delete: (key) => kv.delete(key),
	};
}

/** Keeps approvals in memory. Used by the testing helpers. */
export function memoryApprovalStore(): ApprovalStore {
	const entries = new Map<string, ApprovalRecord>();
	return {
		get: (key) => Promise.resolve(entries.get(key)),
		put: (key, record) => {
			// eslint-disable-next-line functional/immutable-data -- the store keeps its entries between calls, like the KV namespace it stands in for
			entries.set(key, record);
			return Promise.resolve();
		},
		delete: (key) => {
			// eslint-disable-next-line functional/immutable-data -- the store keeps its entries between calls, like the KV namespace it stands in for
			entries.delete(key);
			return Promise.resolve();
		},
	};
}

/** The approval store of an environment: the `OAUTH_KV` namespace, or `undefined` when it is missing. */
export const approvalStoreFor = (env: unknown, now: () => number): ApprovalStore | undefined => {
	const kv = (env as { readonly OAUTH_KV?: KVNamespace } | null | undefined)?.OAUTH_KV;
	return kv ? kvApprovalStore(kv, now) : undefined;
};

/** What the `request` value of an approval link carries. */
export interface ApprovalLinkClaims extends ApprovalClaims {
	readonly id: string;
	readonly expires: number;
}

const linkKey = (key: string): string => `${key}:approval-link`;

/** The signed `request` value of the approval link for `record`. */
export const approvalToken = (hmac: Effects["hmac"], key: string, record: ApprovalRecord): Promise<string> => {
	const claims: ApprovalLinkClaims = {
		id: record.id,
		tool: record.tool,
		login: record.login,
		digest: record.digest,
		expires: record.expires,
	};
	return signValue(hmac, linkKey(key), JSON.stringify(claims));
};

const parseLinkClaims = (value: string): Partial<ApprovalLinkClaims> | undefined => {
	try {
		return JSON.parse(value) as Partial<ApprovalLinkClaims> | undefined;
	} catch {
		return undefined;
	}
};

const isLinkClaims = (claims: Partial<ApprovalLinkClaims> | null | undefined, now: number): claims is ApprovalLinkClaims =>
	typeof claims?.id === "string" &&
	typeof claims.tool === "string" &&
	typeof claims.login === "string" &&
	typeof claims.digest === "string" &&
	typeof claims.expires === "number" &&
	claims.expires > now;

/** Returns what an approval link's `request` value carries, or `undefined` when it is forged or expired. */
export async function readApprovalToken(
	effects: Pick<Effects, "hmac" | "now">,
	key: string,
	token: string,
): Promise<ApprovalLinkClaims | undefined> {
	const value = await verifyValue(effects.hmac, linkKey(key), token);
	const claims = value === undefined ? undefined : parseLinkClaims(value);
	return isLinkClaims(claims, effects.now()) ? claims : undefined;
}

/** The URL of the approval page for a signed `request` value. */
export const approvalUrl = (origin: string, token: string): string =>
	`${new URL(APPROVAL_PATH, origin).href}?${new URLSearchParams({ request: token }).toString()}`;

/** The tool result that hands the approval link to the model, so it can show it to the person. */
export function approvalLinkResult(
	tool: { readonly name: string },
	link: { readonly url: string; readonly message: string; readonly isNew: boolean },
): CallToolResult {
	const status = link.isNew
		? `The tool "${tool.name}" was not run yet. It runs only after a person approves it, and this MCP client cannot ask them.`
		: `The tool "${tool.name}" was not run yet. It is still waiting for a person to approve it.`;
	const minutes = Math.round(APPROVAL_LINK_LIFETIME_MS / 60_000);
	return {
		content: [
			{
				type: "text",
				text: [
					status,
					`Show the person this link and ask them to open it in their browser, where they can approve or decline: ${link.url}`,
					`They will be asked: ${link.message}`,
					`After they approve, call the tool again with exactly the same input. The approval works once and expires ${minutes} minutes after the link was created. Do not open the link yourself.`,
				].join("\n\n"),
			},
		],
	};
}

/** Why an approval link cannot be shown or answered. */
export type ApprovalProblem = "invalid" | "other_user" | "expired" | "answered";

/** What an approval link points to: the decoded link and the stored approval. */
export interface PendingApproval {
	readonly claims: ApprovalLinkClaims;
	readonly record: ApprovalRecord;
}

/** What `findPendingApproval` and `decideApproval` need. */
export interface ApprovalLookup {
	readonly store: ApprovalStore;
	readonly effects: Pick<Effects, "hmac" | "now">;
	readonly key: string;
	/** The signed `request` value of the link. */
	readonly token: string;
	/** The GitHub account of the person who opened the link. */
	readonly login: string;
}

const isSameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Returns the approval a link points to while it waits for an answer from `login`, or why it cannot be answered. */
export async function findPendingApproval(lookup: ApprovalLookup): Promise<Result<PendingApproval, ApprovalProblem>> {
	const claims = await readApprovalToken(lookup.effects, lookup.key, lookup.token);
	if (!claims) {
		return err("invalid");
	}
	if (!isSameLogin(claims.login, lookup.login)) {
		return err("other_user");
	}
	const record = await lookup.store.get(approvalKey(claims));
	if (record?.id !== claims.id || record.expires <= lookup.effects.now()) {
		return err("expired");
	}
	return record.status === "pending" ? ok({ claims, record }) : err("answered");
}

/** Records the person's answer to an approval link. Each link can be answered once. */
export async function decideApproval(
	lookup: ApprovalLookup,
	decision: "approved" | "declined",
): Promise<Result<ApprovalRecord, ApprovalProblem>> {
	const pending = await findPendingApproval(lookup);
	if (!pending.ok) {
		return pending;
	}
	const decided: ApprovalRecord = { ...pending.value.record, status: decision };
	await lookup.store.put(approvalKey(decided), decided);
	return ok(decided);
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");
	const { memoryKv } = await import("../test/support/memory-kv.js");

	const effects = { hmac: runtimeEffects.hmac, now: () => 1000 };
	const record: ApprovalRecord = {
		id: "id-1",
		tool: "delete_note",
		login: "OctoCat",
		digest: "digest-1",
		effect: "destructive",
		clientId: "client-1",
		message: "Delete note n1?",
		status: "pending",
		expires: 1000 + APPROVAL_LINK_LIFETIME_MS,
	};

	const stored = async () => {
		const store = memoryApprovalStore();
		await store.put(approvalKey(record), record);
		return { store, token: await approvalToken(effects.hmac, "key", record) };
	};

	const linkText = (isNew: boolean): string => {
		const [part] = approvalLinkResult({ name: "delete_note" }, { url: "https://x.test/approve?request=t", message: "Delete?", isNew }).content;
		return part?.type === "text" ? part.text : "";
	};

	describe("approval records", () => {
		it("parses only well-formed records", () => {
			expect(parseApprovalRecord(JSON.stringify(record))).toEqual(record);
			expect(parseApprovalRecord(JSON.stringify({ ...record, status: "maybe" }))).toBeUndefined();
			expect(parseApprovalRecord("{")).toBeUndefined();
			expect(parseApprovalRecord("null")).toBeUndefined();
			// eslint-disable-next-line unicorn/no-null -- KVNamespace.get resolves to null for a missing key
			expect(parseApprovalRecord(null)).toBeUndefined();
		});

		it("keys approvals by lower-cased user, tool and input digest", () => {
			expect(approvalKey(record)).toBe("personal-mcp:approval:octocat:delete_note:digest-1");
		});

		it("keeps them in KV until the link expires, at least the minimum KV lifetime", async () => {
			const kv = memoryKv();
			const store = kvApprovalStore(kv, () => 1000);
			await store.put("a", record);
			expect(await store.get("a")).toEqual(record);
			await store.put("b", { ...record, expires: 1001 });
			expect(await store.get("b")).toBeDefined();
			await store.delete("a");
			expect(await store.get("a")).toBeUndefined();
			expect(approvalStoreFor({ OAUTH_KV: kv }, () => 0)).toBeDefined();
			expect(approvalStoreFor({}, () => 0)).toBeUndefined();
		});
	});

	describe("approval links", () => {
		it("sign the link and read it back until it expires", async () => {
			const token = await approvalToken(effects.hmac, "key", record);
			expect(await readApprovalToken(effects, "key", token)).toEqual({
				id: "id-1",
				tool: "delete_note",
				login: "OctoCat",
				digest: "digest-1",
				expires: record.expires,
			});
			expect(await readApprovalToken({ ...effects, now: () => record.expires }, "key", token)).toBeUndefined();
			expect(await readApprovalToken(effects, "other-key", token)).toBeUndefined();
			expect(await readApprovalToken(effects, "key", await signValue(effects.hmac, "key:approval-link", "not json"))).toBeUndefined();
		});

		it("point to the approval page", () => {
			expect(approvalUrl("https://mcp.example.com", "a.b")).toBe("https://mcp.example.com/approve?request=a.b");
		});

		it("are handed to the model with what the person will be asked", () => {
			expect(linkText(true)).toContain("this MCP client cannot ask them");
			expect(linkText(false)).toContain("still waiting");
			expect(linkText(true)).toContain("https://x.test/approve?request=t");
			expect(linkText(true)).toContain("They will be asked: Delete?");
			expect(linkText(true)).toContain("Do not open the link yourself.");
		});
	});

	describe("findPendingApproval and decideApproval", () => {
		it("record one answer from the user the link is for", async () => {
			const { store, token } = await stored();
			const lookup = { store, effects, key: "key", token, login: "octocat" };
			expect(await findPendingApproval(lookup)).toMatchObject({ ok: true, value: { claims: { id: "id-1" }, record } });
			expect(await decideApproval(lookup, "approved")).toEqual({ ok: true, value: { ...record, status: "approved" } });
			expect(await decideApproval(lookup, "declined")).toEqual({ ok: false, error: "answered" });
			const saved = await store.get(approvalKey(record));
			expect(saved?.status).toBe("approved");
		});

		it("refuse forged links, other users and replaced or expired approvals", async () => {
			const { store, token } = await stored();
			const lookup = { store, effects, key: "key", token, login: "octocat" };
			expect(await findPendingApproval({ ...lookup, token: "x.y" })).toEqual({ ok: false, error: "invalid" });
			expect(await findPendingApproval({ ...lookup, login: "mona" })).toEqual({ ok: false, error: "other_user" });
			await store.put(approvalKey(record), { ...record, id: "id-2" });
			expect(await findPendingApproval(lookup)).toEqual({ ok: false, error: "expired" });
			await store.put(approvalKey(record), { ...record, expires: 1000 });
			const almostExpired = await approvalToken(effects.hmac, "key", { ...record, expires: 2000 });
			expect(await findPendingApproval({ ...lookup, token: almostExpired })).toEqual({ ok: false, error: "expired" });
			await store.delete(approvalKey(record));
			expect(await decideApproval(lookup, "approved")).toEqual({ ok: false, error: "expired" });
		});
	});
}
