import { createPersonalMcp, whoami } from "personal-mcp";

// Only the GitHub accounts listed in the ALLOWED_GITHUB_USERS secret can connect.
export default createPersonalMcp({
	name: "{{WORKER_NAME}}",
	// Add your own tools here. See README.md.
	tools: [whoami],
});
