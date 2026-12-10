# AGENTS.md

Instructions for AI coding agents working on this MCP server.

## Project layout

- `src/tools/` holds the tools, one file per tool, each with a `*.test.ts` next to it.
- `src/tools/index.ts` lists the tools the server exposes.
- `src/index.ts` is the deployed server. It requires GitHub sign-in and the `ALLOWED_GITHUB_USERS` allowlist.
- `src/dev.ts` is the local server without sign-in. It is for local testing only and is never deployed.
- `cloudflare.config.ts` declares the Worker, its bindings and its secrets.
- `src/limits.ts` and `TOOL_CALL_LIMITER` in `cloudflare.config.ts` set how many tool calls a client may make. Keep their values the same; `npm run check` compares them.
- `test/` holds tests of the whole server.

## Add a tool

Create the files with:

```sh
npm run add-tool -- search_notes read
```

The last argument is the tool's effect: `read`, `write` or `destructive`. Without it the command asks. This writes `src/tools/search_notes.ts` and `src/tools/search_notes.test.ts` and adds the tool to `src/tools/index.ts`. Then edit them:

```ts
import { defineTool } from "personal-mcp";
import { z } from "zod";

export const searchNotes = defineTool({
	name: "search_notes",
	description: "Searches the user's notes and returns the matching titles.",
	effect: "read",
	input: z.object({ query: z.string().min(1).describe("Words to search for") }),
	run: async ({ query }, { env, user }) => {
		const response = await fetch(`https://notes.example.com/search?q=${encodeURIComponent(query)}`, {
			headers: { Authorization: `Bearer ${env.NOTES_API_KEY}` },
		});
		return await response.json();
	},
});
```

- `name`: unique, letters, digits, `_`, `-` and `.`.
- `description`: what the tool does. The model reads it to decide when to call the tool.
- `effect` (required): `"read"` when the tool only reads, `"write"` when it creates or changes data, `"destructive"` when it deletes, overwrites, sends or does anything else that cannot be undone. MCP clients see it as tool annotations and ask the user before a tool changes or deletes something, so set it honestly to what the tool does. It does not stop the tool from writing: to keep a tool read-only, give it credentials that can only read.
- `annotations` (optional): `{ idempotentHint, openWorldHint }` for clients.
- `confirm` (optional): whether a person must approve each call before `run` starts. See "Approval before a tool runs".
- `input`: a zod schema. Input is validated before `run` is called. Omit it for tools without input.
- `run(input, context)`: returns a string, any JSON value, or an MCP `CallToolResult`. A thrown error becomes an error result.
- `context.user`: the signed-in GitHub account (`login`, `name`).
- `context.env`: bindings and secrets, such as API keys.
- `context.link(path)`: a link to one of your routes that identifies the user to it.

Write all code comments in English, in tools, tests and every other file you add or change.

## Approval before a tool runs

The server asks a person to approve each call of a tool with `confirm`, through their MCP client. The model and the client's auto-approve settings cannot answer for them. The tool runs only when the person approves.

- Destructive tools ask by default. `add-tool` gives them a `confirm` function to fill in.
- Write `confirm` as a function of the input that says exactly what will change, for example `` ({ id, customer }) => `Delete invoice ${id} for ${customer}? This cannot be undone.` ``. It may be `async` and may read data to name what is affected. Never put secrets in the text.
- Add `confirm` to a `write` tool when a mistaken call would be costly, such as sending money or changing many records. `confirm: true` asks with a generic text.
- Set `confirm: false` on a destructive tool only when the user asks for it.
- Clients that cannot ask (no MCP elicitation, or protocol versions before 2026-07-28, such as claude.ai and Claude Desktop) get an approval link instead, and the tool does not run. The person opens the link in their browser, signs in with the same GitHub account and approves or declines. When the model calls the tool again with exactly the same input, it runs once. The link expires after 10 minutes. Never try to open or answer the link for the user.

## Test every tool

Each tool has a test that calls it as a function, without signing in or starting a server:

```ts
import { callTool, resultText } from "personal-mcp/testing";
import { expect, it } from "vitest";
import { searchNotes } from "./search_notes.js";

it("returns the matching titles", async () => {
	const result = await callTool(searchNotes, { query: "cats" }, { env: { NOTES_API_KEY: "test-key" } });
	expect(result.isError).toBeUndefined();
	expect(resultText(result)).toContain("cats");
});
```

`listTool(tool)` returns how the tool appears to clients, including its annotations, and `confirm`: whether a person must approve each call. `callTool` validates the input against the schema, runs the tool as `octocat` unless you pass `user`, and returns what an MCP client would receive. Replace `fetch` calls to other services with fakes in tests.

For a tool that asks for approval, pass the person's answer to `callTool`, and test the question with `confirmationMessage`:

```ts
import { callTool, confirmationMessage, resultText } from "personal-mcp/testing";

it("deletes the note after the person approves", async () => {
	expect(await confirmationMessage(deleteNote, { id: "n1" })).toBe("Delete note n1? This cannot be undone.");
	expect(resultText(await callTool(deleteNote, { id: "n1" }, { confirm: "accept" }))).toBe("Deleted n1");
	expect(resultText(await callTool(deleteNote, { id: "n1" }, { confirm: "decline" }))).toContain("was not run");
});
```

`confirm` is `"accept"`, `"decline"` or `"cancel"` for a client that asks the person. For a client that cannot ask, `"link"` returns the result with the approval link, and `"link-approve"` and `"link-decline"` answer the link and call the tool again. `"unsupported"` is a client that cannot ask when no link can be offered. Without `confirm`, `callTool` returns an error for such tools.

Run before you finish:

```sh
npm run typecheck
npm test
```

## Try the server locally

```sh
npm run dev:local
```

This serves the tools at `https://localhost:8788/mcp` without sign-in, as the user `local-developer`. Connect a client to it, for example the MCP Inspector:

```sh
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" npx @modelcontextprotocol/inspector
```

Choose "Streamable HTTP" and enter `https://localhost:8788/mcp`.

- `npm run dev:local`: your tools without sign-in, for quick tries.
- `npm run dev`: the development server with GitHub sign-in.
- `npm run preview`: the exact production build with GitHub sign-in, to run before deploying.

All three serve `https://localhost:8788` and need the certificate in `.certs/` (see README.md).

## Before deployment

```sh
npm run check
```

It prints `PASS`, `FAIL` (with a fix) or `UNKNOWN` (could not check) for each item and exits with 1 when an item fails. It never deploys. Fix every `FAIL`, then tell the user the result. `UNKNOWN` for the production secrets is expected when you are not logged in to Cloudflare.

## API keys and secrets

- Never write API keys, tokens or passwords in code, `cloudflare.config.ts` or tests.
- Declare each secret in `cloudflare.config.ts` under `env` with `bindings.secret()` and read it from `context.env`.
- Local values go in `.env.local`, which git ignores. Production values are set by the user with `npx cf workers secrets update <NAME> --worker <worker name>`.

## Other services with OAuth

Implement the OAuth flow of another service with `routes` and `defineRoute`, for example `/oauth/notion/start` and `/oauth/notion/callback`. A tool returns `context.link("/oauth/notion/start")`, and the route receives the user who opened it. Put a signed value in the OAuth `state` with `sign` and check it in the callback with `verify`. Store the tokens yourself, for example in a KV namespace.

Register two redirect URIs with the other service: `https://localhost:8788/oauth/notion/callback` and `https://<worker>.<subdomain>.workers.dev/oauth/notion/callback`.

## Admin endpoint

`/mcp/admin` serves built-in admin tools: `list_clients`, `recent_tool_calls`, `rate_limit_status` (read) and `revoke_client` (destructive, one client ID at a time, never the calling client, only after the user approves it in the client). The user adds it to their MCP client as a separate connector with the same sign-in. Managing connections happens only through these tools. In an emergency the user removes the account from `ALLOWED_GITHUB_USERS`, which stops all its connections at once.

With `apiKeys: true` in `createPersonalMcp`, the admin endpoint also serves `create_api_key` (write), `list_api_keys` (read) and `revoke_api_key` (destructive). A personal API key is sent as `Authorization: Bearer pmk_...` to `/mcp` only, for clients that cannot sign in with OAuth, such as Meta's Muse (see "Using with Muse" in README.md). Turn it on only when the user asks for it, and tell them that a leaked key gives full access to the tools until it is revoked. Calls with a key always ask for approval on the approval page, never in the client. Never put a key in code, config, tests or chat.

Tool calls are recorded in the `CALL_LOG` D1 database without inputs or outputs, and limited per client and user by `TOOL_CALL_LIMITER`. To change the limit, change both `src/limits.ts` and `TOOL_CALL_LIMITER` in `cloudflare.config.ts`.

## Repository

The project lives in the user's own private repository. Tools are written only there; never fork or change the personal-mcp package repository. CI (`.github/workflows/ci.yml`) runs the type check, the tests, the build and `npm run check`. Dependabot opens update pull requests, which the user merges when CI passes.

## Do not change

- The allowlist, sign-in and OAuth code: `createPersonalMcp`, `ALLOWED_GITHUB_USERS` and the secrets it uses.
- The `CALL_LOG` and `TOOL_CALL_LIMITER` bindings. Never record tool inputs, outputs or secrets yourself.
- `src/index.ts` must never import `src/dev.ts` or `personal-mcp/dev`.

## Never deploy

Never run `cf deploy`, `npm run deploy` or `cf workers secrets update`, and never change anything on Cloudflare. You may run `npm run check`. The user reads its result and deploys themselves.
