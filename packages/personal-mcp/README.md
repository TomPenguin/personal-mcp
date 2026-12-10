# personal-mcp

Put your own MCP server on Cloudflare Workers, reachable only by the GitHub accounts you choose.

```ts
import { createPersonalMcp, defineTool } from "personal-mcp";
import { z } from "zod";

const searchNotes = defineTool({
	name: "search_notes",
	description: "Searches your notes.",
	effect: "read",
	input: z.object({ query: z.string() }),
	run: async ({ query }, { env }) => searchWith(env.NOTES_API_KEY, query),
});

export default createPersonalMcp({ name: "my-mcp", tools: [searchNotes] });
```

| Entry | Use |
| --- | --- |
| `personal-mcp` | `createPersonalMcp`, `defineTool`, `defineRoute`, `whoami` |
| `personal-mcp/testing` | `callTool`, `listTool` and `confirmationMessage` to test a tool without signing in |
| `personal-mcp/dev` | `createDevMcp`, a server without sign-in for local development only. Never deploy it. |

## Build tools with an AI coding agent

Create a project with `npm create personal-mcp@latest`. It includes an `AGENTS.md` for coding agents. Add a tool with `npm run add-tool -- <name> <read|write|destructive>`, let the agent implement it and its test, check with `npm run typecheck && npm test`, and try it with `npm run dev:local`.

Documentation: https://github.com/TomPenguin/personal-mcp#readme
