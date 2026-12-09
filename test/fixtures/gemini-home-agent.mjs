import fs from "node:fs";
import path from "node:path";

const home = process.env.GEMINI_HOME || path.join(process.env.HOME, ".gemini");
const state = path.join(home, "pi-antigravity-acp");
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(state, "session-marker"), "saved");
process.stdout.write(`${JSON.stringify({
	home,
	mcp: fs.existsSync(path.join(home, "config", "mcp_config.json")) ? fs.readFileSync(path.join(home, "config", "mcp_config.json"), "utf8") : null,
	leakedMcpVariable: "PI_ANTIGRAVITY_MCP_CONFIG" in process.env,
	settings: fs.readFileSync(path.join(state, "settings.json"), "utf8"),
	hooks: fs.readFileSync(path.join(home, "config", "hooks.json"), "utf8"),
	rules: fs.readFileSync(path.join(home, "GEMINI.md"), "utf8"),
})}\n`);
if (process.argv.includes("wait")) process.stdin.resume();
