import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// An agy agent without a tools list gets a reduced built-in toolset, so only "none" may select the private agent.
it.each([["none", true], ["blocked", false], ["preferMcp", false], ["all", false]] as const)("selects the private agent for agy only when nativeTools is %s", async (nativeTools, selected) => {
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

interface PrivateHome {
	agent: string | null;
	hooks: { [group: string]: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } } | null;
	mcp: string | null;
	mcpMode: number | null;
	leakedMcpVariable: boolean;
	/** Entries of the private home's `config` directory. */
	entries: string[];
}

/** Builds the private Gemini home for `nativeTools` over a user configuration that holds its own agent, hooks and MCP servers. */
function privateHome(nativeTools: string, mcpConfig?: string) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-environment-"));
	const config = path.join(root, "gemini", "config");
	fs.mkdirSync(path.join(config, "agents"), { recursive: true });
	fs.writeFileSync(path.join(config, "hooks.json"), "USER_HOOKS");
	fs.writeFileSync(path.join(config, "mcp_config.json"), "USER_MCP");
	fs.writeFileSync(path.join(config, "agents", "own.md"), "USER_AGENT");
	fs.mkdirSync(path.join(config, "skills", "own-skill"), { recursive: true });
	fs.writeFileSync(path.join(config, "skills", "own-skill", "SKILL.md"), "USER_SKILL");
	fs.writeFileSync(path.join(config, "skills.json"), "{}");
	fs.writeFileSync(path.join(config, "AGENTS.md"), "USER_RULES");
	fs.writeFileSync(path.join(config, "config.json"), "{}");
	const entry = fileURLToPath(new URL("../src/acp/gemini-home.mjs", import.meta.url));
	const script = `
		import fs from 'node:fs'; import path from 'node:path';
		import { isolatedGeminiEnvironment } from ${JSON.stringify(new URL(`file://${entry}`).href)};
		const env = isolatedGeminiEnvironment({...process.env, GEMINI_HOME:${JSON.stringify(path.join(root, "gemini"))}, PI_ANTIGRAVITY_NATIVE_TOOLS:${JSON.stringify(nativeTools)}${mcpConfig ? `, PI_ANTIGRAVITY_MCP_CONFIG:${JSON.stringify(mcpConfig)}` : ""}});
		const config = path.join(env.GEMINI_HOME, 'config');
		const read = (name) => fs.existsSync(path.join(config, name)) ? fs.readFileSync(path.join(config, name), 'utf8') : null;
		const hooks = read('hooks.json');
		console.log(JSON.stringify({ agent: read('agents/pi-client.md'), hooks: hooks && JSON.parse(hooks), mcp: read('mcp_config.json'),
			mcpMode: fs.existsSync(path.join(config, 'mcp_config.json')) ? fs.statSync(path.join(config, 'mcp_config.json')).mode & 0o777 : null,
			leakedMcpVariable: 'PI_ANTIGRAVITY_MCP_CONFIG' in env, entries: fs.readdirSync(config) }));
	`;
	// SAFETY: the script prints one PrivateHome object as JSON.
	const home = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })) as PrivateHome;
	return { home, config, root };
}

it.each([["none", true, true], ["blocked", false, true], ["preferMcp", false, false], ["all", false, false]] as const)(
	"gives nativeTools %s its agent and deny hook privately, keeping the user's configuration untouched",
	(nativeTools, lean, denied) => {
		const { home, config, root } = privateHome(nativeTools);
		try {
			if (lean) {
				expect(home.agent).toContain("excludeDefaultComponents: true");
				// Any tools list restores Antigravity's default components.
				expect(home.agent).not.toMatch(/^tools:/mu);
			} else {
				expect(home.agent).toBeNull();
			}
			expect(home.hooks === null).toBe(!denied);
			expect(home.mcp).toBeNull();
			expect(fs.readFileSync(path.join(config, "hooks.json"), "utf8")).toBe("USER_HOOKS");
			expect(fs.readFileSync(path.join(config, "mcp_config.json"), "utf8")).toBe("USER_MCP");
			expect(fs.readFileSync(path.join(config, "agents", "own.md"), "utf8")).toBe("USER_AGENT");
			expect(fs.existsSync(path.join(config, "agents", "pi-client.md"))).toBe(false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	},
);

it("leaves out the user's global rules and skills, which Pi already sends, and links the rest of the configuration", () => {
	const { home, root } = privateHome("preferMcp");
	try {
		expect(home.entries).toContain("config.json");
		for (const name of ["AGENTS.md", "skills", "skills.json"]) expect(home.entries).not.toContain(name);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("denies Antigravity's built-in tools and lets MCP tools through", () => {
	const { home, root } = privateHome("blocked");
	try {
		const [group] = Object.values(home.hooks!);
		const entry = group!.PreToolUse[0]!;
		const hook = entry.hooks[0]!;
		const deny = new RegExp(entry.matcher, "u");
		const builtIn = ["read_file", "run_command", "manage_task", "update_steps", "send_message", "schedule", "invoke_subagent", "define_subagent",
			"manage_subagents", "write_file", "edit_file", "search_web", "run_workflow", "swarm", "ask_question", "call_mcp_tool", "list_resources", "read_resource"];
		for (const name of builtIn) expect(deny.test(name), name).toBe(true);
		expect(deny.test("mcp_pi-bridge_pi_read")).toBe(false);
		// A hook that does not print a decision fails open, so the command must print the denial itself.
		expect(JSON.parse(execFileSync("/bin/sh", ["-c", hook.command], { encoding: "utf8" }))).toMatchObject({ decision: "deny" });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("writes Pi's tool server to a private MCP configuration and keeps its token out of the agent's environment", () => {
	const mcpConfig = JSON.stringify({ mcpServers: { "pi-bridge": { serverUrl: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer secret" }, timeoutSeconds: 3600 } } });
	const { home, root } = privateHome("all", mcpConfig);
	try {
		expect(home.mcp).toBe(mcpConfig);
		expect(home.mcpMode).toBe(0o600);
		expect(home.leakedMcpVariable).toBe(false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
