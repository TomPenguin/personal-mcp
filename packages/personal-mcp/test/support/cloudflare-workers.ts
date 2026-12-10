// Minimal stand-in for the `cloudflare:workers` module when tests run in Node.
/** Stand-in for the `WorkerEntrypoint` base class. The OAuth provider only checks whether a handler extends it. */
export function WorkerEntrypoint(): void {
	// Never constructed in Node: the handlers under test are plain objects.
}

/** Stand-in for the importable `env`. Tests may change it before creating a Worker. */
export const env: Record<string, unknown> = { ALLOWED_GITHUB_USERS: "octocat" };
