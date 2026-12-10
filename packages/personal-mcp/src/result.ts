/** The outcome of a check that can fail, returned as a value instead of thrown. */
export type Result<T, E = string> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** Wraps the value of a check that succeeded. */
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

/** Wraps the reason a check failed. */
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
