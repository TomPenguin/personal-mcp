export interface NextStepsOptions {
	dir: string;
	workerName: string;
	packageManager: "npm" | "pnpm" | "yarn" | "bun";
}

function run(pm: NextStepsOptions["packageManager"], script: string): string {
	return pm === "npm" ? `npm run ${script}` : `${pm} ${script}`;
}

export function nextSteps({ dir, workerName, packageManager: pm }: NextStepsOptions): string {
	const prodUrl = `https://${workerName}.<your-subdomain>.workers.dev`;
	return `
Next steps

1. Install dependencies
   cd ${dir}
   ${pm} install

2. Create two GitHub OAuth apps (GitHub > Settings > Developer settings > OAuth Apps)
   Local:      callback URL http://localhost:8788/callback
   Production: callback URL ${prodUrl}/callback

3. Try it locally
   cp .dev.vars.example .dev.vars      # fill in the local OAuth app and a key from: openssl rand -hex 32
   ${run(pm, "dev")}
   npx @modelcontextprotocol/inspector  # connect to http://localhost:8788/mcp

4. Deploy to Cloudflare (run these yourself)
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV   # put the printed id into wrangler.jsonc
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put COOKIE_ENCRYPTION_KEY
   npx wrangler deploy

5. Connect your MCP client to
   ${prodUrl}/mcp
`;
}

export const SECURITY_CHECKLIST = `
Security checklist before you go to production

[ ] The allowlist in src/index.ts lists only accounts you control.
    If you rename your GitHub account, update the allowlist: someone else can claim the old name.
[ ] Production uses its own GitHub OAuth app with an https callback URL.
[ ] COOKIE_ENCRYPTION_KEY is a fresh random value (openssl rand -hex 32), set with wrangler secret put.
[ ] .dev.vars and other secrets are not committed.
[ ] GitHub scopes are the minimum you need (default: read:user).
[ ] Every tool is safe to run for anyone on the allowlist. Treat tool input from the model as untrusted.
[ ] On the approval page, approve only connections you started yourself, after checking the redirect URIs.
[ ] To cut off an account, remove it from the allowlist and redeploy. Its existing tokens stop working.
`;
