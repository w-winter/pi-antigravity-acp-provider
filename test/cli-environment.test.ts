import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// An agy agent without a tools list gets a reduced built-in toolset, so only "none" may select the private agent.
it.each([["none", true], ["all", false]] as const)("selects the private agent for agy only when nativeTools is %s", async (nativeTools, selected) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agent-args-"));
	const supervisor = fileURLToPath(new URL("../src/acp/supervisor.mjs", import.meta.url));
	const agent = fileURLToPath(new URL("./fixtures/argv-agent.mjs", import.meta.url));
	const child = spawn(process.execPath, [supervisor, "--cli", process.execPath, agent], {
		env: { ...process.env, HOME: root, GEMINI_HOME: path.join(root, "gemini"), PI_ANTIGRAVITY_NATIVE_TOOLS: nativeTools },
		stdio: ["pipe", "pipe", "ignore"],
	});
	try {
		const [line] = await once(readline.createInterface({ input: child.stdout }), "line");
		// SAFETY: the fixture prints its argument array as JSON.
		const args = JSON.parse(String(line)) as string[];
		expect(args).toContain("--gemini-dir");
		expect(args.includes("--agent")).toBe(selected);
	} finally {
		child.stdin.end();
		await once(child, "exit");
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("creates the tools-only agent and deny hook privately, keeping the user's native configuration untouched", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-environment-"));
	const source = path.join(root, "gemini");
	const config = path.join(source, "config");
	fs.mkdirSync(path.join(config, "agents"), { recursive: true });
	fs.writeFileSync(path.join(config, "hooks.json"), "USER_HOOKS");
	fs.writeFileSync(path.join(config, "mcp_config.json"), "USER_MCP");
	fs.writeFileSync(path.join(config, "agents", "own.md"), "USER_AGENT");
	const entry = fileURLToPath(new URL("../src/acp/gemini-home.mjs", import.meta.url));
	const script = `
		import fs from 'node:fs'; import path from 'node:path';
		import { isolatedGeminiEnvironment } from ${JSON.stringify(new URL(`file://${entry}`).href)};
		const env = isolatedGeminiEnvironment({...process.env, GEMINI_HOME:${JSON.stringify(source)}, PI_ANTIGRAVITY_NATIVE_TOOLS:'none'});
		const config = path.join(env.GEMINI_HOME, 'config');
		const agent = fs.readFileSync(path.join(config, 'agents', 'pi-client.md'),'utf8');
		const hooks = JSON.parse(fs.readFileSync(path.join(config,'hooks.json'),'utf8'));
		console.log(JSON.stringify({agent, hooks, mcpExists:fs.existsSync(path.join(config,'mcp_config.json'))}));
	`;
	try {
		const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
		expect(output).toContain("tools: []");
		expect(output).toContain("manage_task");
		expect(output).toContain('"mcpExists":false');
		expect(fs.readFileSync(path.join(config, "hooks.json"), "utf8")).toBe("USER_HOOKS");
		expect(fs.readFileSync(path.join(config, "agents", "own.md"), "utf8")).toBe("USER_AGENT");
		expect(fs.existsSync(path.join(config, "agents", "pi-client.md"))).toBe(false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
