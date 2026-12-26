import { isContextOverflow, type AssistantMessage, type Context, type Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityRuntime } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";
import { testHistory, type TestHistory } from "./helpers/native-history.js";

// Synthetic ACP processes: the fake agent reports whatever context size a prompt asks for, so these tests
// control Antigravity's measurement independently of how much text the history holds.
const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const WINDOW = 30_000;
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: WINDOW, maxTokens: 8192 };
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
const runtimes: AntigravityRuntime[] = [];
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(history: TestHistory = testHistory()) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-context-guard-"));
	roots.push(root, history.root);
	const log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	const runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent], env: { ...process.env, FAKE_AGENT_LOG_FILE: log } });
		const prompt = connection.prompt.bind(connection);
		connection.prompt = async (request, signal) => {
			history.native.write(request.sessionId, 2);
			return prompt(request, signal);
		};
		return connection;
	}, "yolo", history);
	runtimes.push(runtime);
	// SAFETY: every line is an entry the fake agent wrote with a method field.
	const calls = (method: string) => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string }).filter((entry) => entry.method === method).length;
	return { runtime, history, calls };
}

async function drain(writer: PiEventWriter): Promise<AssistantMessage> {
	for await (const _event of writer.stream) void _event;
	return writer.message;
}

function turn(runtime: AntigravityRuntime, messages: Context["messages"], sessionId: string): Promise<AssistantMessage> {
	return drain(runtime.stream(model, { tools, messages }, { sessionId, apiKey: "test-key" }));
}

const user = (content: string, timestamp = 1): Context["messages"][number] => ({ role: "user", content, timestamp });
/** Text the guard estimates at `tokens` tokens: three bytes each. */
const filler = (tokens: number) => "x".repeat(tokens * 3);

function expectOverflow(reply: AssistantMessage): void {
	expect(reply.stopReason).toBe("error");
	expect(isContextOverflow(reply)).toBe(true);
}

describe("context window guard", () => {
	it.each(["reply", "tool"])("rejects a %s from shortened native history and lets Pi retry from its own summary", async (phase) => {
		const { runtime, history } = setup();
		const stats = vi.spyOn(history.native, "promptStats");
		stats.mockReturnValueOnce({
			nativeCheckpoint: phase === "reply", nativeTruncation: phase === "tool",
			firstInput: 20_000, firstCacheRead: 0, nativeGenerations: 1,
		});
		const failed = await turn(runtime, [user(phase === "tool" ? "use bridge" : "reply")], "overflow");
		expectOverflow(failed);
		expect(failed.content.some(block => block.type === "toolCall")).toBe(false);
		const original = history.catalog.generations()[0]!;
		expect(history.catalog.receipts(original.nativeSessionId)).toHaveLength(0);
		expect(fs.readFileSync(path.join(history.root, "history-events.jsonl"), "utf8")).toContain("native-context-loss");
		const retry = await turn(runtime, [user("Pi summary"), user("continue")], "overflow");
		expect(retry.stopReason).toBe("stop");
		expect((await runtime.snapshot()).processes[0]?.sessionId).not.toBe(original.nativeSessionId);
	});

	it("counts the native message and tool envelopes on an unmeasured, tool-heavy import", async () => {
		const { runtime, calls } = setup();
		const assistant = await turn(runtime, [user("seed")], "seed");
		// A 770-message Neon import lost its leading summary despite fitting by text size alone.
		const messages: Context["messages"] = [user("Summary of the earlier conversation."), assistant];
		for (let i = 0; i < 308; i++) {
			const id = String(i);
			messages.push(
				{ ...assistant, stopReason: "toolUse", content: [{ type: "toolCall", id, name: "echo", arguments: {} }] },
				{ role: "toolResult", toolCallId: id, toolName: "echo", content: [{ type: "text", text: filler(2_400) }], isError: false, timestamp: 2 },
			);
		}
		while (messages.length < 770) messages.push(user("next"), assistant);
		messages.push(user("continue"));
		const prompts = calls("session/prompt");
		const result = await drain(runtime.stream({ ...model, contextWindow: 766_000 }, {
			systemPrompt: "p".repeat(20_000), messages, tools,
		}, { sessionId: "import", apiKey: "test-key" }));
		expectOverflow(result);
		expect(calls("session/prompt")).toBe(prompts);
	});

	it("budgets visible thinking when importing a reply, but not redacted thinking", async () => {
		const { runtime, calls } = setup();
		const original = await turn(runtime, [user("usage set 1000")], "original");
		const imported = (redacted: boolean): AssistantMessage => ({
			...original, provider: "anthropic",
			content: [{ type: "thinking", thinking: filler(WINDOW), redacted }, { type: "text", text: "Done." }],
		});
		const prompts = calls("session/prompt");
		expectOverflow(await turn(runtime, [user("task"), imported(false), user("next")], "import"));
		expect(calls("session/prompt")).toBe(prompts);
		expect((await turn(runtime, [user("task"), imported(true), user("next")], "redacted")).stopReason).toBe("stop");
	});

	it("reserves the model's startup context and Pi tool declarations before measuring a fresh session", async () => {
		const { runtime, calls } = setup();
		const claude = { ...model, id: "claude-sonnet-5-5" };
		const options = { apiKey: "test-key", sessionId: "claude-startup" };
		const messages = [user(filler(15_000))];
		expectOverflow(await drain(runtime.stream(claude, { messages }, options)));
		const largeTools = [{ ...tools[0]!, description: filler(4_000) }];
		expectOverflow(await drain(runtime.stream(model, { messages: [user(filler(11_000))], tools: largeTools }, { ...options, sessionId: "large-tools" })));
		expect(calls("session/prompt")).toBe(0);
	});

	it("reserves agy's startup tokens before the first measurement", async () => {
		const { runtime, calls } = setup();
		expectOverflow(await turn(runtime, [user(filler(WINDOW - 12_000))], "fresh"));
		expect(calls("session/prompt")).toBe(0);
	});

	it("fails a prompt that would cross the window before Antigravity receives it", async () => {
		const { runtime, calls } = setup();
		const prompts = () => calls("session/prompt");
		const first = user("usage set 20000");
		const reply = await turn(runtime, [first], "prompt");
		expect(reply.stopReason).toBe("stop");

		expectOverflow(await turn(runtime, [first, reply, user(`usage set 20000 ${filler(11_000)}`, 2)], "prompt"));
		expect(prompts()).toBe(1);
		// The measured conversation still accepts input that fits.
		expect((await turn(runtime, [first, reply, user("usage set 20000", 3)], "prompt")).stopReason).toBe("stop");
		expect(prompts()).toBe(2);
	});

	it("retires a parked tool turn whose results would cross the window, so the compacted retry can run", async () => {
		const { runtime, calls } = setup();
		const prompt = user("use bridge usage");
		const slice = await turn(runtime, [prompt], "tools");
		const call = slice.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing tool call");
		const result = { role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: filler(WINDOW) }], isError: false, timestamp: 2 };

		expectOverflow(await turn(runtime, [prompt, slice, result], "tools"));
		// Cancelled at once, so the abandoned prompt cannot run another inference while Pi compacts.
		await vi.waitFor(() => expect(calls("session/cancel")).toBe(1));
		const retried = await turn(runtime, [user("Summary of the earlier conversation."), user("usage set 1000", 3)], "tools");
		expect(retried.stopReason).toBe("stop");
	});

	it("reuses Antigravity's measurement after a restart and in a fork instead of estimating the copied history", async () => {
		const history = testHistory();
		const before = setup(history).runtime;
		before.registerPiSession({ piSessionId: "parent", sessionFile: "/sessions/parent.jsonl", cwd: process.cwd(), parentSessionFile: undefined, parentPiSessionId: undefined, notify: undefined });
		// Two turns whose text the guard would estimate at 30,000 tokens, which Antigravity measured at 1,000.
		const firstUser = user(`usage set 1000 ${filler(12_000)}`);
		const firstReply = await turn(before, [firstUser], "parent");
		const secondUser = user(`usage set 1000 ${filler(18_000)}`, 2);
		const secondReply = await turn(before, [firstUser, firstReply, secondUser], "parent");
		expect(secondReply.stopReason).toBe("stop");
		const shared = [firstUser, firstReply, secondUser, secondReply];
		await before.close();

		const after = setup(history).runtime;
		after.registerPiSession({ piSessionId: "parent", sessionFile: "/sessions/parent.jsonl", cwd: process.cwd(), parentSessionFile: undefined, parentPiSessionId: undefined, notify: undefined });
		after.registerPiSession({ piSessionId: "child", sessionFile: "/sessions/child.jsonl", cwd: process.cwd(), parentSessionFile: "/sessions/parent.jsonl", parentPiSessionId: undefined, notify: undefined });
		expect((await turn(after, [...shared, user("usage set 1000", 3)], "parent")).stopReason).toBe("stop");
		expect((await turn(after, [...shared, user("usage set 1000", 3)], "child")).stopReason).toBe("stop");
		expect(history.native.materialized.at(-1)?.prefix).toBeDefined();
	});

	it("ignores usage Pi recorded before compacting when the kept history is rebuilt", async () => {
		const { runtime } = setup();
		const kept: AssistantMessage = {
			role: "assistant", content: [{ type: "text", text: "Earlier reply." }], api: "antigravity-acp", provider: "antigravity-acp", model: "gemini-test",
			usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop", timestamp: 2,
		};
		const reply = await turn(runtime, [user("Summary of the earlier conversation."), kept, user("usage set 1000", 3)], "compacted");
		expect(reply.stopReason).toBe("stop");
	});
});
