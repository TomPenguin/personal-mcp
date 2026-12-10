import { createPersonalMcp } from "personal-mcp";
import { TOOL_CALL_LIMIT } from "./limits.js";
import { tools } from "./tools/index.js";

// The deployed server. Only the GitHub accounts in the ALLOWED_GITHUB_USERS secret can connect.
export default createPersonalMcp({
	name: "{{WORKER_NAME}}",
	tools,
	rateLimit: TOOL_CALL_LIMIT,
});
