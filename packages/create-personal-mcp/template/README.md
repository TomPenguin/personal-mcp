# {{WORKER_NAME}}

Your own remote MCP server on Cloudflare Workers.
Only the GitHub accounts listed in `ALLOWED_GITHUB_USERS` can connect.

## Choose who can connect

`ALLOWED_GITHUB_USERS` holds comma-separated GitHub usernames, for example `octocat,monalisa`.
Case and spaces do not matter. The server does not start while it is empty.

- Local development: the line in `.env.local`
- Production: `npx cf workers secrets update ALLOWED_GITHUB_USERS --worker {{WORKER_NAME}}`. A change takes effect at once, also for existing tokens.

## Develop locally

The local server runs at `https://localhost:8788`. Create a trusted certificate once with [mkcert](https://github.com/FiloSottile/mkcert):

```sh
mkcert -install
mkdir -p .certs && mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost 127.0.0.1 ::1
```

| Command | What it is for |
| --- | --- |
| `npm run dev:local` | Quick tries of your tools, without signing in |
| `npm run dev` | The development server with GitHub sign-in |
| `npm run preview` | The exact production build with GitHub sign-in. Run it before you deploy. |

`npm run dev` and `npm run preview` need a GitHub OAuth app for `https://localhost:8788/callback` and a cookie key in `.env.local`. Keep local values only in `.env.local`: while a `.dev.vars` file exists, `cf dev` and `npm run preview` read it instead, and `npm run check` reports it.

Connect an MCP client to `https://localhost:8788/mcp`. For the MCP Inspector:

```sh
NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem" npx @modelcontextprotocol/inspector
```

`npm run dev:local` is for your machine only. `npm run preview` and `npm run deploy` always use the server with sign-in.

Run the tests with `npm test` and the type check with `npm run typecheck`.

## Add a tool

```sh
npm run add-tool -- search_notes read
```

This creates `src/tools/search_notes.ts` with a test and adds it to `src/tools/index.ts`.

Every tool declares its `effect`: `read`, `write` or `destructive` (cannot be undone, such as deleting or sending). MCP clients see it and ask you before a tool changes or deletes something. Set it to what the tool really does. To make sure a tool can only read, give it an API key that can only read. AI coding agents can follow `AGENTS.md`.

Destructive tools run only after you approve each call. `add-tool` gives them a `confirm` question to fill in with what will change. Clients that support MCP elicitation on protocol version 2026-07-28, such as a recent Claude Code, ask you in the client. Other clients, such as claude.ai and Claude Desktop, show an approval link instead: open it in your browser, sign in with the same GitHub account, approve, and ask the AI to continue. The tool then runs once. Add `confirm` to a write tool to ask for it too, or set `confirm: false` to turn it off.

Store API keys as secrets, never in code. Declare them in `cloudflare.config.ts` with `bindings.secret()`, put local values in `.env.local`, and read them from `env` in the tool.

## Connect another service with OAuth

Add routes for the other service's OAuth flow:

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
		// Exchange the code for a token and store it for `login`, for example in KV.
		return new Response("Notion is connected. You can close this tab.");
	},
});

export default createPersonalMcp({
	name: "{{WORKER_NAME}}",
	tools: [connectNotion],
	routes: [notionStart, notionCallback],
});
```

Register both redirect URIs with the other service: `https://localhost:8788/oauth/notion/callback` and `https://{{WORKER_NAME}}.<your-subdomain>.workers.dev/oauth/notion/callback`.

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

## Using with Muse

Meta's Muse connects to `/mcp` with the usual GitHub sign-in. Paste this into Muse, with your server URL:

```text
Connect to my MCP server at https://{{WORKER_NAME}}.<your-subdomain>.workers.dev/mcp over Streamable HTTP and sign in with OAuth.
Send the header "User-Agent: Muse-{{WORKER_NAME}}/1.0" on every request, including connection tests and reconnects.
When a tool returns an approval link, show me the link and do not open or approve it yourself. After I approve, call the same tool again with the same input.
```

- Open the sign-in link Muse gives you in a regular browser, and finish the whole sign-in in that browser. If it starts in one browser and ends in another, it stops with "This authorization was not started in this browser". Ask Muse for a new link and try again.
- Without the `User-Agent` header, tool calls can fail with Cloudflare's "Error 1010: Access denied" (see "Troubleshooting").
- Tools that need approval never run on Muse's answer alone. Open the approval link in your browser, sign in with GitHub, approve, and ask Muse to continue.

### API keys, when OAuth is not possible

If Muse cannot sign in with OAuth, connect it with a personal API key instead. Anyone who has the key can use every tool as your account until you revoke it or it expires, so keep it only in Muse's credential prompt.

1. Turn API keys on in `src/index.ts`: add `apiKeys: true` to `createPersonalMcp({ ... })`. Then run `npm run check` and deploy (see "Deploy").
2. Connect the admin endpoint `https://{{WORKER_NAME}}.<your-subdomain>.workers.dev/mcp/admin` in an MCP client that signs in with OAuth, such as Claude Code, and call `create_api_key` with a label such as `muse` and, if you like, `expires_in_days`. Copy the `key` from the result. It is not shown again.
3. In the prompt above, replace "sign in with OAuth" with "send the header `Authorization: Bearer <key>`". Enter the key when Muse asks for a credential, not in the chat.

Calls with the key are recorded and rate limited as the client `apikey:<label>`. The key works only at `/mcp`, never at `/mcp/admin`. It stops working when you call `revoke_api_key` or remove your account from `ALLOWED_GITHUB_USERS`.

## Troubleshooting

**"Error 1010: Access denied (browser_signature_banned)"** from any MCP client: Cloudflare blocked the request before it reached your Worker, because its `User-Agent` looks like a default automation client. Nothing appears in the Worker's logs. Configure the client to send a descriptive `User-Agent` header, such as `Muse-{{WORKER_NAME}}/1.0`, on every request. Keep Cloudflare's security settings as they are.

## Check before you deploy

```sh
npm run check
```

It prints one line per item: `PASS`, `FAIL` with a fix, or `UNKNOWN` when it could not check the item. It checks that the production secrets are set, that the production build has no local-development code, that no secrets are in your files, that every tool declares its effect, the rate limit, the type check, the tests and the redirect URLs. It never deploys and never changes anything on Cloudflare. It fails when an item fails.

## Deploy

Deploy yourself, after reading the result of `npm run check`. Use a separate GitHub OAuth app for production, with the callback URL `https://{{WORKER_NAME}}.<your-subdomain>.workers.dev/callback`.

```sh
npx cf auth login
# Write ALLOWED_GITHUB_USERS, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and COOKIE_ENCRYPTION_KEY
# to .secrets.production (git ignores it), then:
npx cf deploy --secrets-file .secrets.production
rm .secrets.production
```

## Keep your project on GitHub

Keep this project in your own private repository, with `package-lock.json` committed. Keep your tools only there. Do not fork the personal-mcp repository: your project uses `personal-mcp` from npm.

- `.github/workflows/ci.yml` runs the type check, the tests, the build and `npm run check` on every pull request and push to `main`. It never deploys.
- `.github/dependabot.yml` opens update pull requests every week. `personal-mcp` and the Cloudflare and MCP packages arrive together; major versions arrive one by one. Merge an update when CI passes.

More: https://github.com/TomPenguin/personal-mcp#readme
