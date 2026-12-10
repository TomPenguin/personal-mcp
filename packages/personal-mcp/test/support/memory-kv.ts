/** In-memory KV namespace with the subset of the API the OAuth provider uses. */
export function memoryKv(): KVNamespace {
	const store = new Map<string, { value: string; expiresAt?: number; metadata?: unknown }>();
	const live = (key: string) => {
		const entry = store.get(key);
		if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
			store.delete(key);
			return undefined;
		}
		return entry;
	};
	const kv = {
		async get(key: string, options?: string | { type?: string }) {
			const entry = live(key);
			if (!entry) return null;
			const type = typeof options === "string" ? options : options?.type;
			return type === "json" ? JSON.parse(entry.value) : entry.value;
		},
		async put(key: string, value: string, options?: { expirationTtl?: number; expiration?: number; metadata?: unknown }) {
			const expiresAt = options?.expirationTtl
				? Date.now() + options.expirationTtl * 1000
				: options?.expiration
					? options.expiration * 1000
					: undefined;
			store.set(key, { value, expiresAt, metadata: options?.metadata });
		},
		async delete(key: string) {
			store.delete(key);
		},
		async list(options?: { prefix?: string; limit?: number; cursor?: string }) {
			const keys = [...store.keys()]
				.filter((key) => live(key) && key.startsWith(options?.prefix ?? ""))
				.sort()
				.map((name) => ({ name, metadata: store.get(name)?.metadata }));
			return { keys, list_complete: true, cacheStatus: null };
		},
	};
	return kv as unknown as KVNamespace;
}
