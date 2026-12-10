// Minimal stand-in for the `cloudflare:workers` module when tests run in Node.
export class WorkerEntrypoint<Env = unknown> {
	constructor(
		readonly ctx: unknown,
		readonly env: Env,
	) {}
}

/** Stand-in for the importable `env`. Tests may change it before creating a Worker. */
export const env: Record<string, unknown> = { ALLOWED_GITHUB_USERS: "octocat" };
