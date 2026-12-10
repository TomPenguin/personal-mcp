# personal-mcp

Run your own remote MCP server on Cloudflare Workers, reachable only by the GitHub accounts you list.

[日本語](README.ja.md)

> Status: early preview (0.x). The packages are not published to npm yet.

## What it does

- Serves an MCP server at `https://<worker>.<subdomain>.workers.dev/mcp` (Streamable HTTP).
- Protects it with OAuth 2.1, including dynamic client registration, so MCP clients such as Claude can connect on their own.
- Shows an approval page before any client is authorized, then asks the user to sign in with GitHub.
- Issues tokens only to GitHub accounts on your allowlist. The server does not start without an allowlist.
- Lets you add tools in a few lines. A sample `whoami` tool is included.

This repository contains two packages:

| Package | Purpose |
| --- | --- |
| [`personal-mcp`](packages/personal-mcp) | Library that builds the Worker from a configuration object |
| [`create-personal-mcp`](packages/create-personal-mcp) | CLI that creates a project and walks you through setup |

## Quick start

```bash
npm create personal-mcp@latest
```

The CLI asks for a project directory, a Worker name and the GitHub usernames allowed to connect. It then prints the remaining steps:

1. Install dependencies with `npm install`.
2. Create two GitHub OAuth apps (GitHub > Settings > Developer settings > OAuth Apps):
   - Local: callback URL `http://localhost:8788/callback`
   - Production: callback URL `https://<worker>.<subdomain>.workers.dev/callback`
3. Try it locally:
   ```bash
   cp .dev.vars.example .dev.vars   # fill in the local OAuth app and a key from: openssl rand -hex 32
   npm run dev
   npx @modelcontextprotocol/inspector   # connect to http://localhost:8788/mcp
   ```
4. Deploy:
   ```bash
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV   # put the printed id into wrangler.jsonc
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put COOKIE_ENCRYPTION_KEY
   npx wrangler deploy
   ```
5. Connect your MCP client to `https://<worker>.<subdomain>.workers.dev/mcp`.

## Usage

The generated `src/index.ts` looks like this:

```ts
import { createPersonalMcp, whoami } from "personal-mcp";

const mcp = createPersonalMcp({
  name: "my-mcp",
  allowlist: ["your-github-username"],
  tools: [whoami],
});

// The class name must match `class_name` in wrangler.jsonc.
export const PersonalMcpAgent = mcp.McpAgent;
export default mcp.worker;
```

### Configuration

| Option | Required | Description |
| --- | --- | --- |
| `name` | yes | Server name shown to MCP clients and on the approval page |
| `allowlist` | yes | GitHub usernames allowed to connect. Startup fails when it is empty or invalid |
| `tools` | yes | Tool definitions |
| `description` | no | One line shown on the approval page |
| `version` | no | Server version reported to MCP clients |
| `github.scopes` | no | OAuth scopes requested from GitHub. Default: `["read:user"]` |

### Adding a tool

A tool receives the MCP server and a context holding the signed-in user and the Worker environment.

```ts
import { defineTool } from "personal-mcp";
import { z } from "zod";

export const add = defineTool((server, context) => {
  server.registerTool(
    "add",
    {
      description: "Adds two numbers",
      inputSchema: { a: z.number(), b: z.number() },
    },
    async ({ a, b }) => ({
      content: [{ type: "text", text: `${context.user.login}: ${a + b}` }],
    }),
  );
});
```

Then add it to `tools: [whoami, add]`.

### Worker settings

| Name | Kind | Description |
| --- | --- | --- |
| `OAUTH_KV` | KV binding | OAuth clients, grants, tokens and sign-in state |
| `MCP_OBJECT` | Durable Object binding | MCP sessions |
| `GITHUB_CLIENT_ID` | secret | GitHub OAuth app client ID |
| `GITHUB_CLIENT_SECRET` | secret | GitHub OAuth app client secret |
| `COOKIE_ENCRYPTION_KEY` | secret | At least 32 random characters, e.g. `openssl rand -hex 32` |
| `MCP_RESOURCE` | variable (optional) | Public URL of the MCP endpoint. Default: `<request origin>/mcp` |

### Endpoints

| Path | Purpose |
| --- | --- |
| `/mcp` | MCP endpoint. Requires a bearer token |
| `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | OAuth metadata |
| `/register` | Dynamic client registration |
| `/authorize` | Approval page, then GitHub sign-in |
| `/callback` | Return from GitHub. Checks the allowlist |
| `/token` | Token endpoint |

## Security

Registering a client does not grant access. Every token requires all of the following:

1. The user approves the client on the approval page.
2. The user signs in with GitHub.
3. The GitHub account is on the allowlist.

The allowlist is also checked on every MCP request, so removing an account and redeploying cuts it off even if it still holds a token.

Other protections: one-time CSRF tokens on the approval form, sign-in state bound to the browser that approved it, signed form state and cookies, `__Host-` cookies, and a strict Content Security Policy on the pages.

### Checklist before production

- [ ] The allowlist lists only accounts you control. If you rename your GitHub account, update the allowlist: someone else can claim the old name.
- [ ] Production uses its own GitHub OAuth app with an https callback URL.
- [ ] `COOKIE_ENCRYPTION_KEY` is a fresh random value set with `wrangler secret put`.
- [ ] `.dev.vars` and other secrets are not committed.
- [ ] GitHub scopes are the minimum you need.
- [ ] Every tool is safe to run for anyone on the allowlist. Treat tool input from the model as untrusted.
- [ ] On the approval page, approve only connections you started yourself, after checking the redirect URIs.

## Design

The library keeps the OAuth flow, approval page and allowlist (`src/core`) separate from what depends on the hosting environment: state storage, secrets and the Worker entry point (`src/adapters`). Only the Cloudflare Workers adapter exists today.

MCP sessions run on the Agents SDK `McpAgent` with Durable Objects. The Agents SDK no longer adds features to `McpAgent`, so a later version may move to its successor without changing the configuration API.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## License

[MIT](LICENSE)
