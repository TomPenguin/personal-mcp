# {{WORKER_NAME}}

A personal remote MCP server on Cloudflare Workers, created with `create-personal-mcp`.
Only the GitHub accounts listed in `allowlist` in `src/index.ts` can connect.

- Local development: `npm run dev`, then connect an MCP client to `http://localhost:8788/mcp`
- Add tools: edit `tools` in `src/index.ts`
- Setup, deployment and the security checklist: https://github.com/TomPenguin/personal-mcp#readme
