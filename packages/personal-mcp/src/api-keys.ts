import { isAllowedLogin } from "./allowlist.js";
import { type Effects } from "./effects.js";
import { base64Url } from "./github.js";
import { err, ok, type Result } from "./result.js";

/** Every personal API key starts with this prefix. */
export const API_KEY_PREFIX = "pmk_";

/** The client ID that tool calls with an API key are recorded and rate limited under: `apikey:<label>`. */
export const apiKeyClientId = (label: string): string => `apikey:${label}`;

const STORE_PREFIX = "personal-mcp:apikey:";
/** How long `lastUsedAt` may lag behind, so a busy key is not written on every request. */
const LAST_USED_RESOLUTION_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LABEL = /^[\w.-]{1,64}$/;

/** One personal API key. Holds a digest of the key, never the key itself. */
export interface ApiKeyRecord {
	/** Short identifier shown in lists and used to revoke the key. */
	readonly id: string;
	/** Unique name, for example `muse`. Tool calls with the key are recorded as client `apikey:<label>`. */
	readonly label: string;
	/** The GitHub account the key acts as. It must still be on the allowlist when the key is used. */
	readonly login: string;
	readonly createdAt: number;
	/** When the key stops working. Not set when it does not expire. */
	readonly expiresAt?: number;
	/** When the key was last used, to the nearest 5 minutes. Not set before its first use. */
	readonly lastUsedAt?: number;
}

/** Where API keys are kept: by digest, with the record also in the metadata so they can be listed. */
export interface ApiKeyStore {
	readonly get: (digest: string) => Promise<ApiKeyRecord | undefined>;
	readonly put: (digest: string, record: ApiKeyRecord) => Promise<void>;
	readonly delete: (digest: string) => Promise<void>;
	readonly list: () => Promise<readonly { readonly digest: string; readonly record: ApiKeyRecord }[]>;
}

const isRecord = (value: Partial<ApiKeyRecord> | null | undefined): value is ApiKeyRecord =>
	typeof value?.id === "string" &&
	typeof value.label === "string" &&
	typeof value.login === "string" &&
	typeof value.createdAt === "number" &&
	(value.expiresAt === undefined || typeof value.expiresAt === "number") &&
	(value.lastUsedAt === undefined || typeof value.lastUsedAt === "number");

/** Keeps API keys in a KV namespace. */
export function kvApiKeyStore(kv: KVNamespace): ApiKeyStore {
	const listFrom = async (cursor: string | undefined): Promise<readonly { readonly digest: string; readonly record: ApiKeyRecord }[]> => {
		const page = await kv.list<ApiKeyRecord>({ prefix: STORE_PREFIX, ...(cursor !== undefined && { cursor }) });
		const entries = page.keys
			.map((key) => ({ digest: key.name.slice(STORE_PREFIX.length), record: key.metadata }))
			.filter((entry): entry is { readonly digest: string; readonly record: ApiKeyRecord } => isRecord(entry.record));
		return page.list_complete ? entries : [...entries, ...(await listFrom(page.cursor))];
	};
	return {
		get: async (digest) => {
			const value = await kv.get<ApiKeyRecord>(`${STORE_PREFIX}${digest}`, "json");
			return isRecord(value) ? value : undefined;
		},
		put: (digest, record) => kv.put(`${STORE_PREFIX}${digest}`, JSON.stringify(record), { metadata: record }),
		delete: (digest) => kv.delete(`${STORE_PREFIX}${digest}`),
		list: () => listFrom(undefined),
	};
}

/** The API key store of an environment: the `OAUTH_KV` namespace, or `undefined` when it is missing. */
export const apiKeyStoreFor = (env: unknown): ApiKeyStore | undefined => {
	const kv = (env as { readonly OAUTH_KV?: KVNamespace } | null | undefined)?.OAUTH_KV;
	return kv ? kvApiKeyStore(kv) : undefined;
};

/** The digest an API key is stored under. */
export const apiKeyDigest = async (effects: Pick<Effects, "sha256">, key: string): Promise<string> =>
	base64Url(await effects.sha256(new TextEncoder().encode(key)));

/** What `createApiKey` needs. */
export interface ApiKeyRequest {
	readonly label: string;
	readonly login: string;
	/** Days until the key expires. Omit for a key that does not expire. */
	readonly expiresInDays?: number;
}

/**
 * Creates an API key for `login` and stores its digest. Returns the key, which is never shown again,
 * or why it was not created: an invalid label or a label that is already used.
 */
export async function createApiKey(
	store: ApiKeyStore,
	effects: Pick<Effects, "sha256" | "randomBytes" | "now">,
	request: ApiKeyRequest,
): Promise<Result<{ readonly key: string; readonly record: ApiKeyRecord }>> {
	if (!LABEL.test(request.label)) {
		return err("The label must be 1-64 letters, digits, `_`, `-` or `.`.");
	}
	const existing = await store.list();
	if (existing.some((entry) => entry.record.label === request.label)) {
		return err(`An API key labeled "${request.label}" already exists. Revoke it first or choose another label.`);
	}
	const key = `${API_KEY_PREFIX}${base64Url(effects.randomBytes(32))}`;
	const digest = await apiKeyDigest(effects, key);
	const now = effects.now();
	const record: ApiKeyRecord = {
		id: digest.slice(0, 12),
		label: request.label,
		login: request.login,
		createdAt: now,
		...(request.expiresInDays !== undefined && { expiresAt: now + request.expiresInDays * DAY_MS }),
	};
	await store.put(digest, record);
	return ok({ key, record });
}

/** Deletes the API key with this ID or label. Returns the deleted key, or why none was deleted. */
export async function revokeApiKey(store: ApiKeyStore, idOrLabel: string): Promise<Result<ApiKeyRecord>> {
	const entries = await store.list();
	const found = entries.find((entry) => entry.record.id === idOrLabel || entry.record.label === idOrLabel);
	if (!found) {
		return err(`No API key has the ID or label "${idOrLabel}".`);
	}
	await store.delete(found.digest);
	return ok(found.record);
}

/** Whether a request carries a personal API key as its bearer token. */
export const apiKeyOf = (request: Request): string | undefined => {
	const header = request.headers.get("Authorization") ?? "";
	const match = /^Bearer\s+(pmk_[\w-]+)$/i.exec(header.trim());
	return match?.[1];
};

/**
 * Returns the record of a valid API key: stored, unexpired and for an account still on the allowlist.
 * `touch` is called with the work that records when the key was last used, when that is due.
 */
export async function authenticateApiKey(
	store: ApiKeyStore,
	effects: Pick<Effects, "sha256" | "now">,
	options: { readonly key: string; readonly allowlist: readonly string[]; readonly touch: (work: Promise<void>) => void },
): Promise<ApiKeyRecord | undefined> {
	const digest = await apiKeyDigest(effects, options.key);
	const record = await store.get(digest);
	const now = effects.now();
	if (!record || (record.expiresAt !== undefined && record.expiresAt <= now) || !isAllowedLogin(record.login, options.allowlist)) {
		return undefined;
	}
	if (record.lastUsedAt === undefined || now - record.lastUsedAt >= LAST_USED_RESOLUTION_MS) {
		options.touch(store.put(digest, { ...record, lastUsedAt: now }));
	}
	return record;
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");
	const { memoryKv } = await import("../test/support/memory-kv.js");

	const effectsAt = (time: number) => ({ ...runtimeEffects, now: () => time });

	const withHeader = (value: string) => new Request("https://x.test/mcp", { headers: { Authorization: value } });

	describe("API keys", () => {
		it("are created once per label, shown once, stored as a digest and revoked by ID or label", async () => {
			const kv = memoryKv();
			const store = kvApiKeyStore(kv);
			const created = await createApiKey(store, effectsAt(1000), { label: "muse", login: "octocat", expiresInDays: 30 });
			if (!created.ok) return expect.unreachable(created.error);
			expect(created.value.key).toMatch(/^pmk_[\w-]{43}$/);
			expect(created.value.record).toMatchObject({ label: "muse", login: "octocat", createdAt: 1000, expiresAt: 1000 + 30 * DAY_MS });
			const stored = await kv.list({ prefix: "" });
			expect(JSON.stringify(stored)).not.toContain(created.value.key);
			expect(await createApiKey(store, effectsAt(1000), { label: "muse", login: "octocat" })).toMatchObject({ ok: false });
			expect(await createApiKey(store, effectsAt(1000), { label: "has space", login: "octocat" })).toMatchObject({ ok: false });
			const other = await createApiKey(store, effectsAt(1000), { label: "other", login: "octocat" });
			expect(other.ok && other.value.record.expiresAt).toBeUndefined();
			const listed = await store.list();
			expect(listed.map((entry) => entry.record.label).toSorted((a, b) => a.localeCompare(b))).toEqual(["muse", "other"]);
			expect(await revokeApiKey(store, "muse")).toMatchObject({ ok: true, value: { label: "muse" } });
			const otherId = other.ok ? other.value.record.id : "";
			expect(await revokeApiKey(store, otherId)).toMatchObject({ ok: true });
			expect(await revokeApiKey(store, "muse")).toMatchObject({ ok: false });
			expect(apiKeyStoreFor({})).toBeUndefined();
		});

		it("authenticate only stored, unexpired keys of allowed accounts, and record their use now and then", async () => {
			const store = kvApiKeyStore(memoryKv());
			const created = await createApiKey(store, effectsAt(1000), { label: "muse", login: "OctoCat", expiresInDays: 1 });
			const key = created.ok ? created.value.key : "";
			const touch = vi.fn((work: Promise<void>) => {
				void work;
			});
			const check = (options: { readonly at: number; readonly key?: string; readonly allowlist?: readonly string[] }) =>
				authenticateApiKey(store, effectsAt(options.at), { key: options.key ?? key, allowlist: options.allowlist ?? ["octocat"], touch });
			expect(await check({ at: 2000 })).toMatchObject({ label: "muse" });
			expect(touch).toHaveBeenCalledTimes(1);
			await touch.mock.calls[0]?.[0];
			expect(await check({ at: 3000 })).toMatchObject({ lastUsedAt: 2000 });
			expect(touch).toHaveBeenCalledTimes(1);
			expect(await check({ at: 2000, key: "pmk_unknown" })).toBeUndefined();
			expect(await check({ at: 2000, allowlist: ["mona"] })).toBeUndefined();
			expect(await check({ at: 1000 + DAY_MS })).toBeUndefined();
		});

		it("are read from the bearer token only when they look like API keys", () => {
			expect(apiKeyOf(withHeader("Bearer pmk_abc-_1"))).toBe("pmk_abc-_1");
			expect(apiKeyOf(withHeader("Bearer user:grant:secret"))).toBeUndefined();
			expect(apiKeyOf(new Request("https://x.test/mcp"))).toBeUndefined();
			expect(apiKeyClientId("muse")).toBe("apikey:muse");
		});
	});
}
