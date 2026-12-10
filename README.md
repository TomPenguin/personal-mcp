# personal-mcp

Put your own MCP server on Cloudflare Workers, reachable only by the GitHub accounts you choose.

`personal-mcp` provides the parts every personal MCP server needs:

- **GitHub sign-in** through your own GitHub OAuth app
- **An allowlist** of GitHub usernames in the `ALLOWED_GITHUB_USERS` secret. The server does not start without one, and it is checked again on every request.
- **An approval page** shown before a new MCP client can connect
- **The MCP endpoint** at `/mcp`, with OAuth 2.1 for MCP clients

You write the tools.

| Package | Purpose |
| --- | --- |
| [`personal-mcp`](packages/personal-mcp) | The library that builds the Worker |
| [`create-personal-mcp`](packages/create-personal-mcp) | Creates a new project and adds tools to it |

## Create a project

```sh
npm create personal-mcp@latest
```

It asks for a project name and the GitHub usernames allowed to connect, writes the usernames to `.env.local` for local development, then prints the commands for local development and deployment, and a checklist for production. It does not deploy anything.

Projects use the Cloudflare CLI [`cf`](https://developers.cloudflare.com/workers/) and its Vite plugin: `cf dev`, `cf build` and `cf deploy`, with the Worker declared in `cloudflare.config.ts`.

## Write the server

```ts
// src/index.ts
import { createPersonalMcp, defineTool, whoami } from "personal-mcp";
import { z } from "zod";

const addNote = defineTool({
	name: "add_note",
	description: "Saves a note.",
	effect: "write",
	input: z.object({ text: z.string() }),
	run: async ({ text }, { env, user }) => {
		await env.NOTES.put(crypto.randomUUID(), JSON.stringify({ text, by: user.login }));
		return "Saved.";
	},
});

export default createPersonalMcp({
	name: "my-mcp",
	tools: [whoami, addNote],
});
```

### Choose who can connect

`ALLOWED_GITHUB_USERS` lists the GitHub usernames allowed to connect, separated by commas. Spaces and case do not matter.

```sh
# .env.local, for local development
ALLOWED_GITHUB_USERS=octocat, monalisa
```

In production, store it as a secret:

```sh
npx cf workers secrets update ALLOWED_GITHUB_USERS --worker my-mcp
# enter: octocat,monalisa
```

The server refuses every request while the value is missing, empty or contains something that is not a GitHub username. It reads the value on every request, so removing a name cuts that account off at once, even with tokens issued earlier.

### Tools

`defineTool` takes:

| Field | Description |
| --- | --- |
| `name` | Unique name: letters, digits, `_`, `-` and `.` |
| `description` | What the tool does. The model reads this. |
| `effect` | Required. `"read"`, `"write"` or `"destructive"` (see below) |
| `input` | Optional schema, such as `z.object({ ... })`. The input is validated before `run` is called. |
| `title`, `annotations` | Optional display name and hints `{ idempotentHint, openWorldHint }` |
| `confirm` | Optional. Whether a person must approve each call (see below). Default: `true` for `"destructive"` tools, `false` for the others. |
| `run(input, context)` | Does the work. `context.user` is the signed-in GitHub account (`login`, `name`). `context.env` holds the Worker's bindings and secrets. `context.link(path)` returns a link to one of your routes. |

`run` can return a string, any JSON value, or an MCP `CallToolResult`. If it throws, the client receives an error result.

`effect` says what the tool does to your data: `"read"` only reads, `"write"` creates or changes data, `"destructive"` deletes, overwrites, sends or does anything else that cannot be undone. It is sent to clients as the MCP tool annotations `readOnlyHint` and `destructiveHint`, and clients use it to ask you before a tool changes or deletes something. Set it to what the tool really does. It does not limit the tool: to keep a tool read-only, give it credentials that can only read.

### Approval before a tool runs

Tools with `confirm` run only after a person approves each call. The server asks the person through the MCP client (MCP elicitation), so neither the model nor the client's auto-approve settings can answer for them.

| `confirm` | What happens |
| --- | --- |
| a function, such as `` ({ id }) => `Delete note ${id}? This cannot be undone.` `` | The person reads the text it returns and approves or declines. It receives the validated input and the context. |
| `true` | The person reads a generic text that names the tool. |
| `false` | No approval is asked. |
| not set | Asked for `"destructive"` tools, not asked for `"read"` and `"write"` tools. |

When the person declines or cancels, the tool does not run and the result says that nothing was changed. Each approval holds only for the same tool, user and input, for 10 minutes.

Asking in the client needs MCP protocol version 2026-07-28 and elicitation, as in a recent Claude Code. Other clients, such as claude.ai and Claude Desktop, get an approval link instead, and the tool does not run:

1. The result asks the model to show the person a link to `/approve` on your server. The link is signed, expires after 10 minutes and holds only for the same tool, user and input.
2. The person opens it in a browser and signs in with GitHub. The account must be on the allowlist and must be the account that called the tool. On the local server started with `personal-mcp/dev`, the browser acts as the local developer.
3. The page shows the same text as the question in the client, with Approve and Decline.
4. After they approve, the model calls the tool again with the same input, and it runs once. After they decline, the repeated call returns that nothing was changed.

Only the browser can answer: the page needs the session cookie from the GitHub sign-in, a form token tied to that session and a same-origin request. The MCP endpoint and its bearer tokens cannot approve a call. Approval links are stored in the `OAUTH_KV` namespace. Without it, clients that cannot ask get an error result instead.

The call log records why a call stopped at this step: `confirmation_requested`, `approval_link_issued`, `approval_pending`, `declined` or `unsupported`. Answers on the approval page are recorded as `approved_via_link` and `declined_via_link`.

`whoami` is included as an example. It returns the signed-in account.

### API keys for your tools

Declare them in `cloudflare.config.ts` with `bindings.secret()`, read them from `env`, and store the value as a secret:

```sh
npx cf workers secrets update WEATHER_API_KEY --worker my-mcp
```

For local development, put the same name in `.env.local`. Keep local values only there: while a `.dev.vars` file exists, `cf dev` reads it instead and ignores `.env.local`.

### Other services with OAuth

Add HTTP routes with `routes` and `defineRoute`, for example for another service's OAuth flow:

```ts
import { createPersonalMcp, defineRoute, defineTool } from "personal-mcp";

const connectNotion = defineTool({
	name: "connect_notion",
	description: "Returns a link that connects your Notion account.",
	effect: "read",
	run: (_input, { link }) => link("/oauth/notion/start"),
});

const notionStart = defineRoute({
	method: "GET",
	path: "/oauth/notion/start",
	handler: async ({ user, sign, env }) => {
		const state = await sign(user!.login);
		const query = new URLSearchParams({ client_id: env.NOTION_CLIENT_ID, response_type: "code", state });
		return Response.redirect(`https://api.notion.com/v1/oauth/authorize?${query}`, 302);
	},
});

const notionCallback = defineRoute({
	method: "GET",
	path: "/oauth/notion/callback",
	signedIn: false,
	handler: async ({ request, verify }) => {
		const login = await verify(new URL(request.url).searchParams.get("state") ?? "");
		if (!login) return new Response("Invalid state", { status: 400 });
		// Exchange the code for a token and store it for `login`.
		return new Response("Notion is connected. You can close this tab.");
	},
});

export default createPersonalMcp({ name: "my-mcp", tools: [connectNotion], routes: [notionStart, notionCallback] });
```

A route is signed in by default: it only accepts links made by `context.link` for the signed-in MCP user, valid for 10 minutes, and receives that user. Set `signedIn: false` for callbacks from other services and check the `state` with `verify`. Storing the service's tokens is up to you. Routes cannot use `/authorize`, `/callback`, `/token`, `/register`, `/.well-known/*` or `/mcp`; the server does not start if one does.

Register both redirect URIs with the other service: `https://localhost:8788/oauth/notion/callback` and your production URL.

## Manage connections

The server has a second MCP endpoint for managing it, at `/mcp/admin` (locally `https://localhost:8788/mcp/admin`). Add it to your MCP client as a separate connector. It uses the same GitHub sign-in and allowlist as `/mcp`, and your own tools are not listed there.

| Tool | Effect | What it does |
| --- | --- | --- |
| `list_clients` | read | Connected MCP clients and who approved them |
| `recent_tool_calls` | read | Recent tool calls, filtered by tool, effect, outcome, client or period |
| `rate_limit_status` | read | The rate limit and the clients that reached it in the last hour |
| `revoke_client` | destructive | Disconnects one client by ID. Its tokens stop working at once. Runs only after you approve it in the client. A client cannot revoke itself. |
| `create_api_key` | write | Creates a personal API key for your account. Only with `apiKeys: true`. The key is shown once. |
| `list_api_keys` | read | API keys: ID, label, account, expiry and last use. Never the keys themselves. Only with `apiKeys: true`. |
| `revoke_api_key` | destructive | Deletes one API key by ID or label. It stops working at once. Only with `apiKeys: true`. |

Tool calls are recorded in the `CALL_LOG` D1 database: time, user, client, tool, effect, outcome (`ok`, `error`, `rate_limited`, `confirmation_requested`, `approval_link_issued`, `approval_pending`, `approved_via_link`, `declined_via_link`, `declined` or `unsupported`) and duration, never inputs, outputs or secrets. Records are kept for 30 days, at most 10,000. Tool calls are limited per client and user by the `TOOL_CALL_LIMITER` binding, 60 per minute by default. To change it, set the same values in `src/limits.ts` and in `TOOL_CALL_LIMITER` in `cloudflare.config.ts`. A client over the limit gets an error result.

In an emergency, remove the account from `ALLOWED_GITHUB_USERS`: every connection of that account stops at once. Set `adminMcp: false` in `createPersonalMcp` to turn the admin endpoint off.

## Develop locally

The local server always runs at `https://localhost:8788`, so OAuth callback URLs stay the same. Create a trusted certificate once with [mkcert](https://github.com/FiloSottile/mkcert):

```sh
mkcert -install
mkdir -p .certs && mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost 127.0.0.1 ::1
```

| Command | What it runs |
| --- | --- |
| `npm run dev:local` | `src/dev.ts`: your tools without sign-in, as the user `local-developer`, for quick tries |
| `npm run dev` | `src/index.ts`: the development server with GitHub sign-in |
| `npm run preview` | The exact production build with GitHub sign-in. Run it before deploying. |

Connect an MCP client to `https://localhost:8788/mcp`. For the MCP Inspector:

```sh
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" npx @modelcontextprotocol/inspector
```

`src/dev.ts` uses `personal-mcp/dev` and is never deployed: `cf build` and `cf deploy` build only `src/index.ts`, and the production bundle contains none of `personal-mcp/dev`. Never deploy with `--mode local-dev`.

## Manage your project

Keep the generated project in your own private GitHub repository and write your tools only there. It depends on `personal-mcp` from npm, so there is no need to fork this repository.

- **CI**: `.github/workflows/ci.yml` runs the type check, the tests, the production build and `npm run check` on every pull request and push to `main`. It never deploys.
- **Updates**: `.github/dependabot.yml` opens update pull requests every week. `personal-mcp` and the Cloudflare and MCP packages arrive together, major versions one by one. Merge them when CI passes.
- **Before deploying**: `npm run check` prints `PASS`, `FAIL` with a fix, or `UNKNOWN` for each item: production secrets, no local-development code in the production build, no secrets in files, secret files ignored by git, local secrets in `.env.local`, tool effects, rate limit, type check, tests and redirect URLs. It exits with 1 when an item fails, and never deploys. Then deploy yourself with `npx cf deploy`.

## Build tools with an AI coding agent

Projects include an `AGENTS.md` that tells coding agents how to add a tool, test it and run it locally. A typical loop:

```sh
npm run add-tool -- search_notes read   # writes the tool, its test, and adds it to the list
# ask the agent to implement src/tools/search_notes.ts and its test
npm run typecheck && npm test
npm run dev:local                        # try it in an MCP client without signing in
```

Tests call tools directly with `callTool` from `personal-mcp/testing`, without signing in or starting a server. For tools that ask for approval, pass the person's answer: `callTool(tool, input, { confirm: "accept" })`, or `"decline"` or `"cancel"`. For clients that cannot ask, `"link"` returns the result with the approval link, and `"link-approve"` and `"link-decline"` answer it on the approval page and call the tool again. `"unsupported"` is a client that cannot ask when no link can be offered.

## Configuration

`createPersonalMcp` options:

| Option | Required | Description |
| --- | --- | --- |
| `name` | yes | Server name shown to MCP clients and on the approval page |
| `tools` | yes | Tools created with `defineTool` |
| `routes` | no | HTTP routes created with `defineRoute` |
| `description` | no | One line shown on the approval page |
| `version` | no | Version reported to MCP clients. Defaults to `0.0.0`. |
| `rateLimit` | no | `{ limit, period }`: tool calls per client and user every 10 or 60 seconds. Defaults to 60 per 60 seconds. Set the same values on `TOOL_CALL_LIMITER`. |
| `adminMcp` | no | Serve the admin tools at `/mcp/admin`. Defaults to `true`. |
| `apiKeys` | no | Accept personal API keys (`Authorization: Bearer pmk_...`) at `/mcp` for clients that cannot sign in with OAuth. Keys are created, listed and revoked with the admin tools, stored only as digests in `OAUTH_KV`, and act as one GitHub account that must stay on the allowlist. They never work at `/mcp/admin`. Tool calls that need approval always use the approval page. A leaked key gives full access to your tools until it is revoked or expires. Defaults to `false`. |
| `linkApprovalClients` | no | OAuth client IDs whose tool calls are always approved on the approval page in the browser, even when the client can ask the person itself. Use it for clients whose model could answer the question. Defaults to none. |

The Worker needs these bindings and secrets:

| Name | Kind | Description |
| --- | --- | --- |
| `OAUTH_KV` | KV namespace | Stores OAuth clients, grants and tokens |
| `ALLOWED_GITHUB_USERS` | secret | Comma-separated GitHub usernames allowed to connect |
| `GITHUB_CLIENT_ID` | secret | From your GitHub OAuth app |
| `GITHUB_CLIENT_SECRET` | secret | From your GitHub OAuth app |
| `COOKIE_ENCRYPTION_KEY` | secret | At least 32 random characters, for example `openssl rand -hex 32` |
| `CALL_LOG` | D1 database, optional | Records tool calls for the admin tools. Without it nothing is recorded. |
| `TOOL_CALL_LIMITER` | Rate Limiting, optional | Limits tool calls per client and user. Without it no limit is applied. |
| `MCP_RESOURCE` | variable, optional | Public URL of the MCP endpoint. Defaults to `<request origin>/mcp`. |

The Worker needs the `nodejs_compat` and `global_fetch_strictly_public` compatibility flags. Projects created with `create-personal-mcp` already have them.

## GitHub OAuth app

Create one in GitHub under Settings > Developer settings > OAuth Apps, with the authorization callback URL set to `<your server URL>/callback`. Use one app for local development (`https://localhost:8788/callback`) and another for production.

The server asks GitHub for no scopes. It reads only the public profile of the account that signs in.

## How a client connects

1. The MCP client registers itself and opens `/authorize` in the browser.
2. You see the approval page with the client's name and where access will be sent. Approve only connections you started yourself.
3. You sign in with GitHub.
4. If your account is on the allowlist, the client receives a token for `/mcp`. Otherwise the sign-in stops with "Access denied".

Approvals are remembered in the browser for 30 days per client.

Finish the sign-in in the browser where it started. Otherwise it stops with "This authorization was not started in this browser".

If a client gets Cloudflare's "Error 1010: Access denied (browser_signature_banned)", Cloudflare blocked the request before it reached the Worker, because its `User-Agent` looks like a default automation client. Nothing appears in the Worker's logs. Configure the client to send a descriptive `User-Agent` header, such as `Muse-my-mcp/1.0`, on every request. Keep Cloudflare's security settings as they are. Generated projects describe connecting Meta's Muse in their README.

## Before production

- `ALLOWED_GITHUB_USERS` lists only accounts you control. If you rename a GitHub account, update it: someone else can take the old name.
- Your Cloudflare and GitHub accounts use two-factor authentication.
- Cloudflare API tokens you create have only the permissions they need.
- Production uses its own GitHub OAuth app with an `https` callback URL.
- `COOKIE_ENCRYPTION_KEY` in production is a new random value, set as a secret.
- `.env.local`, secrets files and `.certs` are not committed. API keys for tools are secrets, not code.
- Every tool's `effect` matches what it does, and every tool is safe for anyone in `ALLOWED_GITHUB_USERS` to run. Treat tool input from the model as untrusted.
- Only `src/index.ts` is deployed.
- To cut off an account, remove it with `cf workers secrets update ALLOWED_GITHUB_USERS`. Its tokens stop working at once.

## Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test            # unit tests
pnpm test:coverage   # unit tests with coverage thresholds
pnpm test:api        # API tests in the Workers runtime
pnpm build
pnpm check:dist      # the published builds contain no tests
pnpm test:template   # generate a project, add a tool, run its checks and build it
```

CI runs all of these on every pull request and on pushes to `main`. Contributor rules are in [AGENTS.md](AGENTS.md).

## Release

`.github/workflows/release.yml` publishes `personal-mcp` and `create-personal-mcp` to npm with trusted publishing and provenance. It runs the full CI first and starts when a tag `v<version>` is pushed, or by hand on `main`. Both packages always have the same version. A version that is already on npm is skipped.

To release, set the same new `version` in both `packages/*/package.json`, merge to `main`, then tag that commit:

```sh
git tag v0.2.0
git push origin v0.2.0
```

Trusted publishing can be set up only for a package that exists on npm, so the first version is published by hand from a clean `main`:

```sh
pnpm install --frozen-lockfile
pnpm build && pnpm check:dist
pnpm --filter personal-mcp --filter create-personal-mcp pack --pack-destination ./release
npm login
npm publish ./release/personal-mcp-0.1.0.tgz --provenance=false
npm publish ./release/create-personal-mcp-0.1.0.tgz --provenance=false
rm -r ./release
```

Then, on npmjs.com, for each of the two packages:

1. Open Settings, add a trusted publisher for GitHub Actions: owner `TomPenguin`, repository `personal-mcp`, workflow `release.yml`, environment `npm`.
2. Under Publishing access, choose to require two-factor authentication and disallow tokens.

## License

MIT
