/**
 * Environment-specific pieces the core OAuth flow depends on.
 * The Cloudflare adapter implements them with KV and Worker secrets.
 */

/** Short-lived key-value storage for OAuth state. */
export interface StateStore {
	put(key: string, value: string, ttlSeconds: number): Promise<void>;
	get(key: string): Promise<string | null>;
	delete(key: string): Promise<void>;
}

/** Secrets the OAuth flow needs. */
export interface AuthSecrets {
	githubClientId: string;
	githubClientSecret: string;
	/** Key used to sign cookies and form state. At least 32 characters. */
	cookieEncryptionKey: string;
}
