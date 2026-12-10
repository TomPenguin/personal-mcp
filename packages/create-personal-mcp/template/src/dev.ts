import { createDevMcp } from "personal-mcp/dev";
import { TOOL_CALL_LIMIT } from "./limits.js";
import { tools } from "./tools/index.js";

// Local development only: serves the same tools without GitHub sign-in.
// Started by `npm run dev:local`. Never deploy this entry point.
export default createDevMcp({
	name: "{{WORKER_NAME}}",
	tools,
	rateLimit: TOOL_CALL_LIMIT,
});
