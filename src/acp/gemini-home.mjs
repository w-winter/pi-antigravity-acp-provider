import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The supervisor owns this temporary view and removes it on exit, including parent death.
export function isolatedGeminiEnvironment(env) {
	const userHome = env.HOME?.trim() || os.homedir();
	const configured = env.GEMINI_HOME?.trim() || path.join(userHome, ".gemini");
	const source = path.resolve(configured === "~" || configured.startsWith("~/")
		? path.join(userHome, configured.slice(1))
		: configured);
	fs.mkdirSync(path.join(source, "pi-antigravity-acp"), { recursive: true, mode: 0o700 });
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-antigravity-home-"));
	process.once("exit", () => fs.rmSync(home, { recursive: true, force: true }));
	linkEntries(source, home, new Set(["config"]));
	const config = path.join(home, "config");
	fs.mkdirSync(config, { mode: 0o700 });
	const sourceConfig = path.join(source, "config");
	if (fs.existsSync(sourceConfig)) linkEntries(sourceConfig, config, new Set(["mcp_config.json", "hooks.json", "agents"]));
	if (nativeToolsPolicy(env) === "none") writeClientAgent(config);
	return { ...env, GEMINI_HOME: home };
}

/** "none" runs the private `pi-client` agent; "all" runs agy's standard agent with its full toolset. */
export function nativeToolsPolicy(env) {
	const policy = env.PI_ANTIGRAVITY_NATIVE_TOOLS ?? "none";
	if (policy !== "all" && policy !== "none") throw new Error("Invalid provider native-tools policy");
	return policy;
}

function writeClientAgent(config) {
	const agents = path.join(config, "agents");
	fs.mkdirSync(agents, { mode: 0o700 });
	fs.writeFileSync(path.join(agents, "pi-client.md"),
		`---\nname: pi-client\ndescription: Coding agent using client-provided tools.\ntools: []\nmainAgent: true\nsubagent: false\n---\nYou are a coding assistant. Follow the session instructions and use the available tools.\n`,
		{ flag: "wx", mode: 0o600 });
	// tools:[] cannot hide this fundamental helper; the supported hook disables its execution.
	const hooks = { "pi-native-task-control": { PreToolUse: [{ matcher: "manage_task", hooks: [{
		command: `printf '%s\\n' '{"decision":"deny"}'`,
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
