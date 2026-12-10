/** The package manager the user runs the CLI with, which decides the commands printed in the next steps. */
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** What the next steps refer to: the project directory, the Worker name and the package manager. */
export interface NextStepsOptions {
	readonly dir: string;
	readonly workerName: string;
	readonly packageManager: PackageManager;
}

function run(pm: PackageManager, script: string): string {
	return `${pm} run ${script}`;
}

function exec(pm: PackageManager): string {
	switch (pm) {
		case "npm": {
			return "npx";
		}
		case "pnpm": {
			return "pnpm exec";
		}
		case "yarn": {
			return "yarn";
		}
		case "bun": {
			return "bunx";
		}
	}
}

/**
 * Returns the instructions printed after a project is created: install, try the tools locally, check the
 * production build, run the pre-deploy check, and deploy, which the user does themselves.
 */
export function nextSteps({ dir, workerName, packageManager: pm }: NextStepsOptions): string {
	const productionUrl = `https://${workerName}.<your-subdomain>.workers.dev`;
	const x = exec(pm);
	return `
Next steps (nothing has been deployed)

1. Install dependencies
   cd ${dir}
   ${pm} install

2. Create two GitHub OAuth apps (GitHub > Settings > Developer settings > OAuth Apps)
   Local:      Authorization callback URL https://localhost:8788/callback
   Production: Authorization callback URL ${productionUrl}/callback

3. Try your tools locally at https://localhost:8788
   Create a trusted certificate once (https://github.com/FiloSottile/mkcert):
     mkcert -install
     mkdir -p .certs && mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost 127.0.0.1 ::1
   ${run(pm, "dev:local")}     # without sign-in, for quick tries
   Connect an MCP client to https://localhost:8788/mcp

4. Check the production build locally, with GitHub sign-in
   Fill in .env.local: the local OAuth app, and a key from: openssl rand -hex 32
   (ALLOWED_GITHUB_USERS is already set to the usernames you entered.)
   ${run(pm, "preview")}       # the exact build that is deployed
   (${run(pm, "dev")} runs the development server with sign-in.)

5. Check before deploying
   ${x} cf auth login
   ${run(pm, "check")}         # PASS / FAIL / UNKNOWN per item, never deploys

6. Deploy yourself
   Write the production secrets to .secrets.production (git ignores it):
     ALLOWED_GITHUB_USERS=octocat,monalisa
     GITHUB_CLIENT_ID=...        # production OAuth app
     GITHUB_CLIENT_SECRET=...
     COOKIE_ENCRYPTION_KEY=...   # a new value from: openssl rand -hex 32
   ${x} cf deploy --secrets-file .secrets.production
   Then delete .secrets.production. To change a secret later:
   ${x} cf workers secrets update ALLOWED_GITHUB_USERS --worker ${workerName}

7. Connect your MCP client to
   ${productionUrl}/mcp
`;
}

/** The checklist printed after a project is created, to go through before using the server in production. */
export const SECURITY_CHECKLIST = `
Before you use it in production

[ ] ALLOWED_GITHUB_USERS lists only accounts you control.
    If you rename a GitHub account, update it: someone else can take the old name.
[ ] Your Cloudflare and GitHub accounts use two-factor authentication.
[ ] Cloudflare API tokens you create have only the permissions they need.
[ ] Production uses its own GitHub OAuth app, with the https callback URL above.
[ ] COOKIE_ENCRYPTION_KEY in production is a new random value, set as a secret.
[ ] .env.local, .secrets.production and .certs are not committed. API keys for your tools are secrets, not code.
[ ] Only src/index.ts is deployed. Never deploy with --mode local-dev.
[ ] Every tool is safe for anyone in ALLOWED_GITHUB_USERS to run. Treat tool input from the model as untrusted.
[ ] On the approval page, approve only connections you started yourself.
[ ] To cut off an account, remove it with cf workers secrets update ALLOWED_GITHUB_USERS. Its tokens stop working at once.
`;

/* v8 ignore start -- the unit tests of this file */
if (import.meta.vitest) {
	const { describe, expect, it } = import.meta.vitest;

	describe("nextSteps", () => {
		it("lists install, local tries, the production build, the check and deployment with npm", () => {
			const text = nextSteps({ dir: "my-mcp", workerName: "my-mcp", packageManager: "npm" });
			expect(text).toContain("nothing has been deployed");
			expect(text).toContain("cd my-mcp");
			expect(text).toContain("npm install");
			expect(text).toContain("https://localhost:8788/callback");
			expect(text).toContain("https://my-mcp.<your-subdomain>.workers.dev/callback");
			expect(text).toContain("npm run dev");
			expect(text).toContain("https://localhost:8788/mcp");
			expect(text).toContain("npm run dev:local");
			expect(text).toContain("mkcert -install");
			expect(text).toContain("npx cf auth login");
			expect(text).toContain("npx cf deploy --secrets-file .secrets.production");
			expect(text).toContain("npx cf workers secrets update ALLOWED_GITHUB_USERS --worker my-mcp");
			const secrets = ["ALLOWED_GITHUB_USERS", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "COOKIE_ENCRYPTION_KEY"];
			expect(secrets.filter((secret) => !text.includes(`${secret}=`))).toEqual([]);
			expect(text).toContain("https://my-mcp.<your-subdomain>.workers.dev/mcp");
			const order = ["npm run dev:local", "npm run preview", "npm run check", "npx cf deploy"].map((command) => text.indexOf(command));
			expect(order.every((position, index) => position > (order[index - 1] ?? -1))).toBe(true);
			expect(text).toContain("Deploy yourself");
		});

		it.each([
			["pnpm", "pnpm install", "pnpm run check", "pnpm exec cf deploy"],
			["yarn", "yarn install", "yarn run check", "yarn cf deploy"],
			["bun", "bun install", "bun run check", "bunx cf deploy"],
		] as const)("uses %s commands", (packageManager, install, dev, secret) => {
			const text = nextSteps({ dir: ".", workerName: "x", packageManager });
			expect(text).toContain(install);
			expect(text).toContain(dev);
			expect(text).toContain(secret);
			expect(text).not.toContain("npx ");
		});
	});

	describe("SECURITY_CHECKLIST", () => {
		it("covers the allowlist, OAuth apps, secrets, account security, tools and revocation", () => {
			const topics = [
				"ALLOWED_GITHUB_USERS",
				"two-factor authentication",
				"Cloudflare API tokens",
				"own GitHub OAuth app",
				"COOKIE_ENCRYPTION_KEY",
				".env.local, .secrets.production and .certs are not committed",
				"--mode local-dev",
				"untrusted",
				"approval page",
				"Its tokens stop working",
			];
			expect(topics.filter((topic) => !SECURITY_CHECKLIST.includes(topic))).toEqual([]);
			expect(SECURITY_CHECKLIST.match(/\[ \]/g)).toHaveLength(10);
		});
	});
}
