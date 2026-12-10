# {{WORKER_NAME}}

Your own remote MCP server on Cloudflare Workers.
Only the GitHub accounts listed in `allowlist` in `src/index.ts` can connect.

## Develop locally

```sh
cp .dev.vars.example .dev.vars   # fill in a GitHub OAuth app for http://localhost:8788/callback
npm run dev
```

Connect an MCP client to `http://localhost:8788/mcp`.

Run the tests with `npm test`. They start the server in the Workers runtime.

## Add a tool

```ts
import { createPersonalMcp, defineTool, whoami } from "personal-mcp";
import { z } from "zod";

const forecast = defineTool({
	name: "forecast",
	description: "Returns the weather forecast for a city.",
	input: z.object({ city: z.string() }),
	run: async ({ city }, { env }) => {
		const response = await fetch(`https://api.example.com/forecast?city=${encodeURIComponent(city)}`, {
			headers: { Authorization: `Bearer ${env.WEATHER_API_KEY}` },
		});
		return await response.json();
	},
});

export default createPersonalMcp({
	name: "{{WORKER_NAME}}",
	allowlist: {{ALLOWLIST}},
	tools: [whoami, forecast],
});
```

Store API keys as secrets, never in code: `npx wrangler secret put WEATHER_API_KEY` (and in `.dev.vars` for local development). Run `npm run cf-typegen` to add them to the `Env` type.

## Deploy

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put COOKIE_ENCRYPTION_KEY
npm run deploy
```

Use a separate GitHub OAuth app for production, with the callback URL `https://{{WORKER_NAME}}.<your-subdomain>.workers.dev/callback`.

More: https://github.com/TomPenguin/personal-mcp#readme
