/** Fetches a URL. Matches the global `fetch` for the calls this package makes. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Writes messages, warnings and errors to the Worker's logs. */
export interface Logger {
	readonly info: (...data: readonly unknown[]) => void;
	readonly warn: (...data: readonly unknown[]) => void;
	readonly error: (...data: readonly unknown[]) => void;
}

/** Side effects the Worker performs, passed in so they can be replaced in tests. */
export interface Effects {
	/** Calls the GitHub API. */
	readonly fetch: Fetch;
	/** Returns cryptographically secure random bytes. */
	readonly randomBytes: (length: number) => Uint8Array;
	/** Returns the SHA-256 digest of `data`. */
	readonly sha256: (data: Uint8Array) => Promise<Uint8Array>;
	/** Returns the HMAC-SHA256 of `data` with `key`. */
	readonly hmac: (key: string, data: string) => Promise<Uint8Array>;
	/** Returns the current time in milliseconds. */
	readonly now: () => number;
	readonly log: Logger;
}

/** The real side effects of the Workers runtime. */
export const runtimeEffects: Effects = {
	/**
	 *
	 */
	fetch: (url, init) => fetch(url, init),
	/**
	 *
	 */
	randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
	/**
	 *
	 */
	sha256: async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
	/**
	 *
	 */
	hmac: async (key, data) => {
		const encoder = new TextEncoder();
		const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
			"sign",
		]);
		return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data)));
	},
	/**
	 *
	 */
	now: () => Date.now(),
	log: {
		/**
		 *
		 */
		info: (...data) => { console.info(...data); },
		/**
		 *
		 */
		warn: (...data) => { console.warn(...data); },
		/**
		 *
		 */
		error: (...data) => { console.error(...data); },
	},
};
