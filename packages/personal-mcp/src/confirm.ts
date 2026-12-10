import {
	type CallToolResult,
	type ElicitRequestFormParams,
	inputRequired,
	inputResponse,
	type InputRequiredResult,
} from "@modelcontextprotocol/server";
import {
	type ApprovalClaims,
	APPROVAL_LINK_LIFETIME_MS,
	approvalKey,
	approvalLinkResult,
	type ApprovalRecord,
	type ApprovalStore,
	approvalToken,
	approvalUrl,
} from "./approval.js";
import { type Effects } from "./effects.js";
import { base64Url } from "./github.js";
import { signValue, verifyValue } from "./signing.js";
import {
	type AnyToolDefinition,
	type ConfirmationCheck,
	type ConfirmationOutcome,
	type ConfirmCall,
	requiresConfirmation,
	type ToolContext,
	type ToolEffect,
} from "./tool.js";

/** The key of the approval question in the input requests sent to the client. */
export const CONFIRMATION_KEY = "confirm";

/** How long a person's answer to an approval question is accepted. */
export const APPROVAL_LIFETIME_MS = 10 * 60 * 1000;

/** The form the person answers: one checkbox that must be ticked to let the tool run. */
export const APPROVAL_SCHEMA: ElicitRequestFormParams["requestedSchema"] = {
	type: "object",
	properties: {
		approve: { type: "boolean", title: "Approve", description: "Let the tool run now.", default: false },
	},
	required: ["approve"],
};

/** Where approval links are kept and where they point, for clients that cannot ask the person. */
export interface LinkApprovalSettings {
	readonly store: ApprovalStore;
	/** The origin of the approval page, for example `https://mcp.example.com`. */
	readonly origin: string;
	/** The MCP client making the request. */
	readonly clientId: string;
}

/** What the approval step needs: the key that signs approval requests, and the side effects it uses. */
export interface ConfirmationSettings {
	readonly key: string;
	readonly effects: Pick<Effects, "hmac" | "sha256" | "now" | "randomBytes">;
	/** Approval links for clients that cannot ask the person. Without them, such clients are refused. */
	readonly links?: LinkApprovalSettings;
	/**
	 * Use approval links even when the client can ask the person, because the client might answer
	 * the question itself, as clients with an API key can. Without `links`, such calls are refused.
	 */
	readonly linksOnly?: boolean;
}


/** Whether the client declared that it can show a form to the person (MCP form elicitation). */
export function canAskWithForm(capabilities: unknown): boolean {
	const elicitation = (capabilities as { readonly elicitation?: unknown } | null | undefined)?.elicitation;
	if (typeof elicitation !== "object" || elicitation === null) {
		return false;
	}
	const modes = elicitation as { readonly form?: unknown; readonly url?: unknown };
	return modes.form !== undefined || modes.url === undefined;
}

const toolLabel = (tool: { readonly name: string; readonly title?: string }) =>
	tool.title === undefined ? `"${tool.name}"` : `"${tool.title}" (${tool.name})`;

/** The text shown to the person when a tool sets `confirm: true` or relies on the default. */
export function defaultConfirmationText(tool: { readonly name: string; readonly title?: string; readonly effect: ToolEffect }): string {
	const ask = `Allow the tool ${toolLabel(tool)} to run?`;
	return tool.effect === "destructive" ? `${ask} It cannot be undone.` : ask;
}

/** The text shown to the person for this call: the tool's `confirm` function, or the default text. */
export async function confirmationText<Env>(tool: AnyToolDefinition<Env>, input: unknown, context: ToolContext<Env>): Promise<string> {
	return typeof tool.confirm === "function" ? await tool.confirm(input, context) : defaultConfirmationText(tool);
}

const textResult = (text: string, isError: boolean): CallToolResult => ({
	...(isError && { isError: true }),
	content: [{ type: "text", text }],
});

/** The result when the client cannot ask the person and the server cannot offer an approval link. */
export const unsupportedResult = (tool: { readonly name: string }): CallToolResult =>
	textResult(
		`The tool "${tool.name}" was not run. It runs only after a person approves it, and this MCP client cannot ask for approval (it does not support MCP elicitation). Nothing was changed.`,
		true,
	);

/** The result when the person declines or cancels. */
export const declinedResult = (tool: { readonly name: string }): CallToolResult =>
	textResult(
		`The tool "${tool.name}" was not run: the person did not approve it. Nothing was changed. Do not call it again unless the person asks.`,
		false,
	);

/** The result when an approval is invalid, expired or for other input. */
export const invalidApprovalResult = (tool: { readonly name: string }): CallToolResult =>
	textResult(
		`The tool "${tool.name}" was not run: the approval expired or does not match this call. Nothing was changed. Call the tool again to ask for approval.`,
		true,
	);

const stop = (reply: CallToolResult | InputRequiredResult, outcome: ConfirmationOutcome): ConfirmationCheck => ({
	ok: false,
	reply,
	outcome,
});

/** A digest of the input, so an approval holds only for the input the person saw. */
const digestOf = async (effects: ConfirmationSettings["effects"], input: unknown): Promise<string> => {
	const bytes = new TextEncoder().encode(input === undefined ? "" : JSON.stringify(input));
	return base64Url(await effects.sha256(bytes));
};

const parseClaims = (value: string): Partial<ApprovalClaims & { readonly expires: number }> | undefined => {
	try {
		return JSON.parse(value) as Partial<ApprovalClaims & { readonly expires: number }> | undefined;
	} catch {
		return undefined;
	}
};

/** Whether `state` is an unexpired approval request that this server signed for `claims`. */
async function isValidState(settings: ConfirmationSettings, state: unknown, claims: ApprovalClaims): Promise<boolean> {
	if (typeof state !== "string") {
		return false;
	}
	const value = await verifyValue(settings.effects.hmac, settings.key, state);
	const signed = value === undefined ? undefined : parseClaims(value);
	return (
		signed?.tool === claims.tool &&
		signed.login === claims.login &&
		signed.digest === claims.digest &&
		typeof signed.expires === "number" &&
		signed.expires > settings.effects.now()
	);
}

/** The input request that asks the person to approve this call. */
async function askForApproval<Env>(
	settings: ConfirmationSettings,
	call: { readonly tool: AnyToolDefinition<Env>; readonly input: unknown; readonly context: ToolContext<Env> },
	claims: ApprovalClaims,
): Promise<InputRequiredResult> {
	const message = await confirmationText(call.tool, call.input, call.context);
	const state = await signValue(
		settings.effects.hmac,
		settings.key,
		JSON.stringify({ ...claims, expires: settings.effects.now() + APPROVAL_LIFETIME_MS }),
	);
	return inputRequired({
		inputRequests: { [CONFIRMATION_KEY]: inputRequired.elicit({ message, requestedSchema: APPROVAL_SCHEMA }) },
		requestState: state,
	});
}

interface PendingCall<Env> {
	readonly tool: AnyToolDefinition<Env>;
	readonly input: unknown;
	readonly context: ToolContext<Env>;
	readonly claims: ApprovalClaims;
}

/** The reply that hands an approval link to the model. */
async function linkReply(
	settings: ConfirmationSettings,
	links: LinkApprovalSettings,
	link: { readonly tool: { readonly name: string }; readonly record: ApprovalRecord; readonly isNew: boolean },
): Promise<CallToolResult> {
	const token = await approvalToken(settings.effects.hmac, settings.key, link.record);
	return approvalLinkResult(link.tool, { url: approvalUrl(links.origin, token), message: link.record.message, isNew: link.isNew });
}

/** Issues a new approval link for a call and stores it until the person answers. */
async function issueLink<Env>(settings: ConfirmationSettings, links: LinkApprovalSettings, call: PendingCall<Env>): Promise<ConfirmationCheck> {
	const record: ApprovalRecord = {
		...call.claims,
		id: base64Url(settings.effects.randomBytes(16)),
		effect: call.tool.effect,
		clientId: links.clientId,
		message: await confirmationText(call.tool, call.input, call.context),
		status: "pending",
		expires: settings.effects.now() + APPROVAL_LINK_LIFETIME_MS,
	};
	await links.store.put(approvalKey(record), record);
	return stop(await linkReply(settings, links, { tool: call.tool, record, isNew: true }), "approval_link_issued");
}

/**
 * The approval step for clients that cannot ask the person: the first call returns an approval link,
 * and the same call runs once after the person approved it on the approval page.
 */
async function approveByLink<Env>(settings: ConfirmationSettings, links: LinkApprovalSettings, call: PendingCall<Env>): Promise<ConfirmationCheck> {
	const key = approvalKey(call.claims);
	const saved = await links.store.get(key);
	const record = saved !== undefined && saved.expires > settings.effects.now() ? saved : undefined;
	if (record === undefined) {
		return issueLink(settings, links, call);
	}
	if (record.status === "pending") {
		return stop(await linkReply(settings, links, { tool: call.tool, record, isNew: false }), "approval_pending");
	}
	await links.store.delete(key);
	return record.status === "approved" ? { ok: true } : stop(declinedResult(call.tool), "declined");
}

/**
 * Builds the approval step for tool calls.
 *
 * Tools that do not require approval run at once. For the others, the first call returns a request
 * for the person's approval (MCP multi-round-trip elicitation) and the tool does not run. The client
 * shows the question, then repeats the call with the answer. The tool runs only when the person
 * accepted and ticked "Approve", and the answer belongs to an unexpired request that this server
 * signed for the same tool, user and input.
 *
 * Clients that cannot ask the person get an approval link instead (see `settings.links`). The person
 * opens it in their browser, signs in with the same GitHub account and approves or declines. The same
 * call, with the same input, then runs once. Without `settings.links`, such clients are refused.
 */
export function confirmCalls<Env>(settings: ConfirmationSettings): ConfirmCall<Env> {
	return async (tool, input, context, request) => {
		if (!requiresConfirmation(tool)) {
			return { ok: true };
		}
		const claims = { tool: tool.name, login: context.user.login, digest: await digestOf(settings.effects, input) };
		if (settings.linksOnly === true || !canAskWithForm(request.capabilities)) {
			return settings.links
				? approveByLink(settings, settings.links, { tool, input, context, claims })
				: stop(unsupportedResult(tool), "unsupported");
		}
		const answer = inputResponse(request.responses, CONFIRMATION_KEY);
		if (answer.kind !== "elicit") {
			return stop(await askForApproval(settings, { tool, input, context }, claims), "confirmation_requested");
		}
		if (answer.action !== "accept" || answer.content?.approve !== true) {
			return stop(declinedResult(tool), "declined");
		}
		return (await isValidState(settings, request.state, claims)) ? { ok: true } : stop(invalidApprovalResult(tool), "declined");
	};
}

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it, vi } = import.meta.vitest;
	const { runtimeEffects } = await import("./effects.js");
	const { createMcpHandler } = await import("agents/mcp/server");
	const { z } = await import("zod");
	const { buildServer, defineTool } = await import("./tool.js");
	const { decideApproval, memoryApprovalStore } = await import("./approval.js");

	const effectsAt = (time: number): ConfirmationSettings["effects"] => ({ ...runtimeEffects, now: () => time });
	const settings: ConfirmationSettings = { key: "test-signing-key", effects: effectsAt(1000) };
	const context: ToolContext<unknown> = {
		user: { login: "octocat", name: "The Octocat" },
		env: {},
		link: (path) => Promise.resolve(path),
	};
	const elicitation = { elicitation: {} };
	const approve = { action: "accept", content: { approve: true } };

	const noteRemoval = defineTool({
		name: "delete_note",
		title: "Delete a note",
		description: "Deletes a note.",
		effect: "destructive",
		input: z.object({ id: z.string() }),
		confirm: ({ id }, { user }) => `Delete note ${id} of ${user.login}? This cannot be undone.`,
		run: ({ id }) => `Deleted ${id}`,
	});
	const tool = noteRemoval as unknown as AnyToolDefinition<unknown>;

	const check = (request: Partial<Parameters<ConfirmCall<unknown>>[3]>, options: { readonly input?: unknown; readonly at?: number } = {}) =>
		confirmCalls<unknown>({ ...settings, effects: effectsAt(options.at ?? 1000) })(tool, options.input ?? { id: "n1" }, context, {
			capabilities: elicitation,
			responses: undefined,
			state: undefined,
			...request,
		});

	/** Asks for approval of `delete_note` and returns the request state the client must send back. */
	const askedState = async () => {
		const asked = await check({});
		return asked.ok ? undefined : (asked.reply as InputRequiredResult).requestState;
	};

	describe("requiresConfirmation", () => {
		it.each([
			["read", undefined, false],
			["write", undefined, false],
			["destructive", undefined, true],
			["destructive", false, false],
			["write", true, true],
			["read", () => "Sure?", true],
		] as const)("is %s with confirm %s: %s", (effect, confirm, expected) => {
			expect(requiresConfirmation({ effect, confirm })).toBe(expected);
		});
	});

	describe("canAskWithForm", () => {
		it.each([
			[undefined, false],
			[{}, false],
			[{ elicitation: true }, false],
			[{ elicitation: {} }, true],
			[{ elicitation: { form: {} } }, true],
			[{ elicitation: { form: {}, url: {} } }, true],
			[{ elicitation: { url: {} } }, false],
		])("reads %j as %s", (capabilities, expected) => {
			expect(canAskWithForm(capabilities)).toBe(expected);
		});
	});

	describe("confirmationText", () => {
		it("uses the tool's text or a default that names the tool", async () => {
			expect(await confirmationText(tool, { id: "n1" }, context)).toBe("Delete note n1 of octocat? This cannot be undone.");
			expect(defaultConfirmationText({ name: "send_mail", effect: "destructive" })).toBe(
				'Allow the tool "send_mail" to run? It cannot be undone.',
			);
			expect(defaultConfirmationText({ name: "add_tag", title: "Add a tag", effect: "write" })).toBe(
				'Allow the tool "Add a tag" (add_tag) to run?',
			);
		});
	});

	describe("confirmCalls", () => {
		it("lets tools that need no approval run without asking", async () => {
			const read = defineTool({ name: "r", description: "r", effect: "read", run: () => "x" });
			const result = await confirmCalls<unknown>(settings)(read, undefined, context, {
				capabilities: undefined,
				responses: undefined,
				state: undefined,
			});
			expect(result).toEqual({ ok: true });
		});

		it("refuses when the client cannot ask the person", async () => {
			const results = await Promise.all([undefined, {}, { elicitation: { url: {} } }].map((capabilities) => check({ capabilities })));
			expect(results).toEqual(results.map(() => ({ ok: false, reply: unsupportedResult(tool), outcome: "unsupported" })));
			expect((unsupportedResult(tool).content[0] as { text: string }).text).toMatch(/^The tool "delete_note" was not run\./);
		});

		it("asks the person with the tool's text and a signed request state", async () => {
			const result = await check({});
			expect(result).toMatchObject({ ok: false, outcome: "confirmation_requested" });
			const reply = (result as { reply: InputRequiredResult }).reply;
			expect(reply.inputRequests).toEqual({
				confirm: {
					method: "elicitation/create",
					params: { mode: "form", message: "Delete note n1 of octocat? This cannot be undone.", requestedSchema: APPROVAL_SCHEMA },
				},
			});
			expect(reply.requestState).toMatch(/^[\w-]+\.[\w-]+$/);
		});

		it("runs the tool after the person approves", async () => {
			const state = await askedState();
			expect(await check({ responses: { confirm: approve }, state })).toEqual({ ok: true });
			expect(await check({ responses: { confirm: approve }, state }, { at: 1000 + APPROVAL_LIFETIME_MS - 1 })).toEqual({ ok: true });
		});

		it.each([
			["declines", { action: "decline" }],
			["cancels", { action: "cancel" }],
			["accepts without ticking Approve", { action: "accept", content: { approve: false } }],
			["accepts with a text instead of a tick", { action: "accept", content: { approve: "true" } }],
		])("does not run when the person %s", async (_case, answer) => {
			const state = await askedState();
			expect(await check({ responses: { confirm: answer }, state })).toEqual({
				ok: false,
				reply: declinedResult(tool),
				outcome: "declined",
			});
		});

		it("does not run with an approval that is missing, forged, expired or for other input", async () => {
			const state = await askedState();
			const [payload] = String(state).split(".", 1);
			const forged = `${String(payload)}.AAAA`;
			const otherKey = await confirmCalls<unknown>({ ...settings, key: "another-key" })(tool, { id: "n1" }, context, {
				capabilities: elicitation,
				responses: undefined,
				state: undefined,
			});
			const otherKeyState = (otherKey as { reply: InputRequiredResult }).reply.requestState;
			const notJson = await signValue(settings.effects.hmac, settings.key, "not json");
			const rejected = await Promise.all([
				check({ responses: { confirm: approve } }),
				check({ responses: { confirm: approve }, state: forged }),
				check({ responses: { confirm: approve }, state: otherKeyState }),
				check({ responses: { confirm: approve }, state: notJson }),
				check({ responses: { confirm: approve }, state }, { at: 1000 + APPROVAL_LIFETIME_MS }),
				check({ responses: { confirm: approve }, state }, { input: { id: "n2" } }),
			]);
			expect(rejected.map((result) => (result.ok ? "ran" : result.outcome))).toEqual(rejected.map(() => "declined"));
			expect(rejected[0]).toEqual({ ok: false, reply: invalidApprovalResult(tool), outcome: "declined" });
		});

		it("does not accept an approval for another user or tool", async () => {
			const state = await askedState();
			const asOther = await confirmCalls<unknown>(settings)(tool, { id: "n1" }, { ...context, user: { login: "mona", name: "Mona" } }, {
				capabilities: elicitation,
				responses: { confirm: approve },
				state,
			});
			const otherTool = await confirmCalls<unknown>(settings)({ ...tool, name: "delete_all" }, { id: "n1" }, context, {
				capabilities: elicitation,
				responses: { confirm: approve },
				state,
			});
			expect([asOther.ok, otherTool.ok]).toEqual([false, false]);
		});

		it("asks again when the answer is not an elicitation result", async () => {
			const result = await check({ responses: { confirm: { roots: [] } } });
			expect(result).toMatchObject({ ok: false, outcome: "confirmation_requested" });
		});
	});

	/** The text of the result a call stopped with. */
	const textOf = (check: ConfirmationCheck): string => (check.ok ? "" : ((check.reply as CallToolResult).content[0] as { text: string }).text);

	describe("confirmCalls with approval links", () => {
		const ORIGIN = "https://mcp.example.com";

		const callWith = (store: ApprovalStore, options: { readonly input?: unknown; readonly at?: number; readonly login?: string } = {}) =>
			confirmCalls<unknown>({ ...settings, effects: effectsAt(options.at ?? 1000), links: { store, origin: ORIGIN, clientId: "client-1" } })(
				tool,
				options.input ?? { id: "n1" },
				options.login === undefined ? context : { ...context, user: { login: options.login, name: options.login } },
				{ capabilities: {}, responses: undefined, state: undefined },
			);
		const tokenIn = (text: string): string => new URL(/https:\S+/.exec(text)?.[0] ?? ORIGIN).searchParams.get("request") ?? "";
		/** Answers the approval link in `text` and reports whether the answer was recorded. */
		const isAnswered = async (store: ApprovalStore, text: string, decision: "approved" | "declined") => {
			const decided = await decideApproval({ store, effects: effectsAt(1000), key: settings.key, token: tokenIn(text), login: "octocat" }, decision);
			return decided.ok;
		};

		it("returns a link, keeps waiting, and runs once after the person approves", async () => {
			const store = memoryApprovalStore();
			const issued = await callWith(store);
			expect(issued).toMatchObject({ ok: false, outcome: "approval_link_issued" });
			expect(textOf(issued)).toContain(`${ORIGIN}/approve?request=`);
			expect(textOf(issued)).toContain("Delete note n1 of octocat? This cannot be undone.");
			const pending = await callWith(store);
			expect(pending).toMatchObject({ ok: false, outcome: "approval_pending" });
			expect(tokenIn(textOf(pending))).toBe(tokenIn(textOf(issued)));
			expect(await isAnswered(store, textOf(issued), "approved")).toBe(true);
			expect(await callWith(store, { input: { id: "n2" } })).toMatchObject({ outcome: "approval_link_issued" });
			expect(await callWith(store, { login: "mona" })).toMatchObject({ outcome: "approval_link_issued" });
			expect(await callWith(store)).toEqual({ ok: true });
			expect(await callWith(store)).toMatchObject({ outcome: "approval_link_issued" });
		});

		it("does not run after the person declines, and issues a new link on the next call", async () => {
			const store = memoryApprovalStore();
			const issued = await callWith(store);
			expect(await isAnswered(store, textOf(issued), "declined")).toBe(true);
			expect(await callWith(store)).toEqual({ ok: false, reply: declinedResult(tool), outcome: "declined" });
			expect(await callWith(store)).toMatchObject({ outcome: "approval_link_issued" });
		});

		it("issues a new link once the old one expired, and never runs on an expired approval", async () => {
			const store = memoryApprovalStore();
			const issued = await callWith(store);
			expect(await isAnswered(store, textOf(issued), "approved")).toBe(true);
			const later = await callWith(store, { at: 1000 + APPROVAL_LINK_LIFETIME_MS });
			expect(later).toMatchObject({ ok: false, outcome: "approval_link_issued" });
			expect(tokenIn(textOf(later))).not.toBe(tokenIn(textOf(issued)));
		});

		it("uses links even for clients that can ask when links are required, and refuses without a store", async () => {
			const store = memoryApprovalStore();
			const linked = await confirmCalls<unknown>({ ...settings, links: { store, origin: ORIGIN, clientId: "c" }, linksOnly: true })(tool, { id: "n1" }, context, {
				capabilities: elicitation,
				responses: { confirm: approve },
				state: undefined,
			});
			expect(linked).toMatchObject({ ok: false, outcome: "approval_link_issued" });
			const refused = await confirmCalls<unknown>({ ...settings, linksOnly: true })(tool, { id: "n1" }, context, {
				capabilities: elicitation,
				responses: undefined,
				state: undefined,
			});
			expect(refused).toMatchObject({ ok: false, outcome: "unsupported" });
		});

		it("still lets clients that can ask use the question in the client", async () => {
			const store = memoryApprovalStore();
			const asked = await confirmCalls<unknown>({ ...settings, links: { store, origin: ORIGIN, clientId: "c" } })(tool, { id: "n1" }, context, {
				capabilities: elicitation,
				responses: undefined,
				state: undefined,
			});
			expect(asked).toMatchObject({ ok: false, outcome: "confirmation_requested" });
		});
	});

	describe("through the MCP handler", () => {
		interface RpcBody {
			readonly result?: {
				readonly resultType?: string;
				readonly requestState?: string;
				readonly inputRequests?: Record<string, { readonly params: { readonly message: string } }>;
				readonly content?: { readonly text: string }[];
				readonly isError?: boolean;
			};
		}

		const run = vi.fn(({ id }: { readonly id: string }) => `Deleted ${id}`);
		const tracked = { ...tool, run } as AnyToolDefinition<unknown>;

		/** Calls `delete_note` with the given protocol version, client capabilities and extra params. */
		const callTool = async (version: string, options: { readonly extra?: Record<string, unknown>; readonly capabilities?: unknown } = {}) => {
			const { extra = {}, capabilities = elicitation } = options;
			const handler = createMcpHandler(() =>
				buildServer({ name: "Unit MCP", version: "1.0.0", tools: [tracked], context, confirm: confirmCalls(settings) }),
			);
			const isModern = version === "2026-07-28";
			const meta = isModern
				? {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": version,
							"io.modelcontextprotocol/clientCapabilities": capabilities,
							"io.modelcontextprotocol/clientInfo": { name: "unit", version: "1.0.0" },
						},
					}
				: {};
			const response = await handler(
				new Request("http://localhost/mcp", {
					method: "POST",
					headers: {
						Host: "localhost",
						Accept: "application/json, text/event-stream",
						"Content-Type": "application/json",
						"MCP-Protocol-Version": version,
						"Mcp-Method": "tools/call",
						"Mcp-Name": "delete_note",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "delete_note", arguments: { id: "n1" }, ...meta, ...extra },
					}),
				}),
				{},
				{
					waitUntil() {
						// The tests do not wait for background work.
					},
					passThroughOnException() {
						// The tests have no origin to fall back to.
					},
				} as unknown as ExecutionContext,
			);
			const text = await response.text();
			const data = text.split("\n").find((line) => line.startsWith("data:"));
			return JSON.parse(data === undefined ? text : data.slice(5)) as RpcBody;
		};

		it("asks the person, then runs the tool once they approve", async () => {
			run.mockClear();
			const asked = await callTool("2026-07-28");
			expect(asked.result?.resultType).toBe("input_required");
			expect(asked.result?.inputRequests?.confirm?.params.message).toBe("Delete note n1 of octocat? This cannot be undone.");
			expect(run).not.toHaveBeenCalled();
			const done = await callTool("2026-07-28", {
				extra: { inputResponses: { confirm: approve }, requestState: asked.result?.requestState },
			});
			expect(done.result?.content?.[0]?.text).toBe("Deleted n1");
			expect(run).toHaveBeenCalledTimes(1);
		});

		it("does not run the tool when the person declines", async () => {
			run.mockClear();
			const asked = await callTool("2026-07-28");
			const declined = await callTool("2026-07-28", {
				extra: { inputResponses: { confirm: { action: "decline" } }, requestState: asked.result?.requestState },
			});
			expect(declined.result?.content?.[0]?.text).toContain("the person did not approve it");
			expect(run).not.toHaveBeenCalled();
		});

		it("refuses clients that cannot ask the person, including 2025-era clients", async () => {
			run.mockClear();
			const results = await Promise.all([callTool("2026-07-28", { capabilities: {} }), callTool("2025-06-18"), callTool("2025-11-25")]);
			expect(results.map((result) => [result.result?.isError, result.result?.content?.[0]?.text])).toEqual(
				results.map(() => [true, (unsupportedResult(tool).content[0] as { text: string }).text]),
			);
			expect(run).not.toHaveBeenCalled();
		});
	});
}
