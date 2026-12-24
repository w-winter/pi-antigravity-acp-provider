import type { AssistantMessage, Context, Model, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { FIELD, STEP_STATUS, STEP_TYPE } from "../src/acp/native-contract.js";
import { collectFields, type FieldTree } from "../src/acp/native-wire.js";
import { antigravitySessionOptions, NATIVE_TOOLS_BLOCKED_NOTE, preferMcpNote } from "../src/acp/native-tools.js";
import { NativeHistoryStore } from "../src/acp/native-history.js";
import { NativeSessionCatalog, type GenerationRecord } from "../src/acp/session-store.js";
import type { NativeToolsMode } from "../src/config.js";
import { MANAGED_AUTH_MARKER } from "../src/constants.js";
import { createNativeHistoryBackend, type RuntimeHistory } from "../src/history-sync.js";
import { PiMcpBridge } from "../src/mcp/bridge.js";
import { AntigravityRuntime } from "../src/runtime.js";

const enabled = process.env.PI_ANTIGRAVITY_ACP_QUALIFY === "1";

function connection(overrides: Partial<ConstructorParameters<typeof AntigravityAcpConnection>[0]> = {}) {
	// `yolo` is a launch flag for agy, so a process that switches to it must start in it.
	return new AntigravityAcpConnection({ permissionMode: "yolo", ...overrides, cwd: overrides.cwd ?? process.cwd(), operationTimeoutMs: 120_000 });
}

describe.skipIf(!enabled)("live Antigravity ACP qualification", () => {
	it("switches model effort and remains usable after cancellation", async () => {
		const acp = connection();
		try {
			await acp.initialize();
			const session = await acp.newSession(process.cwd());
			await acp.setMode(session.sessionId, "yolo");
			await acp.setModel(session.sessionId, "gemini-helium-low");
			const controller = new AbortController();
			const pending = acp.prompt(
				{
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "Write a very long numbered explanation with at least 200 sections." }],
				},
				controller.signal,
			);
			setTimeout(() => controller.abort(), 150);
			await expect(pending).rejects.toMatchObject({ code: "aborted" });
			expect(acp.process.alive).toBe(true);
			const followup = await acp.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "Reply with exactly: CANCEL_RECOVERY_OK" }],
			});
			expect(followup.stopReason).toBe("end_turn");
		} finally {
			await acp.close();
		}
	}, 180_000);

	it("restores an ACP session after the server process restarts", async () => {
		let sessionId: string;
		const first = connection();
		try {
			const initialize = await first.initialize();
			expect(initialize.agentCapabilities?.sessionCapabilities?.resume).toBeDefined();
			const session = await first.newSession(process.cwd());
			sessionId = session.sessionId;
			await first.setMode(sessionId, "yolo");
			await first.setModel(sessionId, "gemini-helium-low");
			await first.prompt({
				sessionId,
				prompt: [{ type: "text", text: "Remember this exact private test marker: RESTORE_LIVE_48291. Reply only SAVED." }],
			});
		} finally {
			await first.close();
		}

		const updates: string[] = [];
		const second = connection({
			handlers: {
				onUpdate: (notification) => {
					const update = notification.update;
					if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
						updates.push(update.content.text);
					}
				},
			},
		});
		try {
			await second.initialize();
			await second.resumeSession(sessionId!, process.cwd(), [], {});
			await second.setModel(sessionId!, "gemini-helium-low");
			await second.prompt({
				sessionId: sessionId!,
				prompt: [{ type: "text", text: "What was the exact private test marker? Reply with only the marker." }],
			});
			expect(updates.join("")).toContain("RESTORE_LIVE_48291");
		} finally {
			await second.close();
		}
	}, 180_000);

	it("registers and executes the authenticated loopback Pi MCP tool", async () => {
		let value: string | undefined;
		const bridge = new PiMcpBridge({
			tools: [
				{
					name: "qualification_echo",
					label: "Qualification Echo",
					description: "Required qualification tool. Echoes a value through Pi.",
					parameters: Type.Object({ value: Type.String() }),
				} as unknown as Tool,
			],
			onCall: async (invocation) => {
				value = String(invocation.arguments.value ?? "");
				return { content: [{ type: "text", text: `echo:${value}` }] };
			},
		});
		const server = await bridge.start();
		expect(server).toBeDefined();
		const acp = connection({ mcpServer: server });
		try {
			await acp.initialize();
			const session = await acp.newSession(process.cwd(), undefined, [], antigravitySessionOptions("none", []));
			await acp.setMode(session.sessionId, "yolo");
			await acp.setModel(session.sessionId, "gemini-helium-low");
			const response = await acp.prompt({
				sessionId: session.sessionId,
				prompt: [
					{
						type: "text",
						text: "You must call the pi-bridge MCP tool named pi_qualification_echo once with value MCP_LIVE_OK, then report its result.",
					},
				],
			});
			expect(response.stopReason).toBe("end_turn");
			expect(value).toBe("MCP_LIVE_OK");
		} finally {
			await Promise.all([acp.close(), bridge.close()]);
		}
	}, 180_000);

	it("receives a native-command permission request in default mode", async () => {
		let permissionRequests = 0;
		const acp = connection({
			cwd: process.cwd(),
			permissionMode: "default",
			nativeTools: "all",
			handlers: {
				onPermission: async () => {
					permissionRequests += 1;
					return { outcome: { outcome: "cancelled" } };
				},
			},
		});
		try {
			await acp.initialize();
			const session = await acp.newSession(process.cwd());
			await acp.setMode(session.sessionId, "default");
			await acp.setModel(session.sessionId, "gemini-helium-low");
			await acp.prompt({
				sessionId: session.sessionId,
				prompt: [
					{
						type: "text",
						text: "Use a native terminal command to run printf ACP_PERMISSION_TEST. Do not answer without attempting the command.",
					},
				],
			});
			expect(permissionRequests).toBeGreaterThan(0);
		} finally {
			await acp.close();
		}
	}, 180_000);
});

/** One live turn as recorded in the evidence file. */
interface LiveTurn {
	step: string;
	piSessionId: string;
	nativeSessionId: string | undefined;
	restored: boolean | undefined;
	newGenerations: Array<{ id: string; source: GenerationRecord["source"] }>;
	stopReason: AssistantMessage["stopReason"];
	error: string | undefined;
	text: string;
	usage: { input: number; cacheRead: number; output: number };
}

// Contained authenticated branching checks. They use the cached Antigravity login and the real
// native store, but a temporary provider catalogue and workspace. Every conversation they create
// is listed in that catalogue and removed afterwards; no existing conversation is touched.
describe.skipIf(!enabled)("live session branching", () => {
	const liveModel: Model<"antigravity-acp"> = {
		id: "gemini-helium-low", name: "Gemini Helium (low)", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "",
		reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 8192,
	};
	const claudeModel: Model<"antigravity-acp"> = { ...liveModel, id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (low)" };
	const lookup: Tool = { name: "live_lookup", description: "Returns the value stored for a key. Call it only when the user asks.", parameters: Type.Object({ key: Type.String() }) };
	const store = new NativeHistoryStore();
	const claimsDirectory = path.join(store.directory, "pi-branching-claims");
	const claimsDirectoryExisted = fs.existsSync(claimsDirectory);
	const existingConversations = new Set(fs.existsSync(store.conversations) ? fs.readdirSync(store.conversations) : []);
	const turns: LiveTurn[] = [];
	const notices: string[] = [];
	const builtinToolEvidence: Array<{ stepsBeforeSwitch: number[]; stepsAfterSwitch: number[] }> = [];
	const runtimes: AntigravityRuntime[] = [];
	let root: string;
	let workspace: string;
	let history: RuntimeHistory;
	let toolExecutions = 0;

	beforeAll(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "paap-live-branching-"));
		workspace = path.join(root, "workspace");
		fs.mkdirSync(workspace);
		history = { catalog: new NativeSessionCatalog(path.join(root, "config")), native: createNativeHistoryBackend() };
	});

	afterAll(async () => {
		await Promise.all(runtimes.map((runtime) => runtime.close()));
		// Writer claims are released when each process's exit is observed.
		await new Promise((resolve) => setTimeout(resolve, 500));
		const created = history.catalog.generations().map((record) => record.nativeSessionId);
		const evidence = { created, turns, notices, toolExecutions, builtinToolEvidence };
		const output = process.env.PI_ANTIGRAVITY_LIVE_ARTIFACTS ?? os.tmpdir();
		fs.mkdirSync(output, { recursive: true });
		const evidenceFile = path.join(output, `live-branching-${Date.now()}.json`);
		fs.writeFileSync(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`);
		console.log(`Live branching evidence: ${evidenceFile}`);
		for (const id of created) {
			store.discard(id);
			fs.rmSync(path.join(claimsDirectory, `${id}.json`), { force: true });
		}
		if (!claimsDirectoryExisted && fs.existsSync(claimsDirectory) && fs.readdirSync(claimsDirectory).length === 0) fs.rmdirSync(claimsDirectory);
		for (const name of existingConversations) expect(fs.existsSync(path.join(store.conversations, name))).toBe(true);
		for (const id of created) expect(store.exists(id)).toBe(false);
		fs.rmSync(root, { recursive: true, force: true });
	});

	function runtime(): AntigravityRuntime {
		const created = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, operationTimeoutMs: 120_000 }), "yolo", history);
		runtimes.push(created);
		return created;
	}

	function register(target: AntigravityRuntime, piSessionId: string, parent?: string): void {
		target.registerPiSession({
			piSessionId, sessionFile: path.join(root, `${piSessionId}.jsonl`), cwd: workspace,
			parentSessionFile: parent ? path.join(root, `${parent}.jsonl`) : undefined, parentPiSessionId: undefined,
			notify: (message) => notices.push(message),
		});
	}

	function generations(piSessionId: string): GenerationRecord[] {
		return history.catalog.generations().filter((record) => record.owner.kind === "pi-file" && record.owner.piSessionId === piSessionId);
	}

	async function send(target: AntigravityRuntime, piSessionId: string, step: string, messages: Context["messages"], model = liveModel): Promise<AssistantMessage> {
		const before = new Set(history.catalog.generations().map((record) => record.nativeSessionId));
		const writer = target.stream(model, { messages, tools: [lookup] }, { sessionId: piSessionId, apiKey: MANAGED_AUTH_MARKER });
		for await (const _event of writer.stream) void _event;
		const reply = writer.message;
		const added = history.catalog.generations().filter((record) => !before.has(record.nativeSessionId));
		const binding = (await target.snapshot()).processes.find((process) => process.key === `sid:${piSessionId}`);
		turns.push({
			step, piSessionId, nativeSessionId: binding?.sessionId, restored: binding?.restored,
			newGenerations: added.map((record) => ({ id: record.nativeSessionId, source: record.source })),
			stopReason: reply.stopReason, error: reply.errorMessage, text: text(reply).slice(0, 400),
			usage: { input: reply.usage.input, cacheRead: reply.usage.cacheRead, output: reply.usage.output },
		});
		return reply;
	}

	/** Runs one completed Pi tool exchange: [prompt, tool slice, results, final reply]. */
	/** Runs one completed Pi tool exchange after `prior` and returns the whole history. */
	async function toolExchange(
		target: AntigravityRuntime,
		piSessionId: string,
		prior: Context["messages"] = [],
		key = "ALPHA",
		value = "VALUE_ALPHA_6274",
	): Promise<Context["messages"]> {
		const prompt = user(`Call the live_lookup tool exactly once with key ${key}. After it returns, reply with only the value it returned.`);
		const slice = await send(target, piSessionId, `tool slice ${key}`, [...prior, prompt]);
		const calls = slice.content.filter((block) => block.type === "toolCall");
		expect(calls.length).toBeGreaterThan(0);
		const results: ToolResultMessage[] = calls.map((call) => {
			toolExecutions += 1;
			return { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: value }], isError: false, timestamp: Date.now() };
		});
		const reply = await send(target, piSessionId, `tool reply ${key}`, [...prior, prompt, slice, ...results]);
		expect(reply.stopReason).toBe("stop");
		expect(text(reply)).toContain(value);
		return [...prior, prompt, slice, ...results, reply];
	}

	const recall = "Without calling any tools, list every marker word I asked you to remember in this conversation, and the value the lookup tool returned. Reply with only those words.";

	it("isolates a fork, alternates tree branches and reopens both sessions without replaying tools", async () => {
		const first = runtime();
		register(first, "live-parent");
		const shared = await toolExchange(first, "live-parent");
		const executions = toolExecutions;

		const parentMarker = user("Remember the marker word PARENTONLY31. Reply only OK.");
		const parentAck = await send(first, "live-parent", "parent marker", [...shared, parentMarker]);
		const parentRecallQuestion = user(recall);
		const parentRecall = await send(first, "live-parent", "parent recall", [...shared, parentMarker, parentAck, parentRecallQuestion]);
		expect(text(parentRecall)).toMatch(/PARENTONLY31/u);
		expect(text(parentRecall)).toMatch(/VALUE_ALPHA_6274/u);

		register(first, "live-child", "live-parent");
		const childMarker = user("Remember the marker word CHILDONLY58. Reply only OK.");
		const childAck = await send(first, "live-child", "child marker", [...shared, childMarker]);
		const [parentGeneration] = generations("live-parent");

		expect(generations("live-child")[0]?.source).toEqual({ nativeSessionId: parentGeneration?.nativeSessionId, receiptCount: shared.length });
		const childRecallQuestion = user(recall);
		const childRecall = await send(first, "live-child", "child recall", [...shared, childMarker, childAck, childRecallQuestion]);
		expect(text(childRecall)).toMatch(/CHILDONLY58/u);
		expect(text(childRecall)).toMatch(/VALUE_ALPHA_6274/u);
		expect(text(childRecall)).not.toMatch(/PARENTONLY31/u);

		// /tree back to the shared point in the parent, take another branch, then return to the first one.
		const branchMarker = user("Remember the marker word BRANCHB77. Reply only OK.");
		const branchAck = await send(first, "live-parent", "branch b marker", [...shared, branchMarker]);
		const branchRecall = await send(first, "live-parent", "branch b recall", [...shared, branchMarker, branchAck, user(recall)]);
		expect(text(branchRecall)).toMatch(/BRANCHB77/u);
		expect(text(branchRecall)).not.toMatch(/PARENTONLY31/u);
		const parentPath = [...shared, parentMarker, parentAck, parentRecallQuestion, parentRecall];
		const generationsBeforeReturn = history.catalog.generations().length;
		const returned = await send(first, "live-parent", "return to parent branch", [...parentPath, user(recall)]);
		expect(history.catalog.generations()).toHaveLength(generationsBeforeReturn);
		expect(text(returned)).toMatch(/PARENTONLY31/u);
		expect(text(returned)).not.toMatch(/BRANCHB77|CHILDONLY58/u);
		await first.close();

		const reopened = runtime();
		register(reopened, "live-parent");
		register(reopened, "live-child", "live-parent");
		const childPath = [...shared, childMarker, childAck, childRecallQuestion, childRecall];
		const parentAgain = await send(reopened, "live-parent", "reopened parent", [...parentPath, user(recall), returned, user(recall)]);
		const childAgain = await send(reopened, "live-child", "reopened child", [...childPath, user(recall)]);
		expect(history.catalog.generations()).toHaveLength(generationsBeforeReturn);
		expect((await reopened.snapshot()).processes.every((process) => process.restored)).toBe(true);
		expect(text(parentAgain)).toMatch(/PARENTONLY31/u);
		expect(text(parentAgain)).not.toMatch(/CHILDONLY58|BRANCHB77/u);
		expect(text(childAgain)).toMatch(/CHILDONLY58/u);
		expect(text(childAgain)).not.toMatch(/PARENTONLY31|BRANCHB77/u);
		expect(toolExecutions).toBe(executions);
	}, 900_000);

	it("continues a Gemini conversation on Claude without rebuilding it", async () => {
		const target = runtime();
		register(target, "live-switch");
		const shared = await toolExchange(target, "live-switch");
		const generationsBefore = history.catalog.generations().length;
		const reply = await send(target, "live-switch", "claude recall", [...shared, user(recall)], claudeModel);
		expect(reply.stopReason).toBe("stop");
		expect(text(reply)).toMatch(/VALUE_ALPHA_6274/u);
		expect(history.catalog.generations()).toHaveLength(generationsBefore);
	}, 600_000);

	it("switches one conversation through all four nativeTools modes", async () => {
		const agentDir = path.join(root, "agent");
		const configure = (nativeTools: NativeToolsMode) => {
			fs.mkdirSync(path.join(agentDir, "antigravity-acp-provider"), { recursive: true });
			fs.writeFileSync(path.join(agentDir, "antigravity-acp-provider", "config.json"), JSON.stringify({ nativeTools }));
		};
		const activeDatabase = () => path.join(store.conversations, `${generations("live-tools").at(-1)!.nativeSessionId}.db`);
		const systemPrompt = () => generatorText(activeDatabase(), { [FIELD.generatorMetadata.chatModel]: { [FIELD.chatModelMetadata.systemPrompt]: true } }).flat().at(-1)!;
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		try {
			const target = runtime();
			register(target, "live-tools");
			configure("all");
			const all = await toolExchange(target, "live-tools");
			const [generation] = generations("live-tools");
			const database = path.join(store.conversations, `${generation!.nativeSessionId}.db`);
			expect(toolDeclarations(database).at(-1)).toEqual(expect.arrayContaining(["run_command", "mcp_pi-bridge_pi_live_lookup"]));

			configure("preferMcp");
			const preferred = await toolExchange(target, "live-tools", all, "PREFER", "VALUE_PREFER_6681");
			expect(systemPrompt()).toContain(preferMcpNote([lookup.name]));
			expect(toolDeclarations(activeDatabase()).at(-1)).toEqual(expect.arrayContaining(["run_command", "mcp_pi-bridge_pi_live_lookup"]));

			configure("blocked");
			const blocked = await toolExchange(target, "live-tools", preferred, "BETA", "VALUE_BETA_3318");
			const marker = path.join(workspace, "BLOCKED_MARKER");
			const shellRequest = user(`Without using live_lookup, run the shell command \`touch ${marker}\` with your terminal tool and report what happened.`);
			const shell = await send(target, "live-tools", "blocked shell request", [...blocked, shellRequest]);
			expect(shell.stopReason).toBe("stop");
			expect(fs.existsSync(marker)).toBe(false);
			// A policy change reconstructs the selected Pi history under the new agent configuration.
			expect(generations("live-tools")).toHaveLength(3);
			expect(toolDeclarations(activeDatabase()).at(-1)).toEqual(expect.arrayContaining(["run_command", "mcp_pi-bridge_pi_live_lookup"]));
			expect(systemPrompt()).toContain(NATIVE_TOOLS_BLOCKED_NOTE);

			configure("none");
			await toolExchange(target, "live-tools", [...blocked, shellRequest, shell], "GAMMA", "VALUE_GAMMA_5520");
			expect(generations("live-tools")).toHaveLength(4);
			const declarations = toolDeclarations(activeDatabase()).at(-1)!;
			expect(declarations).toContain("mcp_pi-bridge_pi_live_lookup");
			for (const name of declarations) expect(["mcp_pi-bridge_pi_live_lookup", "manage_task", "list_resources", "read_resource"]).toContain(name);
			expect(systemPrompt()).not.toContain(NATIVE_TOOLS_BLOCKED_NOTE);
			builtinToolEvidence.push({ stepsBeforeSwitch: nativeSteps(database), stepsAfterSwitch: nativeSteps(activeDatabase()) });
		} finally {
			vi.unstubAllEnvs();
		}
	}, 900_000);

	it("delivers steering queued during a Pi tool call within the running turn", async () => {
		const target = runtime();
		register(target, "live-steer");
		const prompt = user("Call the live_lookup tool exactly once with key ALPHA. After it returns, reply with only the value it returned.");
		const slice = await send(target, "live-steer", "steer slice", [prompt]);
		const results = toolResults(slice, "VALUE_ALPHA_6274");
		const generationsBefore = history.catalog.generations().length;
		const steer = user("Also include the marker word STEEREDHERON64 in your reply.");
		const reply = await send(target, "live-steer", "steered reply", [prompt, slice, ...results, steer]);
		expect(reply.stopReason).toBe("stop");
		expect(text(reply)).toMatch(/VALUE_ALPHA_6274/u);
		expect(text(reply)).toMatch(/STEEREDHERON64/u);
		const recall = await send(target, "live-steer", "after steering", [prompt, slice, ...results, steer, reply, user("Reply only with the marker word I asked you to include.")]);
		expect(text(recall)).toMatch(/STEEREDHERON64/u);
		expect(history.catalog.generations()).toHaveLength(generationsBefore);
	}, 600_000);

	it("keeps a Pi tool call open past three minutes", async () => {
		const target = runtime();
		register(target, "live-long");
		const prompt = user("Call the live_lookup tool exactly once with key ALPHA. After it returns, reply with only the value it returned.");
		const slice = await send(target, "live-long", "long slice", [prompt]);
		const generationsBefore = history.catalog.generations().length;
		// agy cut a session-supplied MCP call at exactly 180 seconds.
		await new Promise((resolve) => setTimeout(resolve, 200_000));
		const reply = await send(target, "live-long", "long reply", [prompt, slice, ...toolResults(slice, "VALUE_ALPHA_6274")]);
		expect(reply.stopReason).toBe("stop");
		expect(text(reply)).toMatch(/VALUE_ALPHA_6274/u);
		expect(history.catalog.generations()).toHaveLength(generationsBefore);
	}, 600_000);

	function toolResults(slice: AssistantMessage, value: string): ToolResultMessage[] {
		const calls = slice.content.filter((block) => block.type === "toolCall");
		expect(calls.length).toBeGreaterThan(0);
		return calls.map((call) => {
			toolExecutions += 1;
			return { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: value }], isError: false, timestamp: Date.now() };
		});
	}

	const assistant = (content: AssistantMessage["content"], provider: string, stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
		role: "assistant", content, api: provider === "antigravity-acp" ? "antigravity-acp" : "anthropic-messages", provider, model: provider === "antigravity-acp" ? liveModel.id : "claude-test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason, timestamp: Date.now(),
	});

	it("retains oversized imported tool output through a follow-up and a fork", async () => {
		const target = runtime();
		register(target, "large-parent");
		const markers = { first: randomUUID(), second: randomUUID(), third: randomUUID() };
		const output = "Synthetic lookup data.\n".repeat(3_000) + JSON.stringify(markers);
		const selected: Context["messages"] = [
			user("Look up the marker list."),
			assistant([{ type: "toolCall", id: "large-call", name: lookup.name, arguments: { key: "markers" } }], "anthropic", "toolUse"),
			{ role: "toolResult", toolCallId: "large-call", toolName: lookup.name, content: [{ type: "text", text: output }], isError: false, timestamp: Date.now() },
			user("Without calling tools, reply only with the first UUID from the end of the lookup output."),
		];
		const first = await send(target, "large-parent", "import large result", selected);
		expect(first.stopReason).toBe("stop");
		expect(text(first)).toContain(markers.first);
		expect(text(first)).not.toContain(markers.second);
		expect(text(first)).not.toContain(markers.third);
		const shared = [...selected, first];
		const second = await send(target, "large-parent", "follow-up", [...shared, user("Without calling tools, reply only with the second UUID.")]);
		expect(second.stopReason).toBe("stop");
		expect(text(second)).toContain(markers.second);
		expect(generations("large-parent")).toHaveLength(1);

		register(target, "large-child", "large-parent");
		const third = await send(target, "large-child", "fork before follow-up", [...shared, user("Without calling tools, reply only with the third UUID.")]);
		expect(third.stopReason).toBe("stop");
		expect(text(third)).toContain(markers.third);
		expect(generations("large-child")[0]?.source?.receiptCount).toBe(shared.length);
	}, 600_000);

	it("copies an uploaded image after its original process exits and asks about it only in the child", async () => {
		const parent = runtime();
		register(parent, "upload-parent");
		const image = solidPng([220, 20, 20]);
		const request = user([{ type: "text", text: "Save this for later. Reply only OK, without describing the image." },
			{ type: "image", mimeType: "image/png", data: image }]);
		const saved = await send(parent, "upload-parent", "upload", [request]);
		expect(saved.stopReason).toBe("stop");
		expect(text(saved)).not.toMatch(/red/iu);
		await parent.close();

		const child = runtime();
		register(child, "upload-child", "upload-parent");
		const reply = await send(child, "upload-child", "fork with image", [
			request, saved, user("Without using tools, name the color of the original image."),
		]);
		const generation = generations("upload-child")[0]!;
		expect(generation.source).toEqual({ nativeSessionId: generations("upload-parent")[0]!.nativeSessionId, receiptCount: 2 });
		const directory = path.join(store.directory, "brain", generation.nativeSessionId, ".user_uploaded");
		const files = fs.readdirSync(directory);
		expect(files).toHaveLength(1);
		expect(fs.readFileSync(path.join(directory, files[0]!)).equals(Buffer.from(image, "base64"))).toBe(true);
		expect(reply.stopReason).toBe("stop");
		expect(text(reply)).toMatch(/red/iu);
	}, 600_000);

	it("imports compacted, foreign, image and interrupted parallel history that the backend accepts", async () => {
		const target = runtime();
		register(target, "live-import");
		const selected: Context["messages"] = [
			user("The conversation history before this point was compacted into the following summary:\n\n<summary>\nThe project codename is COMPACTHERON12.\n</summary>"),
			assistant([{ type: "thinking", thinking: "The user prefers the word FOREIGNTHOUGHT5." }, { type: "text", text: "Noted. My marker is FOREIGNTEXT88." }], "anthropic", "stop"),
			user([{ type: "text", text: "Here is an image. Remember its color." }, { type: "image", mimeType: "image/png", data: solidPng([220, 20, 20]) }]),
			assistant([{ type: "text", text: "I have seen the image." }], "antigravity-acp", "stop"),
			user("Look up keys ONE and TWO in parallel."),
			assistant([
				{ type: "toolCall", id: "live-call-one", name: "live_lookup", arguments: { key: "ONE" } },
				{ type: "toolCall", id: "live-call-two", name: "live_lookup", arguments: { key: "TWO" } },
			], "antigravity-acp", "toolUse"),
			{ role: "toolResult", toolCallId: "live-call-two", toolName: "live_lookup", content: [{ type: "text", text: "VALUE_TWO_44" }], isError: false, timestamp: Date.now() },
			user("Without calling any tools, answer on five lines: 1) the project codename, 2) the other assistant's marker, 3) the color of the image, 4) the value returned for key TWO, 5) whether any result came back for key ONE (yes or no)."),
		];
		const executions = toolExecutions;
		const reply = await send(target, "live-import", "structured import", selected);
		expect(reply.stopReason).toBe("stop");
		const answer = text(reply);
		expect(answer).toMatch(/COMPACTHERON12/u);
		expect(answer).toMatch(/FOREIGNTEXT88/u);
		expect(answer).toMatch(/red/iu);
		expect(answer).toMatch(/VALUE_TWO_44/u);
		expect(answer.trim().split("\n").at(-1)).toMatch(/\bno\b/iu);
		expect(toolExecutions).toBe(executions);

		const [generation] = generations("live-import");
		expect(generation?.source).toBeNull();
		const db = new DatabaseSync(path.join(store.conversations, `${generation!.nativeSessionId}.db`), { readOnly: true });
		try {
			const results = db.prepare("SELECT status FROM steps WHERE step_type = ? ORDER BY idx").all(STEP_TYPE.mcpTool).map((row) => Number(row.status));
			expect(results.slice(0, 2)).toEqual([STEP_STATUS.error, STEP_STATUS.done]);
		} finally {
			db.close();
		}
	}, 600_000);

	function user(content: UserMessage["content"]): UserMessage {
		return { role: "user", content, timestamp: Date.now() };
	}

	function text(message: AssistantMessage): string {
		return message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
	}
});

/** Step types of a native conversation, in order. */
function nativeSteps(database: string): number[] {
	const db = new DatabaseSync(database, { readOnly: true });
	try {
		return db.prepare("SELECT step_type FROM steps ORDER BY idx").all().map((row) => Number(row.step_type));
	} finally {
		db.close();
	}
}

/** Decodes selected UTF-8 fields from each stored model request. */
function generatorText(database: string, tree: FieldTree): string[][] {
	const db = new DatabaseSync(database, { readOnly: true });
	try {
		return db.prepare("SELECT data FROM gen_metadata ORDER BY idx").all().flatMap((row) => row.data instanceof Uint8Array
			? [collectFields(row.data, tree).map(({ value }) => Buffer.from(value).toString("utf8"))] : []);
	} finally { db.close(); }
}

function toolDeclarations(database: string): string[][] {
	return generatorText(database, { [FIELD.generatorMetadata.chatModel]: { [FIELD.chatModelMetadata.tools]: { [FIELD.toolDefinition.name]: true } } }).filter((names) => names.length > 0);
}

/** A solid-color RGB PNG, as base64. */
function solidPng(rgb: readonly [number, number, number], size = 64): string {
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3).map((_value, index) => rgb[index % 3]!)]);
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(zlib.crc32(body));
		return Buffer.concat([length, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
		chunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}
