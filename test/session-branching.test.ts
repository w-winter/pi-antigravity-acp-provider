import { normalizeContext, type AssistantMessage, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { QUALIFIED_CLI_RELEASE } from "../src/acp/cli-runtime.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import type { PiSessionRegistration } from "../src/history-sync.js";
import { AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";
import type { PermissionMode } from "../src/config.js";
import { testHistory, type TestHistory } from "./helpers/native-history.js";

// Synthetic ACP processes and an in-memory native store: these tests check which
// history the provider asks to copy or import, not Antigravity's storage format.
const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 8192 };
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
const runtimes: AntigravityRuntime[] = [];
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(history: TestHistory = testHistory(), mode: PermissionMode = "yolo") {
	roots.push(history.root);
	const runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] });
		// Each prompt appends native records, so receipts and exact-tip checks see real growth.
		const prompt = connection.prompt.bind(connection);
		connection.prompt = async (request, signal) => {
			history.native.write(request.sessionId, 2);
			return prompt(request, signal);
		};
		return connection;
	}, mode, history);
	runtimes.push(runtime);
	return { runtime, history };
}

function register(runtime: AntigravityRuntime, registration: Partial<PiSessionRegistration> & { piSessionId: string }): void {
	runtime.registerPiSession({
		sessionFile: `/sessions/${registration.piSessionId}.jsonl`, cwd: process.cwd(),
		parentSessionFile: undefined, parentPiSessionId: undefined, notify: undefined, ...registration,
	});
}

async function drain(writer: PiEventWriter): Promise<AssistantMessage> {
	for await (const _event of writer.stream) void _event;
	return writer.message;
}

function turn(runtime: AntigravityRuntime, messages: Context["messages"], sessionId: string, signal?: AbortSignal) {
	const options: SimpleStreamOptions = { sessionId, apiKey: "test-key" };
	if (signal) options.signal = signal;
	return drain(runtime.stream(model, normalizeContext({ tools, messages }), options));
}

const user = (content: string, timestamp = 1): Context["messages"][number] => ({ role: "user", content, timestamp });

function generations(history: TestHistory, piSessionId: string) {
	return history.catalog.generations().filter((record) => record.owner.kind !== "api" && record.owner.piSessionId === piSessionId);
}

/** One completed exchange with a Pi tool call: [user, tool slice, result, final reply]. */
async function toolExchange(runtime: AntigravityRuntime, sessionId: string): Promise<Context["messages"]> {
	const prompt = user("use bridge");
	const slice = await turn(runtime, [prompt], sessionId);
	const call = slice.content.find((block) => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("missing tool call");
	const result = { role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: "TOOL_OUTPUT" }], isError: false, timestamp: 2 };
	const reply = await turn(runtime, [prompt, slice, result], sessionId);
	expect(reply.stopReason).toBe("stop");
	return [prompt, slice, result, reply];
}

describe("session branching", () => {
	it("keeps a native prefix when a provider switch removes and restores Pi's built-in prompt sections", async () => {
		const { runtime, history } = setup();
		const system = (sections: Record<string, string | null>) => ({ role: "system" as const, content: "", sections, timestamp: 0 });
		const builtins = { tools: "Read and edit", rules: "Ask before editing", docs: "Tool reference" };
		const initial = [system({ preamble: "Help", ...builtins, session_history: "Branch history" }), user("task")];
		const reply = await turn(runtime, initial, "handoff");
		const foreign = { ...reply, provider: "other", model: "reviewer" };
		const switched = [...initial, reply, system({ tools: null, rules: null, docs: null }), user("review"), foreign];
		const continued = await turn(runtime, [...switched, system(builtins), user("continue")], "handoff");
		expect(continued.stopReason).toBe("stop");
		expect(history.native.materialized[0]?.prefix?.boundary.steps).toBe(2);
		expect(history.native.materialized[0]?.records).toHaveLength(2);

		await turn(runtime, [...switched, system({ ...builtins, rules: "Never edit" }), user("continue")], "handoff");
		expect(history.native.materialized.at(-1)?.records).toHaveLength(4);
	});

	it("warns when agy omits a bridged tool, then clears the omission when the declaration returns", async () => {
		const { runtime, history } = setup();
		const notify = vi.fn();
		register(runtime, { piSessionId: "declarations", notify });
		history.native.declaredTools = () => new Set(["read_file"]);
		const messages = [user("a")];
		const reply = await turn(runtime, messages, "declarations");
		expect(reply.stopReason).toBe("stop");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("echo"), "warning");
		expect((await runtime.snapshot()).processes[0]?.omittedTools).toMatchObject([{ name: "echo" }]);
		messages.push(reply, user("b"));
		const next = await turn(runtime, messages, "declarations");
		expect(notify).toHaveBeenCalledTimes(1);
		history.native.declaredTools = () => new Set(["mcp_pi-bridge_pi_echo"]);
		await turn(runtime, [...messages, next, user("c")], "declarations");
		expect((await runtime.snapshot()).processes[0]?.omittedTools).toEqual([]);
		expect(generations(history, "declarations")).toHaveLength(1);
	});

	it("reports account verification as an auth error without recording a reply or rejecting a model's quote", async () => {
		const { runtime, history } = setup();
		register(runtime, { piSessionId: "hold" });
		const refused = await turn(runtime, [user("verification hold")], "hold");
		expect(refused.stopReason).toBe("error");
		expect(refused.errorMessage).toMatch(/verify your account/iu);
		expect(refused.diagnostics).toMatchObject([{ error: { code: "auth" } }]);
		expect(history.catalog.receipts(generations(history, "hold")[0]!.nativeSessionId)).toHaveLength(0);
		const quoted = await turn(runtime, [user("quote verification notice")], "hold");
		expect(quoted.stopReason).toBe("stop");
	});

	it("records why a conversation was evicted and how long it was idle before resuming", async () => {
		vi.stubEnv("PI_ANTIGRAVITY_MAX_BINDINGS", "1");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const { runtime, history } = setup();
			const earlier = user("a");
			const answer = await turn(runtime, [earlier], "first");
			const id = (await runtime.snapshot()).processes[0]!.sessionId;
			vi.setSystemTime(Date.now() + 60_000);
			await turn(runtime, [user("b")], "other");
			vi.setSystemTime(Date.now() + 120_000);
			await turn(runtime, [earlier, answer, user("next")], "first");
			const log = fs.readFileSync(path.join(history.root, "history-events.jsonl"), "utf8");
			const events = log.trim().split("\n").map(line => JSON.parse(line));
			expect(events).toContainEqual(expect.objectContaining({ stage: "eviction", nativeSessionId: id, reason: "capacity", idleSeconds: 60 }));
			expect(events.at(-1)).toMatchObject({ history: "resume", nativeSessionId: id, idleSeconds: 180 });
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	it("logs the native history decision and measured cache use for each turn, not each Pi tool slice", async () => {
		const { runtime, history } = setup();
		register(runtime, { piSessionId: "parent" });
		const shared = await toolExchange(runtime, "parent");
		vi.spyOn(history.native, "promptStats").mockReturnValueOnce({
			firstInput: 280_000, firstCacheRead: 0, nativeGenerations: 3, nativeCheckpoint: false, nativeTruncation: false,
		});
		const warm = await turn(runtime, [...shared, user("usage multi cached")], "parent");
		expect(warm.usage.cacheRead).toBe(0); // Pi gets context size, not the aggregate over four inferences.
		register(runtime, { piSessionId: "child", parentSessionFile: "/sessions/parent.jsonl" });
		const child = await turn(runtime, [...shared, user("usage single net")], "child");
		const edited = [user("private replacement"), child, user("usage set 115")];
		const rebuilt = await turn(runtime, edited, "child");
		await runtime.close();
		const reopened = setup(history).runtime;
		register(reopened, { piSessionId: "child" });
		await turn(reopened, [...edited, rebuilt, user("usage multi")], "child");
		const log = fs.readFileSync(path.join(history.root, "history-events.jsonl"), "utf8");
		expect(log).not.toMatch(/private replacement|TOOL_OUTPUT|test-key|usage multi|\/sessions\//u);
		const prompts = log.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.stage === "prompt");
		expect(prompts).toMatchObject([
			{ history: "new", piSessionId: "parent", cacheRead: null, firstCacheRead: null, idleSeconds: null },
			{ history: "warm", usageUpdates: 4, nativeGenerations: 3, firstInput: 280_000, firstCacheRead: 0,
				cliVersion: QUALIFIED_CLI_RELEASE.version, input: 356000, cacheRead: 720000, copiedMessages: 0, importedMessages: 0 },
			{ history: "materialize", reason: "related-session", copiedMessages: 4, importedMessages: 0, input: 600, cacheRead: 400 },
			{ history: "materialize", warmMiss: "message-count", copiedMessages: 0, importedMessages: 2, input: null, cacheRead: null },
			{ history: "resume", piSessionId: "child", input: 1076000, cacheRead: 0 },
		]);
		expect(prompts[2].source).toBe(prompts[0].nativeSessionId);
		expect(prompts[1].idleSeconds).toBeGreaterThanOrEqual(0);
		expect(prompts[4].idleSeconds).toBeGreaterThanOrEqual(0);
		expect(prompts[3].nativeSessionId).toBe(prompts[4].nativeSessionId);
	});

	it("forks after a completed tool turn by copying the parent's verified prefix into an independent child", async () => {
		const { runtime, history } = setup();
		register(runtime, { piSessionId: "parent" });
		const shared = await toolExchange(runtime, "parent");
		const parentNext = await turn(runtime, [...shared, user("parent only", 3)], "parent");
		expect(history.native.materialized).toEqual([]);

		register(runtime, { piSessionId: "child", parentSessionFile: "/sessions/parent.jsonl" });
		const childReply = await turn(runtime, [...shared, user("child only", 3)], "child");
		expect(childReply.stopReason).toBe("stop");
		const [parentGeneration] = generations(history, "parent");
		const [childGeneration] = generations(history, "child");
		expect(history.native.materialized).toHaveLength(1);
		expect(history.native.materialized[0]).toMatchObject({
			destinationId: childGeneration?.nativeSessionId,
			prefix: { sourceId: parentGeneration?.nativeSessionId, boundary: { steps: 2 } },
			records: [],
		});
		expect(childGeneration?.source).toEqual({ nativeSessionId: parentGeneration?.nativeSessionId, receiptCount: 4 });

		// The parent keeps appending to its own conversation; nothing the child did is copied into it.
		const parentAgain = await turn(runtime, [...shared, user("parent only", 3), parentNext, user("parent again", 4)], "parent");
		expect(parentAgain.stopReason).toBe("stop");
		expect(history.native.materialized).toHaveLength(1);
		expect(generations(history, "parent")).toHaveLength(1);
	});

	it("copies an earlier tree point and resumes the newer branch tip without copying when returning to it", async () => {
		const { runtime, history } = setup();
		register(runtime, { piSessionId: "tree" });
		const first = await turn(runtime, [user("a")], "tree");
		const second = await turn(runtime, [user("a"), first, user("b", 2)], "tree");
		const [original] = generations(history, "tree");

		await turn(runtime, [user("a"), first, user("c", 2)], "tree");
		expect(history.native.materialized).toHaveLength(1);
		expect(history.native.materialized[0]).toMatchObject({ prefix: { sourceId: original?.nativeSessionId, boundary: { steps: 2 } }, records: [] });

		await turn(runtime, [user("a"), first, user("b", 2), second, user("d", 3)], "tree");
		expect(history.native.materialized).toHaveLength(1);
		expect((await runtime.snapshot()).processes[0]?.sessionId).toBe(original?.nativeSessionId);
	});

	it("rebuilds from Pi's summary and completed tool result before continuing, then reopens that conversation", async () => {
		const { runtime, history } = setup();
		const id = "compact-tool";
		register(runtime, { piSessionId: id });
		const earlier = user("earlier context");
		const first = await turn(runtime, [earlier], id);
		const slice = await turn(runtime, [earlier, first, user("use bridge usage", 2)], id);
		const call = slice.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("missing tool call");
		const compacted: Context["messages"] = [
			user("Summary of the earlier context"), slice,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "completed" }], isError: false, timestamp: 3 },
		];

		runtime.retirePiSelection(id);
		const reply = await turn(runtime, compacted, id);
		expect(reply.stopReason).toBe("stop");
		// The fake agent reports the same usage for fresh prompts and different usage for a resumed tool call.
		expect(reply.usage.input).toBeGreaterThan(0);
		expect(reply.usage.totalTokens).toBe(first.usage.totalTokens);
		expect(history.native.materialized).toMatchObject([{ prefix: undefined, records: [
			{ kind: "user", texts: ["Summary of the earlier context"] },
			{ kind: "assistant", calls: [{ id: call.id }] },
			{ kind: "result", call: { id: call.id }, text: "completed" },
		] }]);
		await runtime.close();

		const reopened = setup(history).runtime;
		register(reopened, { piSessionId: id });
		const next = await turn(reopened, [...compacted, reply, user("next", 4)], id);
		expect(next.stopReason).toBe("stop");
		expect((await reopened.snapshot()).processes[0]?.sessionId).toBe(history.native.materialized[0]!.destinationId);
	});

	it("does not resume native records written after the last verified reply when a prompt was aborted", async () => {
		const { runtime, history } = setup();
		register(runtime, { piSessionId: "abort" });
		const first = await turn(runtime, [user("a")], "abort");
		const controller = new AbortController();
		const stuck = turn(runtime, [user("a"), first, user("native stuck", 2)], "abort", controller.signal);
		await vi.waitFor(async () => expect((await runtime.snapshot()).processes[0]?.alive).toBe(true));
		setTimeout(() => controller.abort(), 50);
		expect((await stuck).stopReason).toBe("aborted");

		const [generation] = generations(history, "abort");
		const retried = await turn(runtime, [user("a"), first, user("native stuck again", 3)], "abort");
		expect(retried.stopReason).toBe("stop");
		expect(history.native.materialized).toHaveLength(1);
		expect(history.native.materialized[0]).toMatchObject({ prefix: { sourceId: generation?.nativeSessionId, boundary: { steps: 2 } }, records: [] });
	});

	it("treats a copied Pi file with the same session ID as a read-only source", async () => {
		const history = testHistory();
		const first = setup(history);
		register(first.runtime, { piSessionId: "copied", sessionFile: "/sessions/original.jsonl" });
		const reply = await turn(first.runtime, [user("a")], "copied");
		await first.runtime.close();

		const second = setup(history);
		register(second.runtime, { piSessionId: "copied", sessionFile: "/sessions/copy.jsonl" });
		await turn(second.runtime, [user("a"), reply, user("b", 2)], "copied");
		const original = history.catalog.generations().find((record) => record.owner.kind === "pi-file" && record.owner.sessionFile === "/sessions/original.jsonl");
		expect(history.native.materialized).toHaveLength(1);
		expect(history.native.materialized[0]?.prefix?.sourceId).toBe(original?.nativeSessionId);
	});

	it("copies an exact tip with expired upload paths instead of resuming it in place", async () => {
		const { runtime, history } = setup();
		const question = user("with media");
		const reply = await turn(runtime, [question], "media");
		await runtime.close();
		const original = history.catalog.generations()[0]!;
		const restarted = setup(history).runtime;
		vi.spyOn(history.native, "needsUploadRelocation").mockReturnValueOnce(true);
		const next = await turn(restarted, [question, reply, user("what did you hear?")], "media");
		expect(next.stopReason).toBe("stop");
		expect(history.native.materialized).toMatchObject([{ prefix: { sourceId: original.nativeSessionId }, records: [] }]);
	});

	it("resumes the same conversation after a runtime restart when the selected history is its verified tip", async () => {
		const history = testHistory();
		const first = setup(history);
		register(first.runtime, { piSessionId: "restart" });
		const reply = await turn(first.runtime, [user("a")], "restart");
		const [generation] = generations(history, "restart");
		await first.runtime.close();

		const second = setup(history);
		register(second.runtime, { piSessionId: "restart" });
		expect((await turn(second.runtime, [user("a"), reply, user("b", 2)], "restart")).stopReason).toBe("stop");
		expect(history.native.materialized).toEqual([]);
		expect((await second.runtime.snapshot()).processes[0]).toMatchObject({ sessionId: generation?.nativeSessionId, restored: true });
	});

	it("notifies only when a conversation matching the selected history cannot be copied", async () => {
		const { runtime, history } = setup();
		const notify = vi.fn();
		register(runtime, { piSessionId: "notice", notify });
		const first = await turn(runtime, [user("a")], "notice");
		await turn(runtime, [user("a"), first, user("b", 2)], "notice");
		// An edit leaves no matching conversation, so importing everything is expected.
		await turn(runtime, [user("edited"), first, user("c", 2)], "notice");
		expect(history.native.materialized).toHaveLength(1);
		expect(notify).not.toHaveBeenCalled();

		vi.spyOn(history.native, "inspectSource").mockRejectedValueOnce(new AntigravityAcpError("history_unavailable", "source removed"));
		await turn(runtime, [user("a"), first, user("d", 2)], "notice");
		expect(history.native.materialized.at(-1)).toMatchObject({ prefix: undefined });
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0]?.[0]).toMatch(/first 2 selected messages could not be copied, so 2 messages were imported/u);
		expect((await runtime.snapshot()).historyEvents).toMatchObject({ latest: { stage: "materialized", level: "info" }, writeError: null });
		expect(fs.readFileSync(path.join(history.root, "history-events.jsonl"), "utf8")).toContain("\"stage\":\"materialized\"");
	});

	it("keeps fresh and warm turns on an unqualified runtime but refuses to rebuild history", async () => {
		const { runtime } = setup(testHistory({ qualified: false }));
		register(runtime, { piSessionId: "unqualified" });
		const first = await turn(runtime, [user("a")], "unqualified");
		expect((await turn(runtime, [user("a"), first, user("b", 2)], "unqualified")).stopReason).toBe("stop");
		const rebuilt = await turn(runtime, [user("edited"), first, user("b", 2)], "unqualified");
		expect(rebuilt.stopReason).toBe("error");
		expect(rebuilt.errorMessage).toContain("test runtime is not qualified");
	});

	it("never lets a one-off request deliver results into a persistent session's parked prompt", async () => {
		// Antigravity asks for permission only outside yolo.
		const { runtime } = setup(undefined, "default");
		register(runtime, { piSessionId: "owner" });
		const messages = [user("request permission")];
		const parked = await turn(runtime, messages, "owner");
		const call = parked.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing permission tool call");
		const answer = { role: "toolResult" as const, toolCallId: call.id, toolName: PERMISSION_TOOL_NAME,
			content: [{ type: "text" as const, text: "Allowed" }], isError: false, timestamp: 2,
			details: { kind: PERMISSION_RESULT_KIND, requestId: call.id, optionId: "allow-once", cancelled: false } };

		const copied = await drain(runtime.stream(model, normalizeContext({ tools, messages: [...messages, parked, answer] }),
			{ sessionId: "owner", cacheRetention: "none", apiKey: "test-key" }));
		expect(copied.stopReason).toBe("stop");
		const owner = (await runtime.snapshot()).processes.find((process) => process.key === "sid:owner");
		expect(owner?.waitingForPermission).toBe(true);
	});

	it("imports a long request only when combining it with new Pi instructions would clip it", async () => {
		const { runtime, history } = setup();
		const options = { sessionId: "warm-long", apiKey: "test-key" };
		const systemPrompt = "Rules. ".repeat(5_000);
		const start = user("π".repeat(85_000));
		const first = await drain(runtime.stream(model, { systemPrompt, messages: [start] }, options));
		expect(first.stopReason).toBe("stop");
		expect(history.native.materialized[0]?.records).toMatchObject([{ kind: "user", texts: [start.content] }]);
		const long = user("x".repeat(170_000), 2);
		const next = await drain(runtime.stream(model, { systemPrompt, messages: [start, first, long] }, options));
		expect(next.stopReason).toBe("stop");
		expect(history.native.materialized).toHaveLength(1);
	});

	it("continues from an oversized steering message and the recorded tool result instead of clipping the message", async () => {
		const { runtime, history } = setup();
		const id = "long-steering";
		const prompt = user("use bridge");
		const slice = await turn(runtime, [prompt], id);
		const call = slice.content.find(block => block.type === "toolCall");
		if (!call) throw new Error("Missing tool call");
		const text = "x".repeat(200_000) + "TAIL";
		const reply = await turn(runtime, [prompt, slice,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "done" }], isError: false, timestamp: 2 },
			user(text, 3),
		], id);
		expect(reply.stopReason).toBe("stop");
		expect(history.native.materialized[0]?.records.slice(-2)).toMatchObject([
			{ kind: "result", text: "done" },
			{ kind: "user", media: [{ mimeType: "text/plain", data: Buffer.from(text).toString("base64") }] },
		]);
	});

	it.each(["accept", "reject", "abort"])("sends steering as user input while the MCP call is parked (%s)", async (outcome) => {
		const { runtime, history } = setup();
		const id = "steering";
		register(runtime, { piSessionId: id });
		const prompt = user(outcome === "abort" ? "use bridge delayed" : "use bridge usage");
		const slice = await turn(runtime, [prompt], id);
		const call = slice.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("missing tool call");
		const result = { role: "toolResult" as const, toolCallId: call.id, toolName: call.name,
			content: [{ type: "text" as const, text: "tool output" }], isError: false, timestamp: 2 };
		const steer = user(outcome === "reject" ? "reject steering" : "STEER_NOW", 3);
		const messages = [prompt, slice, result, steer];
		const controller = new AbortController();
		const pending = turn(runtime, messages, id, controller.signal);
		if (outcome === "abort") {
			await vi.waitFor(async () => expect((await runtime.snapshot()).processes[0]?.waitingForTools).toBe(0));
			controller.abort();
		}
		const reply = await pending;
		if (outcome === "accept") {
			expect(reply.stopReason).toBe("stop");
			expect(reply.content).toContainEqual({ type: "text", text: "MCP: tool output\nUser: STEER_NOW" });
			expect(reply.usage.totalTokens).toBe(1800);
			expect((await runtime.snapshot()).metrics.totals).toMatchObject({ turns: 1, input: 3300, output: 300 });
			expect((await turn(runtime, [...messages, reply, user("next", 4)], id)).stopReason).toBe("stop");
			expect(generations(history, id)).toHaveLength(1);
			expect(history.native.materialized).toHaveLength(0);
		} else {
			expect(reply.stopReason).toBe(outcome === "abort" ? "aborted" : "error");
			if (outcome === "reject") expect(reply.errorMessage).toContain("Steering refused");
			expect(history.catalog.receipts(generations(history, id)[0]!.nativeSessionId)).toHaveLength(0);
			expect((await turn(runtime, [user("next")], id)).stopReason).toBe("stop");
		}
	});

	it("delivers racing identical tool results once and rejects the duplicate without replacing the running prompt", async () => {
		const { runtime, history } = setup();
		register(runtime, { piSessionId: "race" });
		const prompt = user("use bridge");
		const slice = await turn(runtime, [prompt], "race");
		const call = slice.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing tool call");
		const result = { role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: "TOOL_OUTPUT" }], isError: false, timestamp: 2 };

		const [first, second] = await Promise.all([turn(runtime, [prompt, slice, result], "race"), turn(runtime, [prompt, slice, result], "race")]);
		expect([first.stopReason, second.stopReason].sort()).toEqual(["error", "stop"]);
		const [reply, duplicate] = first.stopReason === "stop" ? [first, second] : [second, first];
		expect(duplicate.errorMessage).toContain("already delivered");

		const next = await turn(runtime, [prompt, slice, result, reply, user("next", 3)], "race");
		expect(next.stopReason).toBe("stop");
		expect(history.native.materialized).toEqual([]);
	});

	it("gives requests that disable continuation a private conversation that is never catalogued", async () => {
		const { runtime, history } = setup();
		const reply = await drain(runtime.stream(model, { messages: [user("a")] }, { sessionId: "warm", apiKey: "test-key", disableContinuation: true }));
		expect(reply.stopReason).toBe("stop");
		expect(history.catalog.generations()).toEqual([]);
		await vi.waitFor(() => expect(history.native.discarded).toHaveLength(1));
	});
});
