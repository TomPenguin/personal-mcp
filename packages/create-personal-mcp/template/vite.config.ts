import { existsSync, readFileSync, type Stats, unwatchFile, watchFile } from "node:fs";
import { createRequire } from "node:module";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";

// The local server always runs at https://localhost:8788, so OAuth callback URLs stay the same.
const PORT = 8788;
const CERT = ".certs/localhost.pem";
const KEY = ".certs/localhost-key.pem";

function certificate() {
	if (!existsSync(CERT) || !existsSync(KEY)) {
		// eslint-disable-next-line functional/no-throw-statements -- Vite stops and shows the message only when the config throws.
		throw new Error(
			`No certificate for https://localhost:${PORT}. Create it once with mkcert:\n` +
				`  mkcert -install\n  mkdir -p .certs && mkcert -cert-file ${CERT} -key-file ${KEY} localhost 127.0.0.1 ::1`,
		);
	}
	return { cert: readFileSync(CERT), key: readFileSync(KEY) };
}

/* eslint-disable security/detect-non-literal-fs-filename -- the watched path is the package.json of the installed personal-mcp */
/**
 * Restarts the local server when personal-mcp is installed again, for example after `npm install`
 * or `npm update`. The server bundles its packages once when it starts, so without the restart it
 * would keep running the copy of personal-mcp it started with.
 */
function restartWhenPersonalMcpChanges(): Plugin {
	return {
		name: "restart-when-personal-mcp-changes",
		apply: "serve",
		configureServer(server) {
			const manifest = createRequire(import.meta.url).resolve("personal-mcp/package.json");
			const onChange = (current: Stats) => {
				// The package is removed for a moment while it is installed again. Wait for the new copy.
				if (current.ino === 0) return;
				unwatchFile(manifest, onChange);
				server.config.logger.info("personal-mcp changed. Restarting the server with the new copy.", { timestamp: true });
				// Gives the installer a moment to finish writing the package, then bundles it again.
				setTimeout(() => {
					void server.restart(true);
				}, 1000);
			};
			watchFile(manifest, { interval: 1000 }, onChange);
			server.httpServer?.once("close", () => {
				unwatchFile(manifest, onChange);
			});
		},
	};
}
/* eslint-enable security/detect-non-literal-fs-filename -- other files are read only from fixed paths */

export default defineConfig(({ command }) => {
	// `npm run dev` and `npm run preview` serve at the same https URL.
	const local = { host: "localhost", port: PORT, strictPort: true, https: command === "serve" ? certificate() : undefined };
	return { plugins: [cloudflare(), restartWhenPersonalMcpChanges()], server: local, preview: local };
});
