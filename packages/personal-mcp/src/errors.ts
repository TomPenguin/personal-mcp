/** Thrown at startup when the configuration passed to `createPersonalMcp` is invalid. */
export class PersonalMcpConfigError extends Error {
	constructor(message: string) {
		super(`[personal-mcp] ${message}`);
		this.name = "PersonalMcpConfigError";
	}
}

/** Thrown at request time when a required secret or binding is missing. */
export class ServerMisconfiguredError extends Error {
	constructor(message: string) {
		super(`[personal-mcp] ${message}`);
		this.name = "ServerMisconfiguredError";
	}
}
