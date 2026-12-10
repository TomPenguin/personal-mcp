const CONFIG_ERROR = "PersonalMcpConfigError";

/** The error `createPersonalMcp` throws when the configuration is invalid. */
export type PersonalMcpConfigError = Error & { readonly name: typeof CONFIG_ERROR };

/** Creates the error `createPersonalMcp` throws when the configuration is invalid. */
export function configError(message: string): PersonalMcpConfigError {
	return Object.assign(new Error(`[personal-mcp] ${message}`), { name: CONFIG_ERROR } as const);
}

/** Returns true for the error `createPersonalMcp` throws when the configuration is invalid. */
export function isPersonalMcpConfigError(error: unknown): error is PersonalMcpConfigError {
	return error instanceof Error && error.name === CONFIG_ERROR;
}
