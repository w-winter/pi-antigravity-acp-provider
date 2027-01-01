import type {
	InitializeResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { Context, ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { AntigravityAcpConnection } from "./acp/connection.js";
import { QUALIFIED_CLI_RELEASE } from "./acp/cli-runtime.js";
import type { PromptHistory, PromptModelCheck, WarmMiss } from "./acp/history-events.js";
import { AntigravityAcpError } from "./acp/errors.js";
import type { NativePromptStats } from "./acp/native-history.js";
import { declaredPiTool, type AntigravitySessionOptions } from "./acp/native-tools.js";
import type { HttpMcpServer } from "./acp/process.js";
import { sessionModes, type AcpNewSessionResponse, type SessionState } from "./acp/session-state.js";
import { ownerPiSessionId } from "./acp/session-store.js";
import type { NativeToolsMode, PermissionMode } from "./config.js";
import { PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "./constants.js";
import type { HistoryClaims } from "./history.js";
import type { ContinuationVerdict, GenerationState, HistorySync, TurnLedger } from "./history-sync.js";
import { PiMcpBridge, piToolFingerprint, planToolProjection, type PiToolInvocation, type ToolOmission } from "./mcp/bridge.js";
import { checkResponseModel } from "./models.js";
import { adaptPromptToCapabilities, buildLivePrompt } from "./stream/context.js";
import type { PiEventWriter } from "./stream/pi-events.js";
import type { promptInputCounts } from "./stream/usage.js";

const PERMISSION_TIMEOUT_MS = 120_000;
/** The `details` the provider's permission tool returns. */
const PERMISSION_RESULT = Type.Object({
	kind: Type.Literal(PERMISSION_RESULT_KIND),
	requestId: Type.String(),
	optionId: Type.Optional(Type.String()),
	cancelled: Type.Boolean(),
});
const TOOL_BATCH_MS = 100;

export interface PendingPermission {
	id: string;
	request: RequestPermissionRequest;
	resolve: (response: RequestPermissionResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

export interface PendingPiTool {
	invocation: PiToolInvocation;
	/** Resolve the MCP request and release its bounded work-watchdog hold. */
	resolve: (result: CallToolResult) => void;
}

/** One runtime process bound to a native conversation, plus the state of its running ACP prompt. */
export interface Binding {
	key: string;
	connection: AntigravityAcpConnection;
	initialize: InitializeResponse;
	session: AcpNewSessionResponse;
	mode: PermissionMode;
	/** Antigravity built-in tools this conversation was opened with. */
	nativeTools: NativeToolsMode;
	modelId: string;
	/** The native conversation this process writes and the Pi history it verifiably holds. */
	generation: GenerationState;
	/** Present while an ACP prompt runs: the Pi history it received and any slice awaiting results. */
	turn: (TurnLedger & { stats: NativePromptStats | undefined; modelCheck: PromptModelCheck }) | undefined;
	writer: PiEventWriter | undefined;
	permission: PendingPermission | undefined;
	pendingTools: Map<string, PendingPiTool>;
	/** Latest `usage_update.used` and the number of positive usage notifications for this prompt. */
	contextUsed: number | undefined;
	usageUpdates: number;
	toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
	bridge: PiMcpBridge | undefined;
	toolFingerprint: string;
	omittedTools: ToolOmission[];
	turnCompletion: Promise<void> | undefined;
	abortRequested: boolean;
	restored: boolean;
	lastUsedAt: number;
	lastUsedSeq: number;
}

export interface PermissionView {
	id: string;
	title: string;
	options: Array<{ id: string; label: string; kind: string }>;
}

export interface PermissionToolResult {
	kind: typeof PERMISSION_RESULT_KIND;
	requestId: string;
	optionId?: string;
	cancelled: boolean;
}

export async function awaitContinuation(binding: Binding, signal?: AbortSignal): Promise<void> {
	const completion = binding.turnCompletion;
	if (!completion) throw new AntigravityAcpError("protocol", "Antigravity prompt ended before Pi could continue");
	if (!signal) {
		await completion;
		return;
	}
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const abort = () => {
		if (binding.turnCompletion !== completion || binding.abortRequested) return;
		abortTurn(binding);
		void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
		killTimer = setTimeout(() => {
			if (binding.turnCompletion === completion) void binding.connection.close();
		}, 1_500);
		killTimer.unref();
	};
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	try {
		await completion;
	} finally {
		signal.removeEventListener("abort", abort);
		if (killTimer) clearTimeout(killTimer);
	}
}

export function requestPiTool(
	binding: Binding | undefined,
	invocation: PiToolInvocation,
): Promise<CallToolResult> {
	const batchWriter = binding?.writer;
	if (!binding || !batchWriter || batchWriter.finished || binding.permission || binding.abortRequested) {
		return Promise.resolve({
			content: [{ type: "text", text: "Pi cannot accept this tool call in the current turn" }],
			isError: true,
		});
	}
	return new Promise<CallToolResult>((resolve) => {
		let release: (() => void) | undefined;
		try {
			release = binding.connection.holdPromptWatchdog(binding.session.sessionId);
			const held = release;
			binding.pendingTools.set(invocation.id, { invocation, resolve: (result) => { held(); resolve(result); } });
			// End the slice that received this call; by the time the timer fires Pi may already
			// be streaming the continuation through a newer writer.
			batchWriter.toolCall(invocation.id, invocation.name, invocation.arguments);
			if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
			const batchTimer = setTimeout(() => {
				if (binding.toolBatchTimer === batchTimer) binding.toolBatchTimer = undefined;
				endSlice(binding, batchWriter);
			}, TOOL_BATCH_MS);
			binding.toolBatchTimer = batchTimer;
			binding.toolBatchTimer.unref();
		} catch {
			binding.pendingTools.delete(invocation.id);
			release?.();
			resolve({ content: [{ type: "text", text: "Pi could not accept the tool call" }], isError: true });
		}
	});
}

export function requestPermission(
	binding: Binding | undefined,
	request: RequestPermissionRequest,
): Promise<RequestPermissionResponse> {
	// In yolo the Pi permission tool is inactive, so a request Antigravity still sends is refused.
	if (!binding?.writer || binding.mode === "yolo" || binding.writer.finished || binding.permission || binding.abortRequested || request.sessionId !== binding.session.sessionId) {
		return Promise.resolve({ outcome: { outcome: "cancelled" } });
	}
	const id = crypto.randomUUID();
	return new Promise<RequestPermissionResponse>((resolve) => {
		const timer = setTimeout(() => {
			if (binding.permission?.id !== id) return;
			binding.permission = undefined;
			resolve({ outcome: { outcome: "cancelled" } });
		}, PERMISSION_TIMEOUT_MS);
		timer.unref();
		binding.permission = { id, request, resolve, timer };
		try {
			binding.writer?.toolCall(id, PERMISSION_TOOL_NAME, { requestId: id });
			// This ends the slice, including any Pi tool calls still in the batching window.
			if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
			binding.toolBatchTimer = undefined;
			if (binding.writer) endSlice(binding, binding.writer);
		} catch {
			clearTimeout(timer);
			binding.permission = undefined;
			resolve({ outcome: { outcome: "cancelled" } });
		}
	});
}

/** Ends an assistant slice whose tool or permission results Pi must return before the prompt can continue. */
export function endSlice(binding: Binding, writer: PiEventWriter): void {
	if (binding.turn && !writer.finished) binding.turn.slice = writer.message;
	writer.done("toolUse");
}

/** Pending call ID to the tool name its result must carry, including a pending permission request. */
export function pendingCalls(binding: Binding): Map<string, string> {
	const pending = new Map([...binding.pendingTools.values()].map((entry) => [entry.invocation.id, entry.invocation.name]));
	if (binding.permission) pending.set(binding.permission.id, PERMISSION_TOOL_NAME);
	return pending;
}

/** Steering must reach agy as user input before the tool results can start the next inference. */
export function deliverContinuation(binding: Binding, verdict: Extract<ContinuationVerdict, { kind: "deliver" }>, context: Context): void {
	const deliver = () => deliverResults(binding, verdict.results, context);
	if (verdict.steering.length === 0) return deliver();
	const prompt = adaptPromptToCapabilities(buildLivePrompt(verdict.steering, undefined), binding.initialize);
	binding.connection.steer({ sessionId: binding.session.sessionId, prompt }, deliver);
}

function deliverResults(binding: Binding, results: readonly ToolResultMessage[], context: Context): void {
	for (const result of results) {
		const tool = binding.pendingTools.get(result.toolCallId);
		if (!tool) continue;
		binding.pendingTools.delete(result.toolCallId);
		tool.resolve(toMcpToolResult(result));
	}
	const permission = binding.permission;
	if (!permission) return;
	const permissionResult = findPermissionResult(context, permission.id);
	binding.permission = undefined;
	clearTimeout(permission.timer);
	if (
		permissionResult && !permissionResult.cancelled && permissionResult.optionId &&
		permission.request.options.some((option) => option.optionId === permissionResult.optionId)
	) {
		permission.resolve({ outcome: { outcome: "selected", optionId: permissionResult.optionId } });
	} else {
		permission.resolve({ outcome: { outcome: "cancelled" } });
	}
}

export function permissionView(permission: PendingPermission): PermissionView {
	const call = permission.request.toolCall;
	const details = {
		kind: call.kind,
		locations: call.locations,
		content: call.content,
		rawInput: call.rawInput,
	};
	const visibleDetails = JSON.stringify(details, null, 2).slice(0, 8_000);
	return {
		id: permission.id,
		title: `${call.title ?? "Antigravity requests permission"}\n\n${visibleDetails}`,
		options: permission.request.options.map((option) => ({
			id: option.optionId,
			label: option.name,
			kind: option.kind,
		})),
	};
}

export function findPermissionResult(context: Context, requestId: string): PermissionToolResult | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role !== "toolResult" ||
			message.toolName !== PERMISSION_TOOL_NAME ||
			message.toolCallId !== requestId
		) {
			continue;
		}
		const details: unknown = message.details;
		if (Value.Check(PERMISSION_RESULT, details) && details.requestId === requestId) return details;
		// A missing/disabled tool or malformed output is an immediate denial,
		// never an implicit approval and never a hung ACP request.
		return {
			kind: PERMISSION_RESULT_KIND,
			requestId,
			cancelled: true,
		};
	}
	return undefined;
}

export function toMcpToolResult(message: ToolResultMessage): CallToolResult {
	return { content: message.content.map(toMcpContent), isError: message.isError };
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	return block.type === "text"
		? { type: "text", text: block.text }
		: { type: "image", data: block.data, mimeType: block.mimeType };
}

export function cancelPermission(binding: Binding): void {
	if (!binding.permission) return;
	clearTimeout(binding.permission.timer);
	binding.permission.resolve({ outcome: { outcome: "cancelled" } });
	binding.permission = undefined;
}

/** Release pending MCP calls and cancel the prompt before Pi retries with different history. */
export function retireTurn(binding: Binding): void {
	abortTurn(binding);
	void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
}

export function abortTurn(binding: Binding): void {
	binding.abortRequested = true;
	cancelPermission(binding);
	cancelPiTools(binding, "Pi turn was aborted before returning the tool result");
}

export function cancelPiTools(binding: Binding, reason: string): void {
	if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
	binding.toolBatchTimer = undefined;
	for (const pending of binding.pendingTools.values()) {
		pending.resolve({ content: [{ type: "text", text: reason }], isError: true });
	}
	binding.pendingTools.clear();
}

/** First failed condition for continuing the current process, independent of the model's token cache. */
export function warmMiss(
	binding: Binding, mode: PermissionMode, nativeTools: NativeToolsMode, tools: NonNullable<Context["tools"]>,
	priorCount: number, claims: HistoryClaims, instructions: string,
): WarmMiss | null {
	if (isConnectionDead(binding.connection)) return "connection-closed";
	if (binding.mode !== mode || sessionModes(binding.connection.getSessionState(binding.session.sessionId))?.currentModeId !== mode) return "permission-mode";
	if (binding.nativeTools !== nativeTools) return "native-tools";
	if (binding.toolFingerprint !== piToolFingerprint(tools)) return "tools";
	if (binding.generation.dirty) return "unfinished-turn";
	const { tip } = binding.generation;
	if (tip.count !== priorCount) return "message-count";
	if (tip.digest !== claims.digest(priorCount)) return "history-edited";
	if (priorCount && tip.instructions !== instructions) return "instructions";
	return null;
}

export function isConnectionDead(connection: AntigravityAcpConnection): boolean {
	return connection.closed === true || !connection.process.alive;
}

export async function restoreSession(
	connection: AntigravityAcpConnection,
	initialize: InitializeResponse,
	sessionId: string,
	cwd: string,
	options: AntigravitySessionOptions,
	signal: AbortSignal | undefined,
): Promise<SessionState> {
	const capabilities = initialize.agentCapabilities;
	if (capabilities?.sessionCapabilities?.resume) {
		try {
			return await connection.resumeSession(sessionId, cwd, [], options, signal);
		} catch (error) {
			// Some Antigravity builds advertise the draft resume method before implementing it.
			if (capabilities.loadSession !== true) throw error;
		}
	}
	if (capabilities?.loadSession === true) return connection.loadSession(sessionId, cwd, [], options, signal);
	throw new AntigravityAcpError("history_unsupported", "This Antigravity ACP runtime advertises no way to restore a conversation");
}

/** The harness reports an inconsistent materialized identity only when the first input reaches it. */
export function identityRejected(binding: Binding | undefined): boolean {
	return /cascade ID mismatch/u.test(binding?.connection.process.stderrTail ?? "");
}

/** Check before releasing a tool call or accepting a reply, while the last verified receipt still marks the start. */
function inspectPrompt(binding: Binding, sync: HistorySync): NativePromptStats & PromptModelCheck {
	const { turn, generation: { record, tip } } = binding;
	if (!turn) throw new AntigravityAcpError("protocol", "Cannot inspect an inactive prompt");
	const nativeSessionId = record.nativeSessionId;
	const { modelCheck } = turn;
	const stats = sync.history.native.promptStats(nativeSessionId, tip.boundary, turn.stats, (index, { responseModel, recordedEffort }) => {
		modelCheck.responseModel = responseModel;
		modelCheck.recordedEffort = recordedEffort;
		const result = checkResponseModel(binding.modelId, responseModel, recordedEffort);
		if (result === "unverified") modelCheck.unverifiedGenerations++;
		if (result !== "mismatch") return;
		modelCheck.modelMismatches++;
		sync.events.append("warning", "model-mismatch", {
			nativeSessionId, piSessionId: ownerPiSessionId(record.owner) ?? null, generationIndex: index,
			model: binding.modelId, responseModel, recordedEffort, cliVersion: QUALIFIED_CLI_RELEASE.version,
		});
		if (modelCheck.modelMismatches === 1) {
			sync.registration(record.owner)?.notify?.(
				`Antigravity model mismatch: requested ${binding.modelId}, response model ${responseModel}, recorded effort ${recordedEffort ?? "unknown"}.`,
				"warning",
			);
		}
	});
	turn.stats = stats;
	if (stats.nativeTruncation || stats.nativeCheckpoint) {
		sync.events.append("error", "native-context-loss", {
			nativeSessionId, piSessionId: ownerPiSessionId(record.owner) ?? null, model: binding.modelId,
			cliVersion: QUALIFIED_CLI_RELEASE.version, ...stats,
		});
		throw new AntigravityAcpError("context_overflow",
			"Antigravity shortened the selected history because it exceeds the context window. Compact in Pi before continuing.");
	}
	return { ...stats, ...modelCheck };
}

/** A shortened history must not authorize a Pi tool call or a permission decision. */
export function checkedToolBinding(binding: Binding | undefined, sync: HistorySync): Binding | undefined {
	if (!binding?.turn || binding.abortRequested || binding.writer?.finished || binding.pendingTools.size) return binding;
	try {
		inspectPrompt(binding, sync);
		return binding;
	} catch (error) {
		binding.writer?.fail(error);
		retireTurn(binding);
		return undefined;
	}
}

export function recordPrompt(
	binding: Binding, sync: HistorySync, route: PromptHistory, priorMessages: number, receivedAt: number,
	counts: ReturnType<typeof promptInputCounts>,
): void {
	const { record, tip, persistent } = binding.generation;
	const stats = inspectPrompt(binding, sync);
	const rebuilt = route.history === "materialize";
	const source = rebuilt ? record.source : null;
	const copiedMessages = source?.receiptCount ?? 0;
	const idleSeconds = route.history === "resume" || route.history === "warm" ? (receivedAt - tip.at) / 1000 : null;
	sync.events.prompt({
		...route, ...counts, ...stats, cliVersion: QUALIFIED_CLI_RELEASE.version, idleSeconds,
		persistent, model: binding.modelId, nativeSessionId: record.nativeSessionId,
		piSessionId: ownerPiSessionId(record.owner) ?? null, priorMessages,
		source: source?.nativeSessionId ?? null, copiedMessages,
		importedMessages: rebuilt ? priorMessages - copiedMessages : 0, usageUpdates: binding.usageUpdates,
	});
}

/** agy can drop tools after accepting the bridge's list. Report changes without invalidating the reply. */
export function checkToolDeclarations(binding: Binding, sync: HistorySync): void {
	const { bridge, generation: { record, tip } } = binding;
	if (!bridge || bridge.empty) return;
	try {
		const names = sync.history.native.declaredTools(record.nativeSessionId, tip.boundary.generators);
		if (!names) return;
		const missing = bridge.piToolNames.filter(name => !names.has(declaredPiTool(name)));
		const previous = new Set(binding.omittedTools.map(tool => tool.name));
		binding.omittedTools = [...bridge.omissions, ...missing.map(name => ({ name, reason: "not declared by agy" }))];
		const added = missing.filter(name => !previous.has(name));
		if (added.length) {
			sync.registration(record.owner)?.notify?.("Antigravity omitted these Pi tools from the model request: " + added.join(", ") +
				". Check tool schemas and the 20,000-token customization budget.", "warning");
		}
	} catch (error) {
		sync.events.append("warning", "tool-declarations", {
			nativeSessionId: record.nativeSessionId, code: error instanceof AntigravityAcpError ? error.code : "unknown",
		});
	}
}

/** Pi tools the agent can call over the loopback MCP bridge, and the ones it cannot. */
export interface ToolProjection {
	bridge: PiMcpBridge | undefined;
	/** The listening bridge, which the agent process lists in its private MCP configuration. */
	server: HttpMcpServer | undefined;
	omittedTools: ToolOmission[];
}

/** Starts the bridge before the agent process, which reads its MCP configuration at launch. */
export async function projectTools(
	tools: NonNullable<Context["tools"]>,
	onCall: (invocation: PiToolInvocation) => Promise<CallToolResult>,
): Promise<ToolProjection> {
	const omittedTools = planToolProjection(tools);
	if (tools.length === 0) return { bridge: undefined, server: undefined, omittedTools };
	const bridge = new PiMcpBridge({ tools, onCall });
	try {
		return { bridge, server: await bridge.start(), omittedTools };
	} catch (error) {
		await bridge.close().catch(() => undefined);
		throw error;
	}
}
