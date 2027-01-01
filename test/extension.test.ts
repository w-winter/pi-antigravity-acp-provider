import { normalizeContext, type Context, type Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { testHistory, type TestHistory } from "./helpers/native-history.js";
import { useQualifiedPlatform } from "./helpers/qualified-cli.js";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { NativeHistoryStore } from "../src/acp/native-history.js";
import { ProtoWriter } from "../src/acp/native-wire.js";
import type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";
import { QUOTA_REQUEST_CHANNEL } from "../src/constants.js";
import type { NativeHistoryBackend } from "../src/history-sync.js";
import { PERMISSION_TOOL_NAME } from "../src/runtime.js";
import {
	createFakeContext,
	createFakeExtensionApi,
	type FakeContext,
	type FakeExtensionApi,
	type FakeProviderRegistry,
} from "./helpers/fake-extension-api.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const now = 1_800_000_000_000;
const quotaSnapshot: AntigravityQuotaSnapshot = { at: now, groups: [
	{ displayName: "Gemini Models", buckets: [
		{ window: "weekly", remainingFraction: 0.75, resetTime: "2026-01-12T18:00:00.000Z" },
		{ window: "5h", remainingFraction: 0.9, resetTime: "2026-01-08T04:30:00.000Z" },
	] },
	{ displayName: "Claude and GPT models", buckets: [
		{ window: "weekly", remainingFraction: 0.6, resetTime: "2026-01-14T09:15:00.000Z" },
		{ window: "5h", remainingFraction: 1, resetTime: "2026-01-08T06:45:00.000Z" },
	] },
	{ displayName: "Gemini 4 Argon", buckets: [{ window: "weekly", remainingFraction: 0.4, resetTime: "2026-01-13T12:00:00.000Z" }] },
] };
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const user = (content: string, timestamp = 1): Context["messages"][number] => ({ role: "user", content, timestamp });

let root: string;
let log: string;
let registry: FakeProviderRegistry;
let loaded: Array<{ pi: FakeExtensionApi; ctx: FakeContext }>;
let connections: AntigravityAcpConnection[];
let history: TestHistory;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-extension-"));
	fs.mkdirSync(path.join(root, "home"));
	fs.mkdirSync(path.join(root, "agent"));
	log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	// Never read or migrate a developer's real configuration.
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new Error("No network in extension tests")));
	registry = new Map();
	history = testHistory();
	loaded = [];
	connections = [];
});

afterEach(async () => {
	for (const { pi, ctx } of loaded.splice(0)) await pi.emit("session_shutdown", { reason: "quit" }, ctx);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	fs.rmSync(root, { recursive: true, force: true });
});

// Pi loads each extension instance with a fresh module graph.
async function load(sessionId: string, events?: FakeExtensionApi["api"]["events"]) {
	vi.resetModules();
	const { registerAntigravityAcp } = await import("../extensions/index.js");
	const pi = createFakeExtensionApi(registry);
	if (events) pi.api.events = events;
	registerAntigravityAcp(pi.api, (options) => {
		const connection = new AntigravityAcpConnection({ ...options, command: process.execPath,
			args: [fakeAgent], env: { ...process.env, FAKE_AGENT_LOG_FILE: log } });
		connections.push(connection);
		return connection;
	}, history);
	const ctx = createFakeContext({ sessionId, cwd: root });
	loaded.push({ pi, ctx });
	return { pi, ctx };
}

// load() imports a fresh module graph; spy on that graph's account class.
async function spyQuota() {
	const { AntigravityAccount } = await import("../src/account.js");
	return vi.spyOn(AntigravityAccount.prototype, "quota");
}

function stream(messages: Context["messages"], sessionId: string, provider = registry.get("antigravity-acp")) {
	if (!provider) throw new Error("antigravity-acp provider is not registered");
	return provider.streamSimple(model, normalizeContext({ messages }), { sessionId, apiKey: "test-key" }).result();
}

// Synthetic ACP processes only: no Google account or real agent actions.
describe("extension entry point", () => {
	it("registers the provider, permission tool, and commands", async () => {
		const { pi } = await load("parent");
		expect(registry.get("antigravity-acp")).toBe(pi.providers[0]);
		expect(pi.tools.has(PERMISSION_TOOL_NAME)).toBe(true);
		expect([...pi.commands.keys()]).toEqual(["antigravity-acp"]);
	});

	it("completes arguments on the existing commands without opening an ACP connection", async () => {
		const { pi, ctx } = await load("parent");
		const complete = pi.commands.get("antigravity-acp")!.getArgumentCompletions!;
		expect(await complete("tool-activity f")).toEqual([{ value: "tool-activity full", label: "full" }]);
		expect(await complete("doctor --v")).toEqual([{ value: "doctor --verbose", label: "--verbose" }]);
		expect(connections).toHaveLength(0);
		const items = (await pi.commands.get("antigravity-acp")!.getArgumentCompletions!("tool-activity o"))!;
		// SAFETY: the command handler reads only the ui and model-registry fields this test context provides.
		await pi.commands.get("antigravity-acp")!.handler(items[0]!.value, ctx as never);
		expect(ctx.ui.notify).toHaveBeenCalledWith("Antigravity tool activity: off", "info");
	});

	it("activates the permission tool only for Antigravity turns that can ask for permission", async () => {
		const { pi, ctx } = await load("parent");
		const antigravity = { ...ctx, model: { provider: "antigravity-acp" } };
		const other = { ...ctx, model: { provider: "anthropic" } };
		const active = () => pi.activeTools().includes(PERMISSION_TOOL_NAME);
		expect(active()).toBe(false);
		// SAFETY: the command handler reads only the ui, model and model-registry fields this test context provides.
		await pi.commands.get("antigravity-acp")!.handler("permissions default", antigravity as never);
		expect(active()).toBe(true);
		await pi.emit("model_select", { model: other.model }, other);
		expect(active()).toBe(false);
		const options = { selectedTools: ["read"], skills: [] };
		await pi.emit("before_agent_start", { systemPromptOptions: options }, antigravity);
		expect(options.selectedTools).toEqual(["read", PERMISSION_TOOL_NAME, "attach_media"]);
		await pi.emit("session_start", { reason: "startup" }, other);
		expect(active()).toBe(false);
		expect(pi.activeTools()).not.toContain("attach_media");
		await pi.emit("model_select", { model: antigravity.model }, antigravity);
		expect(active()).toBe(true);
		expect(pi.activeTools()).toContain("attach_media");
		// SAFETY: the command handler reads only the ui, model and model-registry fields this test context provides.
		await pi.commands.get("antigravity-acp")!.handler("permissions yolo", antigravity as never);
		expect(active()).toBe(false);
	});

	it("keeps the parent session usable after a child instance shuts down", async () => {
		await load("parent");
		const child = await load("child");
		const first = await stream([user("hello")], "parent");
		expect(first.stopReason).toBe("stop");

		await child.pi.emit("session_shutdown", { reason: "quit" }, child.ctx);

		const second = await stream([user("hello"), first, user("next", 2)], "parent");
		expect(second.stopReason).toBe("stop");
	});

	it("closes only the child's ACP process when the child shuts down", async () => {
		await load("parent");
		const child = await load("child");
		const first = await stream([user("hello")], "parent");
		await stream([user("hello")], "child");
		const [parentConnection, childConnection] = connections;

		await child.pi.emit("session_shutdown", { reason: "quit" }, child.ctx);

		await childConnection!.process.exited;
		expect(parentConnection!.process.alive).toBe(true);
		await stream([user("hello"), first, user("next", 2)], "parent");
		expect(connections).toHaveLength(2);
		expect(parentConnection!.process.alive).toBe(true);
	});

	it("lets an in-memory fork copy from the session its manager hosted before the fork", async () => {
		const manager = {
			id: "memory-parent",
			getSessionId() { return this.id; },
			getSessionFile: () => undefined,
			getHeader: () => null,
		};
		const parent = await load("memory-parent");
		const parentCtx = { ...parent.ctx, sessionManager: manager };
		await parent.pi.emit("session_start", { reason: "startup" }, parentCtx);
		const first = await stream([user("hello")], "memory-parent");
		expect(first.stopReason).toBe("stop");
		const parentGeneration = history.catalog.generations()[0];

		// Pi tears the parent down, then starts the child on the same manager with a new session ID.
		await parent.pi.emit("session_shutdown", { reason: "fork" }, parentCtx);
		loaded.splice(loaded.findIndex((entry) => entry.pi === parent.pi), 1);
		manager.id = "memory-child";
		const child = await load("memory-child");
		await child.pi.emit("session_start", { reason: "fork" }, { ...child.ctx, sessionManager: manager });
		const reply = await stream([user("hello"), first, user("child turn", 2)], "memory-child");
		expect(reply.stopReason).toBe("stop");
		expect(history.native.materialized).toHaveLength(1);
		expect(history.native.materialized[0]?.prefix?.sourceId).toBe(parentGeneration?.nativeSessionId);
	});

	it("resolves a permission parked through one instance with another instance's permission tool", async () => {
		const parent = await load("parent");
		const child = await load("child");
		// Antigravity asks for permission only outside yolo.
		// SAFETY: the command handler reads only the ui and model-registry fields this test context provides.
		await parent.pi.commands.get("antigravity-acp")!.handler("permissions default", parent.ctx as never);
		const parked = await stream([user("request permission")], "parent", parent.pi.providers[0]);
		const call = parked.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing permission tool call");

		const ctx = createFakeContext({ sessionId: "child", selectAnswer: (labels) => labels[0] });
		const tool = child.pi.tools.get(PERMISSION_TOOL_NAME);
		if (!tool) throw new Error("missing permission tool");
		const result = await tool.execute("call", { requestId: call.id }, undefined, undefined, ctx as never);

		expect(result.details).toMatchObject({ requestId: call.id, optionId: "allow-once", cancelled: false });
	});

	it("shares one provider across loads and closes it when the last instance quits", async () => {
		const instances = [await load("a"), await load("b"), await load("c")];
		expect(new Set(instances.map(({ pi }) => pi.providers[0])).size).toBe(1);
		await stream([user("hello")], "a");
		await stream([user("hello")], "b");
		expect(connections.length).toBeGreaterThan(0);

		for (const { pi, ctx } of loaded.splice(0)) await pi.emit("session_shutdown", { reason: "quit" }, ctx);

		expect(connections.every((connection) => !connection.process.alive)).toBe(true);
	});

	async function generationLog(sessionId: string) {
		const { pi, ctx } = await load(sessionId);
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const provider = pi.providers[0];
		assert.isDefined(provider);
		const native = new NativeHistoryStore(root);
		const id = randomUUID();
		await native.materialize({ destinationId: id, cwd: root, prefix: undefined, records: [] });
		const backend: NativeHistoryBackend = history.native;
		backend.promptStats = (_session, ...args) => native.promptStats(id, ...args);
		const db = new DatabaseSync(path.join(native.conversations, id + ".db"));
		const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
		const add = (idx: number, response: string, displayName: string, usageModel: number) => {
			const chat = new ProtoWriter().bytes(4, new ProtoWriter().varint(1, usageModel).finish())
				.string(19, response).string(21, displayName).finish();
			insert.run(idx, new ProtoWriter().bytes(1, chat).finish());
		};
		return { pi, ctx, provider, add, db };
	}

	it("warns before a tool on a tier change, logs each mismatch once and still completes the turn", async () => {
		const sessionId = "routing";
		const { pi, ctx, provider, add, db } = await generationLog(sessionId);
		const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
		const run = (messages: Context["messages"]) => provider.streamSimple(
			{ ...model, id: "gemini-4-neon-xhigh" }, normalizeContext({ messages, tools }), { sessionId, apiKey: "test-key" },
		).result();
		try {
			add(0, "gemini-4-neon", "Gemini Neon (XHigh)", 1535);
			add(1, "gemini-4-neon", "", 1533);
			const prompt = user("use bridge");
			const slice = await run([prompt]);
			const call = slice.content.find(block => block.type === "toolCall");
			if (call?.type !== "toolCall") throw new Error("Missing tool call");
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/gemini-4-neon-xhigh.*medium/iu), "warning");

			add(2, "gemini-4-helium", "Gemini Helium (XHigh)", 1559);
			add(3, "", "Gemini Neon (XHigh)", 1535);
			add(4, "gemini-4-neon", "Gemini Neon (XHigh)", 1535);
			const reply = await run([prompt, slice, {
				role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "done" }], isError: false, timestamp: 2,
			}]);
			expect(reply.stopReason).toBe("stop");
			expect(ctx.ui.notify.mock.calls.filter(([, level]) => level === "warning")).toHaveLength(1);
			const events = fs.readFileSync(path.join(history.root, "history-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
			expect(events.filter(event => event.stage === "model-mismatch")).toMatchObject([
				{ piSessionId: sessionId, model: "gemini-4-neon-xhigh", responseModel: "gemini-4-neon", recordedEffort: "medium" },
				{ piSessionId: sessionId, model: "gemini-4-neon-xhigh", responseModel: "gemini-4-helium" },
			]);
			expect(events.at(-1)).toMatchObject({ modelMismatches: 2, unverifiedGenerations: 1 });
			const command = pi.commands.get("antigravity-acp");
			assert.isDefined(command);
			const ui: Pick<ExtensionCommandContext["ui"], "notify"> = { notify: vi.fn() };
			// SAFETY: The doctor command only uses the fixture's notification API.
			await command.handler("doctor", { ui } as ExtensionCommandContext);
			expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/gemini-4-neon-xhigh[\s\S]*gemini-4-neon.*xhigh.*2 mismatches.*1 unverified/iu), "info");
		} finally { db.close(); }
	});

	it("recognizes Helium's response ID, distinguishes missing effort and warns on a final reply with the wrong tier", async () => {
		const sessionId = "helium";
		const { ctx, provider, add, db } = await generationLog(sessionId);
		try {
			add(0, "gemini-4-helium", "Gemini Helium (XHigh)", 1559);
			add(1, "gemini-4-helium", "", 0);
			add(2, "gemini-4-helium", "Gemini Helium (High)", 1556);
			const reply = await provider.streamSimple(
				{ ...model, id: "gemini-helium-xhigh" }, normalizeContext({ messages: [user("hello")] }), { sessionId, apiKey: "test-key" },
			).result();
			expect(reply.stopReason).toBe("stop");
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/gemini-helium-xhigh.*\bhigh\b/iu), "warning");
			const log = fs.readFileSync(path.join(history.root, "history-events.jsonl"), "utf8");
			const events = log.trim().split("\n").map(line => JSON.parse(line));
			expect(events.at(-1)).toMatchObject({ modelMismatches: 1, unverifiedGenerations: 1 });
		} finally { db.close(); }
	});

	it("shows the latest prompt's native history path and cache read share separately from process totals", async () => {
		const { pi, ctx } = await load("cache");
		const first = await stream([user("usage single net")], "cache");
		vi.spyOn(history.native, "promptStats").mockReturnValueOnce({
			firstInput: 280_000, firstCacheRead: 0, nativeGenerations: 3, nativeCheckpoint: false, nativeTruncation: false,
		});
		await stream([user("usage single net"), first, user("usage multi cached")], "cache");
		// SAFETY: The status handler only calls the fixture's ui.notify method.
		await pi.commands.get("antigravity-acp")!.handler("status", ctx as never);
		const status = ctx.ui.notify.mock.calls.at(-1)![0];
		expect(status).toMatch(/warm.*356000 fresh.*720000 cached.*67%/u);
		expect(status).toMatch(/first request.*280000 fresh.*0 cached/iu);
	});

	it("reports process token totals without counting reasoning twice", async () => {
		const { pi, ctx } = await load("parent");
		await stream([user("usage single")], "parent");
		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		// Thought tokens are already part of output, so tokens= is input + output + cacheRead + cacheWrite.
		expect(ctx.ui.notify.mock.calls.at(-1)![0]).toContain(
			"Usage this process: turns=1 tokens=1200 input=600 output=200 reasoning=50 cacheRead=400",
		);
	});

	it("configures tool-activity via command arguments, interactive selector, and doctor output", async () => {
		const { pi, ctx } = await load("parent");
		const { loadConfig } = await import("../src/config.js");
		const command = pi.commands.get("antigravity-acp")!;

		expect(loadConfig().toolActivity).toBe("compact");

		await command.handler("tool-activity off", ctx as never);
		expect(loadConfig().toolActivity).toBe("off");
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity tool activity: off", "info"]);

		const offTurn = await stream([user("emit tool activity")], "parent");
		const offThinking = offTurn.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
		expect(offThinking).not.toContain("[Antigravity tool:");

		const selectCtx = createFakeContext({
			sessionId: "parent",
			cwd: root,
			selectAnswer: (labels) => labels.find((label) => label.startsWith("full ")),
		});
		await command.handler("tool-activity", selectCtx as never);
		expect(loadConfig().toolActivity).toBe("full");

		const fullTurn = await stream([user("emit tool activity", 2)], "parent");
		const fullThinking = fullTurn.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
		expect(fullThinking).toContain("[Antigravity tool: pi_echo — in_progress]");
		expect(fullThinking).toContain("[Antigravity tool update: tc-1 — completed]");

		await command.handler("tool-activity invalid", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual([
			"Usage: /antigravity-acp tool-activity [off|compact|full]",
			"warning",
		]);

		await command.handler("doctor", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)![0]).toContain("Tool activity mode: full");
	});

	it("preserves existing updates and permissions subcommand behavior alongside tool-activity", async () => {
		const { pi, ctx } = await load("parent");
		const { loadConfig } = await import("../src/config.js");
		const command = pi.commands.get("antigravity-acp")!;

		await command.handler("tool-activity off", ctx as never);
		await command.handler("updates notify", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity runtime updates: notify", "info"]);
		await command.handler("permissions auto-edit", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity permission mode: auto-edit.", "info"]);
		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "off", nativeTools: "preferMcp" });
	});

	it.each(["active", "reload", "quit", "offline"])("starts Pi before the release check finishes (%s)", async (outcome) => {
		const { pi, ctx } = await load("notify");
		const { saveRuntimeUpdateMode } = await import("../src/config.js");
		saveRuntimeUpdateMode("notify");
		const restorePlatform = useQualifiedPlatform();
		let finishCheck!: () => void;
		const waiting = new Promise<void>((resolve) => { finishCheck = resolve; });
		const fetchMock = vi.fn<typeof fetch>(async () => {
			await waiting;
			if (outcome === "offline") throw new Error("offline");
			return Response.json({
				version: "99.0.0", url: "https://storage.googleapis.com/antigravity-public/waiting.tar.gz", sha512: "a".repeat(128),
			});
		});
		vi.stubGlobal("fetch", fetchMock);
		const startup = pi.emit("session_start", { reason: "startup" }, ctx);
		try {
			expect(await Promise.race([startup.then(() => "ready"), setImmediate("pending")])).toBe("ready");
			await setImmediate();
			expect(fetchMock).toHaveBeenCalledOnce();
			if (outcome === "reload" || outcome === "quit") {
				await pi.emit("session_shutdown", { reason: outcome }, ctx);
				loaded.pop();
			}
			finishCheck();
			await setImmediate();
			if (outcome === "active") {
				expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("/antigravity-acp update"), "info");
			} else {
				expect(ctx.ui.notify).not.toHaveBeenCalled();
			}
			if (outcome === "reload") {
				const next = await load("next");
				await next.pi.emit("session_start", { reason: "reload" }, next.ctx);
				await vi.waitFor(() => expect(next.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("99.0.0"), "warning"));
			}
		} finally {
			finishCheck();
			await startup;
			restorePlatform();
		}
	});

	it("warns once about each unqualified CLI release across update modes and reports it in doctor", async () => {
		const platform = process.platform;
		const arch = process.arch;
		Object.defineProperty(process, "platform", { value: "darwin" });
		Object.defineProperty(process, "arch", { value: "arm64" });
		let waitingVersion = "99.0.0";
		vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({
			version: waitingVersion, url: "https://storage.googleapis.com/antigravity-public/waiting.tar.gz", sha512: "a".repeat(128),
		})));
		try {
			const first = await load("automatic");
			await first.pi.emit("session_start", {}, first.ctx);
			await vi.waitFor(() => expect(first.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("99.0.0 is available but awaits"), "warning"));
			const manual = await load("manual");
			const { saveRuntimeUpdateMode } = await import("../src/config.js");
			const { checkAntigravityAcpUpdate } = await import("../src/acp/setup.js");
			saveRuntimeUpdateMode("manual");
			await manual.pi.emit("session_start", {}, manual.ctx);
			await setImmediate();
			expect(manual.ctx.ui.notify).not.toHaveBeenCalled();
			waitingVersion = "99.0.1";
			await checkAntigravityAcpUpdate(true);
			await manual.pi.emit("session_start", {}, manual.ctx);
			await vi.waitFor(() => expect(manual.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("99.0.1 is available but awaits"), "warning"));
			// SAFETY: the fake context supplies every field the doctor command reads.
			await manual.pi.commands.get("antigravity-acp")!.handler("doctor", manual.ctx as never);
			expect(manual.ctx.ui.notify.mock.calls.at(-1)?.[0]).toContain("pending=99.0.1");
		} finally {
			Object.defineProperty(process, "platform", { value: platform });
			Object.defineProperty(process, "arch", { value: arch });
		}
	});
});

describe("live quota", () => {
	it("shows the live quota above the process totals", async () => {
		const snapshot = quotaSnapshot;
		const { pi, ctx } = await load("a");
		const quota = (await spyQuota()).mockResolvedValue(snapshot);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		expect(quota).toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Gemini Models: weekly 75% (resets 2026-01-12T18:00:00.000Z), 5h 90% (resets 2026-01-08T04:30:00.000Z)"),
			"info",
		);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Usage this process: turns=0"), "info");
		expect(ctx.ui.notify.mock.calls[0]![0]).not.toContain("not supplied");
	});

	it("labels groups without percentages as no percentage limits reported", async () => {
		const snapshot = {
			at: now,
			groups: [{ displayName: "Other", buckets: [] }],
		};
		const { pi, ctx } = await load("a");
		(await spyQuota()).mockResolvedValue(snapshot);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Other: no percentage limits reported"),
			"info",
		);
	});

	it("shows why the live quota is unavailable", async () => {
		const { pi, ctx } = await load("a");
		(await spyQuota()).mockRejectedValue(
			new AntigravityAcpError("protocol", "Antigravity /usage reply had no quota groups: Unable to retrieve quota status (backend unavailable)"),
		);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);

		const text = ctx.ui.notify.mock.calls.at(-1)![0] as string;
		expect(text).toContain("Antigravity quota: unavailable (");
		expect(text).toContain("Unable to retrieve quota status");
	});

	it("replies once with the live quota snapshot", async () => {
		const snapshot = quotaSnapshot;
		const { pi } = await load("a");
		(await spyQuota()).mockResolvedValue(snapshot);

		const reply = vi.fn();
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		expect(reply).toHaveBeenCalledWith({ ok: true, quota: snapshot });
	});

	it("replies once with an error when the quota cannot be read", async () => {
		const { pi } = await load("a");
		(await spyQuota()).mockRejectedValue(
			new AntigravityAcpError("protocol", "Antigravity /usage reply had no quota groups: Unable to retrieve quota status (backend unavailable)"),
		);

		let callCount = 0;
		const reply = vi.fn(() => {
			callCount++;
			if (callCount === 1) throw new Error("listener error");
		});

		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reply).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith({
			ok: false,
			error: expect.stringContaining("Unable to retrieve quota status"),
		});
	});

	it("replies once when several instances share one event bus", async () => {
		const snapshot = quotaSnapshot;
		const parent = await load("a");
		// Both instances share the runtime built by the first module graph.
		(await spyQuota()).mockResolvedValue(snapshot);
		const child = await load("b", parent.pi.api.events);

		const reply = vi.fn();
		parent.pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(reply).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith({ ok: true, quota: snapshot });

		// The surviving instance still answers once the other one stops listening.
		await child.pi.emit("session_shutdown", { reason: "reload" }, child.ctx);
		const next = vi.fn();
		parent.pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply: next });
		await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
	});

	it("ignores requests without a reply function", async () => {
		const { pi } = await load("a");
		const quota = (await spyQuota()).mockResolvedValue({ at: 0, groups: [] });

		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, {});
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply: "not-a-function" });

		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(quota).not.toHaveBeenCalled();
	});

	it("stops listening on session shutdown", async () => {
		const { pi, ctx } = await load("a");
		expect(pi.listeners.get(QUOTA_REQUEST_CHANNEL)).toHaveLength(1);

		await pi.emit("session_shutdown", { reason: "reload" }, ctx);

		expect(pi.listeners.get(QUOTA_REQUEST_CHANNEL)).toHaveLength(0);
	});
});
