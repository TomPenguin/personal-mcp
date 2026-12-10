import { createPersonalMcp, whoami } from "personal-mcp";

export default createPersonalMcp({
	name: "{{WORKER_NAME}}",
	// GitHub usernames allowed to connect. The server does not start without at least one.
	allowlist: {{ALLOWLIST}},
	// Add your own tools here. See README.md.
	tools: [whoami],
});
