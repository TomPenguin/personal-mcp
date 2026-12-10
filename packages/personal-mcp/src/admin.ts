import { z } from "zod";
import { type ApiKeyRecord, type ApiKeyStore, createApiKey, revokeApiKey } from "./api-keys.js";
import { CALL_OUTCOMES, type CallLog } from "./calls.js";
import { type Effects } from "./effects.js";
import { type ClientDirectory } from "./clients.js";
import { type RateLimitSettings } from "./rate-limit.js";
import { type AnyToolDefinition, defineTool } from "./tool.js";

/** Path of the admin MCP endpoint, which serves only the built-in admin tools. */
export const ADMIN_MCP_PATH = "/mcp/admin";

/** What the admin tools read and change. */
export interface AdminSources {
	readonly clients: ClientDirectory;
	readonly calls: CallLog;
	readonly rateLimit: {
		readonly settings: RateLimitSettings;
		/** Whether the Rate Limiting binding exists, so the limit is applied. */
		readonly enforced: boolean;
	};
	/** The OAuth client ID of the MCP client calling the admin tools. */
	readonly currentClientId: string | undefined;
	/** Where personal API keys are kept, when they are enabled. Without it, the API key tools are not served. */
	readonly apiKeys?: {
		readonly store: ApiKeyStore;
		readonly effects: Pick<Effects, "sha256" | "randomBytes" | "now">;
	};
}

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

const clientUserKey = (call: { readonly clientId: string; readonly login: string }) => `${call.clientId}\0${call.login}`;

/** Rate limit settings and the calls refused by the limit in the last hour, by client. */
export async function rateLimitStatus(sources: AdminSources) {
	const refused = await sources.calls.recent({ outcome: "rate_limited", sinceMinutes: 60, limit: 500 });
	const byClient = [...new Set(refused.map((call) => clientUserKey(call)))].map((key) => {
		const calls = refused.filter((call) => clientUserKey(call) === key);
		return {
			clientId: calls[0]?.clientId,
			login: calls[0]?.login,
			refusedCalls: calls.length,
			lastRefusedAt: iso(calls[0]?.at),
		};
	});
	return {
		limit: sources.rateLimit.settings.limit,
		periodSeconds: sources.rateLimit.settings.period,
		appliesTo: "each MCP client and user",
		enforced: sources.rateLimit.enforced,
		callLogEnabled: sources.calls.enabled,
		refusedInLastHour: refused.length,
		byClient,
	};
}

/** The built-in admin tools. Served only at `ADMIN_MCP_PATH`, never with your own tools. */
export function adminTools(sources: AdminSources): readonly AnyToolDefinition<unknown>[] {
	const listClients = defineTool<undefined, unknown>({
		name: "list_clients",
		title: "List connected clients",
		description: "Lists the MCP clients registered with this server and which users approved each one.",
		effect: "read",
		annotations: { openWorldHint: false },
		run: async () => {
			const clients = await sources.clients.list();
			return clients.map((client) => ({
				clientId: client.clientId,
				name: client.name,
				registeredAt: iso(client.registeredAt),
				redirectUris: client.redirectUris,
				approvedBy: client.grants.map((grant) => ({ login: grant.login, approvedAt: iso(grant.createdAt) })),
				current: client.clientId === sources.currentClientId,
			}));
		},
	});

	const recentToolCalls = defineTool({
		name: "recent_tool_calls",
		title: "Recent tool calls",
		description:
			"Lists recent tool calls, newest first: time, user, client, tool, effect, outcome and duration. Inputs and outputs are not recorded.",
		effect: "read",
		annotations: { openWorldHint: false },
		input: z.object({
			tool: z.string().optional().describe("Only calls of this tool"),
			effect: z.enum(["read", "write", "destructive"]).optional().describe("Only tools with this effect"),
			outcome: z.enum(CALL_OUTCOMES).optional().describe("Only calls with this outcome"),
			client_id: z.string().optional().describe("Only calls from this client"),
			since_minutes: z.number().int().min(1).max(43_200).optional().describe("Only calls from the last this many minutes. Default: 1440"),
			limit: z.number().int().min(1).max(500).optional().describe("The most calls to return. Default: 50"),
		}),
		run: async (input) => {
			const calls = await sources.calls.recent({
				tool: input.tool,
				effect: input.effect,
				outcome: input.outcome,
				clientId: input.client_id,
				sinceMinutes: input.since_minutes,
				limit: input.limit,
			});
			return {
				callLogEnabled: sources.calls.enabled,
				calls: calls.map((call) => ({ ...call, at: iso(call.at) })),
			};
		},
	});

	const rateLimit = defineTool<undefined, unknown>({
		name: "rate_limit_status",
		title: "Rate limit status",
		description: "Shows the tool call rate limit and which clients reached it in the last hour.",
		effect: "read",
		annotations: { openWorldHint: false },
		run: () => rateLimitStatus(sources),
	});

	const revokeClient = defineTool({
		name: "revoke_client",
		title: "Revoke a client",
		description:
			"Disconnects one MCP client: revokes all its tokens and deletes its registration. It must sign in and be approved again to reconnect. The client making this call cannot revoke itself.",
		effect: "destructive",
		annotations: { idempotentHint: true, openWorldHint: false },
		input: z.object({ client_id: z.string().min(1).describe("The client ID from list_clients") }),
		confirm: ({ client_id: clientId }) =>
			`Disconnect the MCP client ${clientId}? Its tokens stop working, and it must sign in and be approved again to reconnect.`,
		run: async ({ client_id: clientId }) => {
			if (clientId === sources.currentClientId) {
				return {
					isError: true,
					content: [{ type: "text", text: "This is the client you are using now. Revoke it from another client." }],
				};
			}
			const result = await sources.clients.revoke(clientId);
			return result.ok
				? `Revoked client ${clientId} and ${result.value.revokedGrants} grant(s). Its tokens no longer work.`
				: { isError: true, content: [{ type: "text", text: result.error }] };
		},
	});

	return [listClients, recentToolCalls, rateLimit, revokeClient, ...(sources.apiKeys ? apiKeyTools(sources.apiKeys) : [])];
}

const describeKey = (record: ApiKeyRecord) => ({
	id: record.id,
	label: record.label,
	login: record.login,
	clientId: `apikey:${record.label}`,
	createdAt: iso(record.createdAt),
	expiresAt: iso(record.expiresAt) ?? "never",
	lastUsedAt: iso(record.lastUsedAt) ?? "never",
});

/** The tools that create, list and revoke personal API keys. */
function apiKeyTools(keys: NonNullable<AdminSources["apiKeys"]>): readonly AnyToolDefinition<unknown>[] {
	const create = defineTool({
		name: "create_api_key",
		title: "Create an API key",
		description:
			"Creates a personal API key for the signed-in account, for MCP clients that cannot sign in with OAuth. The key is shown only in this result. It is sent as `Authorization: Bearer <key>` to /mcp, never to /mcp/admin. Anyone with the key can use every tool as this account until it is revoked or expires. Tool calls that need approval always ask for it in the browser.",
		effect: "write",
		annotations: { openWorldHint: false },
		input: z.object({
			label: z.string().describe("Unique name for the key, for example muse: 1-64 letters, digits, _, - or ."),
			expires_in_days: z.number().int().min(1).max(365).optional().describe("Days until the key stops working. Default: never"),
		}),
		confirm: ({ label }, { user }) =>
			`Create an API key labeled ${label} for ${user.login}? Anyone who has it can use every tool as ${user.login} until it is revoked or expires.`,
		run: async ({ label, expires_in_days: expiresInDays }, { user }) => {
			const created = await createApiKey(keys.store, keys.effects, { label, login: user.login, ...(expiresInDays !== undefined && { expiresInDays }) });
			return created.ok
				? {
						key: created.value.key,
						note: "Store this key now. It is not shown again. Send it as the header `Authorization: Bearer <key>` to the /mcp endpoint.",
						...describeKey(created.value.record),
					}
				: { isError: true, content: [{ type: "text", text: created.error }] };
		},
	});

	const list = defineTool<undefined, unknown>({
		name: "list_api_keys",
		title: "List API keys",
		description: "Lists the personal API keys: ID, label, account, creation, expiry and last use. The keys themselves are never shown.",
		effect: "read",
		annotations: { openWorldHint: false },
		run: async () => {
			const entries = await keys.store.list();
			return entries.map((entry) => describeKey(entry.record));
		},
	});

	const revoke = defineTool({
		name: "revoke_api_key",
		title: "Revoke an API key",
		description: "Deletes one personal API key by ID or label. It stops working at once.",
		effect: "destructive",
		annotations: { idempotentHint: true, openWorldHint: false },
		input: z.object({ key: z.string().min(1).describe("The ID or label from list_api_keys") }),
		confirm: ({ key }) => `Revoke the API key ${key}? Clients using it stop working at once.`,
		run: async ({ key }) => {
			const revoked = await revokeApiKey(keys.store, key);
			return revoked.ok
				? `Revoked the API key ${revoked.value.label} (${revoked.value.id}).`
				: { isError: true, content: [{ type: "text", text: revoked.error }] };
		},
	});

	return [create, list, revoke];
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;
	const { callTool, confirmationMessage, listTool, resultText } = await import("./testing.js");
	const { toolAnnotations } = await import("./tool.js");

	const setup = () => {
		const revoke = vi.fn<ClientDirectory["revoke"]>((clientId) =>
			Promise.resolve(clientId === "other" ? { ok: true, value: { revokedGrants: 1 } } : { ok: false, error: "No client" }),
		);
		const refusedCalls: Awaited<ReturnType<CallLog["recent"]>> = [
			{ at: 2000, login: "octocat", clientId: "other", tool: "t", effect: "read", outcome: "rate_limited", durationMs: 0 },
			{ at: 1000, login: "octocat", clientId: "other", tool: "t", effect: "read", outcome: "rate_limited", durationMs: 0 },
		];
		const sources: AdminSources = {
			clients: {
				list: () =>
					Promise.resolve([
						{ clientId: "me", name: "Admin client", registeredAt: 0, redirectUris: [], grants: [{ login: "octocat", createdAt: 0 }] },
						{ clientId: "other", name: undefined, registeredAt: undefined, redirectUris: ["https://x/cb"], grants: [] },
					]),
				revoke,
			},
			calls: {
				enabled: true,
				record: () => Promise.resolve(),
				recent: (filter) =>
					Promise.resolve(
						filter.outcome === "rate_limited"
							? refusedCalls
							: [{ at: 0, login: "octocat", clientId: "me", tool: String(filter.tool), effect: "write", outcome: "ok", durationMs: 4 }],
					),
			},
			rateLimit: { settings: { limit: 60, period: 60 }, enforced: true },
			currentClientId: "me",
		};
		const tools = new Map(adminTools(sources).map((tool) => [tool.name, tool]));
		const call = async (name: string, input?: unknown) => {
			const tool = tools.get(name);
			if (!tool) {
				throw new Error(name);
			}
			return callTool(tool, input, { confirm: "accept" });
		};
		const revoked = () => revoke.mock.calls.map(([clientId]) => clientId);
		const json = async (name: string, input?: unknown): Promise<unknown> => JSON.parse(resultText(await call(name, input))) as unknown;
		return { tools, call, json, revoked };
	};

	describe("adminTools", () => {
		it("marks every tool read-only except revoke_client, which is destructive", () => {
			const { tools } = setup();
			const annotations = Object.fromEntries(Array.from(tools.values(), (tool) => [tool.name, toolAnnotations(tool)]));
			expect(annotations).toEqual({
				list_clients: { title: "List connected clients", openWorldHint: false, readOnlyHint: true, destructiveHint: false },
				recent_tool_calls: { title: "Recent tool calls", openWorldHint: false, readOnlyHint: true, destructiveHint: false },
				rate_limit_status: { title: "Rate limit status", openWorldHint: false, readOnlyHint: true, destructiveHint: false },
				revoke_client: { title: "Revoke a client", idempotentHint: true, openWorldHint: false, readOnlyHint: false, destructiveHint: true },
			});
		});

		it("asks a person to approve revoke_client, naming the client", async () => {
			const { tools } = setup();
			const revokeClient = tools.get("revoke_client");
			expect(Array.from(tools.values(), (tool) => [tool.name, listTool(tool).confirm])).toEqual([
				["list_clients", false],
				["recent_tool_calls", false],
				["rate_limit_status", false],
				["revoke_client", true],
			]);
			expect(revokeClient && (await confirmationMessage(revokeClient, { client_id: "other" }))).toBe(
				"Disconnect the MCP client other? Its tokens stop working, and it must sign in and be approved again to reconnect.",
			);
		});

		it("lists clients and marks the current one", async () => {
			const clients = await setup().json("list_clients");
			expect(clients).toEqual([
				{
					clientId: "me",
					name: "Admin client",
					registeredAt: "1970-01-01T00:00:00.000Z",
					redirectUris: [],
					approvedBy: [{ login: "octocat", approvedAt: "1970-01-01T00:00:00.000Z" }],
					current: true,
				},
				{ clientId: "other", redirectUris: ["https://x/cb"], approvedBy: [], current: false },
			]);
		});

		it("passes the filters to the call log", async () => {
			const result = (await setup().json("recent_tool_calls", { tool: "search", limit: 5 })) as { readonly calls: readonly unknown[] };
			expect(result.calls[0]).toMatchObject({ tool: "search", at: "1970-01-01T00:00:00.000Z", durationMs: 4 });
		});

		it("shows the rate limit and refused calls by client", async () => {
			const status = await setup().json("rate_limit_status");
			expect(status).toEqual({
				limit: 60,
				periodSeconds: 60,
				appliesTo: "each MCP client and user",
				enforced: true,
				callLogEnabled: true,
				refusedInLastHour: 2,
				byClient: [{ clientId: "other", login: "octocat", refusedCalls: 2, lastRefusedAt: "1970-01-01T00:00:02.000Z" }],
			});
		});

		it("revokes another client", async () => {
			const { call, revoked } = setup();
			expect(resultText(await call("revoke_client", { client_id: "other" }))).toBe(
				"Revoked client other and 1 grant(s). Its tokens no longer work.",
			);
			expect(revoked()).toEqual(["other"]);
		});

		it("refuses to revoke the calling client or an unknown one", async () => {
			const { call, revoked } = setup();
			const self = await call("revoke_client", { client_id: "me" });
			expect(self.isError).toBe(true);
			expect(resultText(self)).toContain("client you are using now");
			const unknown = await call("revoke_client", { client_id: "nope" });
			expect(unknown.isError).toBe(true);
			expect(revoked()).toEqual(["nope"]);
		});
	});
}
