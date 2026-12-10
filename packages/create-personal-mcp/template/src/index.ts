import { createPersonalMcp, whoami } from "personal-mcp";

const mcp = createPersonalMcp({
	name: "{{WORKER_NAME}}",
	// GitHub usernames allowed to connect. The server refuses to start when this is empty.
	allowlist: {{ALLOWLIST}},
	tools: [whoami],
});

// The class name must match `class_name` in wrangler.jsonc.
export const PersonalMcpAgent = mcp.McpAgent;
export default mcp.worker;
