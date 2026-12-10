export interface NextStepsOptions {
	dir: string;
	workerName: string;
	packageManager: "npm" | "pnpm" | "yarn" | "bun";
}

function run(pm: NextStepsOptions["packageManager"], script: string): string {
	return pm === "npm" ? `npm run ${script}` : `${pm} ${script}`;
}

function exec(pm: NextStepsOptions["packageManager"]): string {
	return pm === "npm" ? "npx" : pm === "pnpm" ? "pnpm exec" : pm === "yarn" ? "yarn" : "bunx";
}

export function nextSteps({ dir, workerName, packageManager: pm }: NextStepsOptions): string {
	const prodUrl = `https://${workerName}.<your-subdomain>.workers.dev`;
	const x = exec(pm);
	return `
Next steps (nothing has been deployed)

1. Install dependencies
   cd ${dir}
   ${pm} install

2. Create two GitHub OAuth apps (GitHub > Settings > Developer settings > OAuth Apps)
   Local:      Authorization callback URL http://localhost:8788/callback
   Production: Authorization callback URL ${prodUrl}/callback

3. Try it locally
   Fill in .dev.vars: the local OAuth app, and a key from: openssl rand -hex 32
   (ALLOWED_GITHUB_USERS is already set to the usernames you entered.)
   ${run(pm, "dev")}
   Connect an MCP client to http://localhost:8788/mcp

4. Deploy to Cloudflare
   ${x} wrangler login
   ${x} wrangler secret put ALLOWED_GITHUB_USERS     # comma-separated, e.g. octocat,monalisa
   ${x} wrangler secret put GITHUB_CLIENT_ID        # production OAuth app
   ${x} wrangler secret put GITHUB_CLIENT_SECRET
   ${x} wrangler secret put COOKIE_ENCRYPTION_KEY   # a new value from: openssl rand -hex 32
   ${run(pm, "deploy")}

5. Connect your MCP client to
   ${prodUrl}/mcp
`;
}

export const SECURITY_CHECKLIST = `
Before you use it in production

[ ] ALLOWED_GITHUB_USERS lists only accounts you control.
    If you rename a GitHub account, update it: someone else can take the old name.
[ ] Your Cloudflare and GitHub accounts use two-factor authentication.
[ ] Cloudflare API tokens you create have only the permissions they need.
[ ] Production uses its own GitHub OAuth app, with the https callback URL above.
[ ] COOKIE_ENCRYPTION_KEY in production is a new random value, set with wrangler secret put.
[ ] .dev.vars is not committed. API keys for your tools are set with wrangler secret put, not written in code.
[ ] Every tool is safe for anyone in ALLOWED_GITHUB_USERS to run. Treat tool input from the model as untrusted.
[ ] On the approval page, approve only connections you started yourself.
[ ] To cut off an account, remove it with wrangler secret put ALLOWED_GITHUB_USERS. Its tokens stop working at once.
`;
