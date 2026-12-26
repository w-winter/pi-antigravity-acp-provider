import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Environment variable carrying the private `mcp_config.json` contents, including the bridge's bearer token. */
const MCP_CONFIG_VARIABLE = "PI_ANTIGRAVITY_MCP_CONFIG";
/**
 * Matches every tool name that does not start with `mcp_`, the prefix of MCP tools such as Pi's
 * `mcp_pi-bridge_pi_read`. Hook matchers are RE2 expressions, which have no negative lookahead.
 */
const BUILT_IN_TOOL_MATCHER = "^(?:[^m]|m[^c]|mc[^p]|mcp[^_]).*$";
/** The denial reason the model reads. It is printed inside single quotes, so it must not contain one. */
const BUILT_IN_TOOL_DENIAL = "Built-in Antigravity tools are disabled in this session. Use the MCP tools instead.";
// The provider supplies the MCP and agent settings. Pi supplies the global rules and skills.
const EXCLUDED_CONFIG_ENTRIES = new Set(["mcp_config.json", "hooks.json", "agents", "AGENTS.md", "GEMINI.md", "skills", "skills.json"]);

// The supervisor owns this temporary view and removes it on exit, including parent death.
export function isolatedGeminiEnvironment(env) {
	const userHome = env.HOME?.trim() || os.homedir();
	const configured = env.GEMINI_HOME?.trim() || path.join(userHome, ".gemini");
	const source = path.resolve(configured === "~" || configured.startsWith("~/")
		? path.join(userHome, configured.slice(1))
		: configured);
	fs.mkdirSync(path.join(source, "pi-antigravity-acp"), { recursive: true, mode: 0o700 });
	const { PI_ANTIGRAVITY_PRIVATE_HOME: privateHome, [MCP_CONFIG_VARIABLE]: mcpConfig, PI_ANTIGRAVITY_SKILLS_CONFIG: skillsConfig, ...agentEnv } = env;
	const home = privateHome ?? fs.mkdtempSync(path.join(os.tmpdir(), "pi-antigravity-home-"));
	// agy includes this path in the prompt. Only the supervisor that creates the directory may remove it.
	if (privateHome !== undefined) fs.mkdirSync(home, { mode: 0o700 });
	process.once("exit", () => fs.rmSync(home, { recursive: true, force: true }));
	linkEntries(source, home, new Set(["config"]));
	const config = path.join(home, "config");
	fs.mkdirSync(config, { mode: 0o700 });
	const sourceConfig = path.join(source, "config");
	if (fs.existsSync(sourceConfig)) linkEntries(sourceConfig, config, EXCLUDED_CONFIG_ENTRIES);
	if (skillsConfig) fs.writeFileSync(path.join(config, "skills.json"), skillsConfig, { flag: "wx", mode: 0o600 });
	// agy holds a server from this file to its configured call timeout, unlike one sent with the session.
	if (mcpConfig) fs.writeFileSync(path.join(config, "mcp_config.json"), mcpConfig, { flag: "wx", mode: 0o600 });
	const policy = nativeToolsPolicy(env);
	if (policy === "none") writeClientAgent(config);
	if (policy === "blocked" || policy === "none") writeBuiltInToolDenial(config);
	return { ...agentEnv, GEMINI_HOME: home };
}

/** "none" runs the private `pi-client` agent; "all", "preferMcp" and "blocked" run agy's standard agent. */
export function nativeToolsPolicy(env) {
	const policy = env.PI_ANTIGRAVITY_NATIVE_TOOLS ?? "all";
	if (policy !== "all" && policy !== "preferMcp" && policy !== "blocked" && policy !== "none") throw new Error("Invalid provider native-tools policy");
	return policy;
}

/**
 * Any `tools` key restores Antigravity's default components, so the agent omits it. Without them the agent
 * declares MCP tools and the MCP resource and task helpers that agy adds to every agent.
 */
function writeClientAgent(config) {
	const agents = path.join(config, "agents");
	fs.mkdirSync(agents, { mode: 0o700 });
	fs.writeFileSync(path.join(agents, "pi-client.md"),
		`---\nname: pi-client\ndescription: Coding agent using client-provided tools.\nmainAgent: true\nsubagent: false\nagents: []\nexcludeDefaultComponents: true\n---\nYou are a coding assistant. Follow the session instructions and use the available tools.\n`,
		{ flag: "wx", mode: 0o600 });
}

/** A hook that prints no decision fails open, so the command prints the denial itself. */
function writeBuiltInToolDenial(config) {
	const decision = JSON.stringify({ decision: "deny", reason: BUILT_IN_TOOL_DENIAL });
	const hooks = { "pi-built-in-tools": { PreToolUse: [{ matcher: BUILT_IN_TOOL_MATCHER, hooks: [{
		command: `printf '%s\\n' '${decision}'`,
	}] }] } };
	fs.writeFileSync(path.join(config, "hooks.json"), JSON.stringify(hooks), { flag: "wx", mode: 0o600 });
}

function linkEntries(source, destination, excluded) {
	for (const name of fs.readdirSync(source)) {
		if (excluded.has(name)) continue;
		const target = path.join(source, name);
		const type = fs.statSync(target).isDirectory() ? "junction" : "file";
		fs.symlinkSync(target, path.join(destination, name), type);
	}
}
