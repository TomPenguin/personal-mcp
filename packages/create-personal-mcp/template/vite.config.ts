import { existsSync, readFileSync } from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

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

export default defineConfig(({ command }) => {
	// `npm run dev` and `npm run preview` serve at the same https URL.
	const local = { host: "localhost", port: PORT, strictPort: true, https: command === "serve" ? certificate() : undefined };
	return { plugins: [cloudflare()], server: local, preview: local };
});
