import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { AntigravityProcess } from "../src/acp/process.js";

const fixture = fileURLToPath(new URL("./fixtures/gemini-home-agent.mjs", import.meta.url));

describe("ACP MCP configuration isolation", () => {
	it.each(["default", "explicit"])("lists only Pi's tool server with the %s Gemini home and retains shared state", async (mode) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-isolation-test-"));
		const home = path.join(root, mode === "default" ? ".gemini" : "custom-gemini");
		const config = path.join(home, "config");
		const state = path.join(home, "pi-antigravity-acp");
		fs.mkdirSync(config, { recursive: true });
		fs.mkdirSync(state);
		const mcp = JSON.stringify({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } } });
		fs.writeFileSync(path.join(config, "mcp_config.json"), mcp);
		fs.writeFileSync(path.join(config, "hooks.json"), "{}");
		fs.writeFileSync(path.join(state, "settings.json"), '{"auth":{"type":"oauth-personal"}}');
		fs.writeFileSync(path.join(home, "GEMINI.md"), "Shared instructions");
		const env = { ...process.env, HOME: root, GEMINI_HOME: mode === "explicit" ? home : "" };
		const server = { type: "http" as const, name: "pi-bridge", url: "http://127.0.0.1:1/mcp", headers: [{ name: "Authorization", value: "Bearer secret" }] };
		const child = new AntigravityProcess({
			cwd: root, entryPath: fixture, args: ["wait"], env, nativeTools: "blocked", mcpServer: { server, callTimeoutMs: 3_600_000 },
		});
		const lines = readline.createInterface({ input: child.child.stdout });
		try {
			const line = await new Promise<string>((resolve, reject) => {
				lines.once("line", resolve);
				lines.once("close", () => reject(new Error("Agent exited before reporting its home")));
			});
			const reported: { home: string; mcp: string | null; leakedMcpVariable: boolean; settings: string; hooks: string; rules: string } = JSON.parse(line);
			expect(JSON.parse(reported.mcp!)).toEqual({ mcpServers: { "pi-bridge": { serverUrl: server.url, headers: { Authorization: "Bearer secret" }, timeoutSeconds: 3600 } } });
			expect(reported.leakedMcpVariable).toBe(false);
			expect(reported.settings).toBe(fs.readFileSync(path.join(state, "settings.json"), "utf8"));
			expect(reported.hooks).toContain("pi-built-in-tools");
			expect(fs.readFileSync(path.join(config, "hooks.json"), "utf8")).toBe("{}");
			expect(reported.rules).toBe("Shared instructions");
			expect(fs.readFileSync(path.join(state, "session-marker"), "utf8")).toBe("saved");
			await child.close();
			expect(fs.existsSync(reported.home)).toBe(false);
			expect(fs.readFileSync(path.join(config, "mcp_config.json"), "utf8")).toBe(mcp);
			expect(fs.readFileSync(path.join(state, "session-marker"), "utf8")).toBe("saved");
		} finally {
			lines.close();
			await child.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
