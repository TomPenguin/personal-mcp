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
| [`create-personal-mcp`](packages/create-personal-mcp) | Creates a new project |

## Create a project

```sh
npm create personal-mcp@latest
```

It asks for a project name and the GitHub usernames allowed to connect, writes the usernames to `.dev.vars` for local development, then prints the commands for local development and deployment, and a checklist for production. It does not deploy anything.

## Write the server

```ts
// src/index.ts
import { createPersonalMcp, defineTool, whoami } from "personal-mcp";
import { z } from "zod";

const addNote = defineTool({
	name: "add_note",
	description: "Saves a note.",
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
# .dev.vars, for local development
ALLOWED_GITHUB_USERS=octocat, monalisa
```

In production, store it as a secret:

```sh
npx wrangler secret put ALLOWED_GITHUB_USERS
# enter: octocat,monalisa
```

The server refuses every request while the value is missing, empty or contains something that is not a GitHub username. It reads the value on every request, so removing a name cuts that account off at once, even with tokens issued earlier.

### Tools

`defineTool` takes:

| Field | Description |
| --- | --- |
| `name` | Unique name: letters, digits, `_`, `-` and `.` |
| `description` | What the tool does. The model reads this. |
| `input` | Optional schema, such as `z.object({ ... })`. The input is validated before `run` is called. |
| `title`, `annotations` | Optional display name and hints such as `{ readOnlyHint: true }` |
| `run(input, context)` | Does the work. `context.user` is the signed-in GitHub account (`login`, `name`). `context.env` holds the Worker's bindings and secrets. |

`run` can return a string, any JSON value, or an MCP `CallToolResult`. If it throws, the client receives an error result.

`env` is typed as the `Env` that `wrangler types` generates. To use another type, annotate the context: `run: (input, context: ToolContext<MyEnv>) => ...`.

`whoami` is included as an example. It returns the signed-in account.

### API keys for your tools

Store them as Worker secrets and read them from `env`:

```sh
npx wrangler secret put WEATHER_API_KEY
```

For local development, put the same name in `.dev.vars`.

## Configuration

`createPersonalMcp` options:

| Option | Required | Description |
| --- | --- | --- |
| `name` | yes | Server name shown to MCP clients and on the approval page |
| `tools` | yes | Tools created with `defineTool` |
| `description` | no | One line shown on the approval page |
| `version` | no | Version reported to MCP clients. Defaults to `0.0.0`. |

The Worker needs these bindings and secrets:

| Name | Kind | Description |
| --- | --- | --- |
| `OAUTH_KV` | KV namespace | Stores OAuth clients, grants and tokens |
| `ALLOWED_GITHUB_USERS` | secret | Comma-separated GitHub usernames allowed to connect |
| `GITHUB_CLIENT_ID` | secret | From your GitHub OAuth app |
| `GITHUB_CLIENT_SECRET` | secret | From your GitHub OAuth app |
| `COOKIE_ENCRYPTION_KEY` | secret | At least 32 random characters, for example `openssl rand -hex 32` |
| `MCP_RESOURCE` | variable, optional | Public URL of the MCP endpoint. Defaults to `<request origin>/mcp`. |

The Worker needs the `nodejs_compat` and `global_fetch_strictly_public` compatibility flags. Projects created with `create-personal-mcp` already have them.

## GitHub OAuth app

Create one in GitHub under Settings > Developer settings > OAuth Apps, with the authorization callback URL set to `<your server URL>/callback`. Use one app for local development (`http://localhost:8788/callback`) and another for production.

The server asks GitHub for no scopes. It reads only the public profile of the account that signs in.

## How a client connects

1. The MCP client registers itself and opens `/authorize` in the browser.
2. You see the approval page with the client's name and where access will be sent. Approve only connections you started yourself.
3. You sign in with GitHub.
4. If your account is on the allowlist, the client receives a token for `/mcp`. Otherwise the sign-in stops with "Access denied".

Approvals are remembered in the browser for 30 days per client.

## Before production

- `ALLOWED_GITHUB_USERS` lists only accounts you control. If you rename a GitHub account, update it: someone else can take the old name.
- Your Cloudflare and GitHub accounts use two-factor authentication.
- Cloudflare API tokens you create have only the permissions they need.
- Production uses its own GitHub OAuth app with an `https` callback URL.
- `COOKIE_ENCRYPTION_KEY` in production is a new random value set with `wrangler secret put`.
- `.dev.vars` is not committed. API keys for tools are secrets, not code.
- Every tool is safe for anyone in `ALLOWED_GITHUB_USERS` to run. Treat tool input from the model as untrusted.
- To cut off an account, remove it with `wrangler secret put ALLOWED_GITHUB_USERS`. Its tokens stop working at once.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test            # unit tests
pnpm test:api        # API tests in the Workers runtime
pnpm build
pnpm test:template   # generate a project and run its type check and tests
```

CI runs all of these on every pull request and on pushes to `main`. Dependabot proposes dependency updates weekly.

## License

MIT
