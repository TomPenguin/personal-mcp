/**
 * Tool calls allowed per MCP client and user: `limit` calls every `period` seconds (10 or 60).
 * The server reports it to the admin tools. Use the same values for TOOL_CALL_LIMITER in cloudflare.config.ts.
 */
export const TOOL_CALL_LIMIT = { limit: 60, period: 60 } as const;
