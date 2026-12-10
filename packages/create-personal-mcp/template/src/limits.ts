/**
 * Tool calls allowed per MCP client and user: `limit` calls every `period` seconds (10 or 60).
 * Used by cloudflare.config.ts, which applies it, and by the server, which reports it.
 */
export const TOOL_CALL_LIMIT = { limit: 60, period: 60 } as const;
