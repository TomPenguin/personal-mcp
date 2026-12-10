interface Entry {
	readonly value: string;
	readonly expiresAt: number | undefined;
	readonly metadata: unknown;
}

interface PutOptions {
	readonly expirationTtl?: number;
	readonly expiration?: number;
	readonly metadata?: unknown;
}

/** When an entry stored now with these options expires, in milliseconds since the epoch. */
const expiryOf = (options: PutOptions | undefined, now: number): number | undefined => {
	if (options?.expirationTtl) return now + options.expirationTtl * 1000;
	if (options?.expiration) return options.expiration * 1000;
	return undefined;
};

/** In-memory KV namespace with the subset of the API the OAuth provider uses. */
export function memoryKv(): KVNamespace {
	const store = new Map<string, Entry>();
	const write = (key: string, entry: Entry | undefined) =>
		// eslint-disable-next-line functional/immutable-data -- the fake keeps its entries between calls, like the KV namespace it stands in for
		entry === undefined ? store.delete(key) : store.set(key, entry);
	const live = (key: string): Entry | undefined => {
		const entry = store.get(key);
		if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
			write(key, undefined);
			return undefined;
		}
		return entry;
	};
	const kv = {
		get: (key: string, options?: string | { type?: string }): Promise<unknown> => {
			const entry = live(key);
			// eslint-disable-next-line unicorn/no-null -- KVNamespace.get resolves to null for a missing key, and the OAuth provider checks for null
			if (!entry) return Promise.resolve(null);
			const type = typeof options === "string" ? options : options?.type;
			return Promise.resolve(type === "json" ? (JSON.parse(entry.value) as unknown) : entry.value);
		},
		put: (key: string, value: string, options?: PutOptions): Promise<void> => {
			write(key, { value, expiresAt: expiryOf(options, Date.now()), metadata: options?.metadata });
			return Promise.resolve();
		},
		delete: (key: string): Promise<void> => {
			write(key, undefined);
			return Promise.resolve();
		},
		list: (options?: { prefix?: string; limit?: number; cursor?: string }) => {
			const prefix = options?.prefix ?? "";
			const keys = [...store]
				.filter(([key]) => key.startsWith(prefix) && live(key) !== undefined)
				.map(([name, entry]) => ({ name, metadata: entry.metadata }))
				.toSorted((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
			return Promise.resolve({ keys, list_complete: true });
		},
	};
	return kv as unknown as KVNamespace;
}
