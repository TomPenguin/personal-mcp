// Minimal stand-in for the `cloudflare:workers` module when tests run in Node.
export class WorkerEntrypoint<Env = unknown> {
	constructor(
		readonly ctx: unknown,
		readonly env: Env,
	) {}
}
