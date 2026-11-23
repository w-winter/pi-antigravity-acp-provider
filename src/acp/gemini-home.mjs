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
	// Login and conversations must persist in the original store, even on first use.
	fs.mkdirSync(path.join(source, "antigravity-acp"), { recursive: true, mode: 0o700 });
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-antigravity-home-"));
	process.once("exit", () => fs.rmSync(home, { recursive: true, force: true }));
	linkEntries(source, home, "config");
	const config = path.join(home, "config");
	fs.mkdirSync(config);
	const sourceConfig = path.join(source, "config");
	if (fs.existsSync(sourceConfig)) linkEntries(sourceConfig, config, "mcp_config.json");
	return { ...env, GEMINI_HOME: home };
}

function linkEntries(source, destination, excluded) {
	for (const name of fs.readdirSync(source)) {
		if (name === excluded) continue;
		const target = path.join(source, name);
		const type = fs.statSync(target).isDirectory() ? "junction" : "file";
		fs.symlinkSync(target, path.join(destination, name), type);
	}
}
