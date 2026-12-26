import type { InitializeResponse, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
	collapseSystemMessages,
	getCurrentSystemPrompt,
	getCurrentTools,
	normalizeContext,
	type AssistantMessage,
	type Context,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "./acp/connection.js";
import { abortError, AntigravityAcpError } from "./acp/errors.js";
import type { HistoryEventStatus, PromptHistory } from "./acp/history-events.js";
import type { WriterClaim } from "./acp/native-lease.js";
import { readCliUsage } from "./acp/usage-quota.js";
import { NativeSessionCatalog, ownerPiSessionId, type HistoryOwner } from "./acp/session-store.js";
import { sessionModels, sessionModes, type AcpNewSessionResponse, type SessionState } from "./acp/session-state.js";
import { DEFAULT_BINDING_IDLE_MS, DEFAULT_MAX_BINDINGS } from "./constants.js";
export { MANAGED_AUTH_MARKER, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "./constants.js";
import { mapSessionUpdate } from "./acp/events.js";
import { antigravitySessionOptions } from "./acp/native-tools.js";
import { ensureAntigravityAcpReady } from "./acp/setup.js";
import { piToolFingerprint, type PiMcpBridge, type ToolOmission } from "./mcp/bridge.js";
import { loadConfig, type NativeToolsMode, type PermissionMode, type ToolActivityMode } from "./config.js";
import {
	conversationMessages,
	HistoryClaims,
	instructionsDigest,
	partitionRequest,
	type ConversationMessage,
	type RequestInput,
} from "./history.js";
import { resolveAcpModelId } from "./models.js";
import { adaptPromptToCapabilities, buildContinuePrompt, buildLivePrompt, currentSystemInstructions, needsPromptImport } from "./stream/context.js";
import { assertContextFits } from "./stream/context-budget.js";
import { PiEventWriter } from "./stream/pi-events.js";
import { contextUsage, promptInputCounts, usageFromPrompt } from "./stream/usage.js";
import { RuntimeMetrics } from "./status.js";
import {
	abortTurn,
	awaitContinuation,
	identityRejected,
	cancelPermission,
	cancelPiTools,
	checkToolDeclarations,
	deliverContinuation,
	isConnectionDead,
	pendingCalls,
	permissionView,
	projectTools,
	requestPermission,
	requestPiTool,
	restoreSession,
	warmMiss,
	type Binding,
	type PermissionView,
	type ToolProjection,
} from "./turn.js";
export type { PermissionToolResult, PermissionView } from "./turn.js";
import { AntigravityAccount, authenticateForCredential, checkAccountNotice } from "./account.js";
export type { ManualGoogleLoginInteraction } from "./account.js";
import {
	alreadyDelivered,
	createNativeHistoryBackend,
	freshTip,
	HistorySync,
	validateContinuation,
	type ContinuationVerdict,
	type GenerationState,
	type PiSessionRegistration,
	type RestorePlan,
	type RuntimeHistory,
	type TurnLedger,
} from "./history-sync.js";


type AntigravityModel = Model<"antigravity-acp">;

export interface AntigravityRuntimeOptions {
	maxBindings?: number;
	idleMs?: number;
	toolActivityMode?: ToolActivityMode;
	/** External CLI usage command; tests provide deterministic output without account access. */
	readUsage?: () => Promise<string>;
}

export interface RuntimeSnapshot {
	bindings: number;
	permissionMode: PermissionMode;
	toolActivityMode: ToolActivityMode;
	metrics: ReturnType<RuntimeMetrics["snapshot"]>;
	historyEvents: HistoryEventStatus;
	processes: Array<{
		key: string;
		pid?: number;
		generation: number;
		sessionId: string;
		modelId: string;
		confirmedPermissionMode: PermissionMode;
		omittedTools: ToolOmission[];
		alive: boolean;
		waitingForPermission: boolean;
		waitingForTools: number;
		agentVersion: string | undefined;
		mcpHttp: boolean;
		restored: boolean;
		ignoredStdoutNoiseLines: number;
		stderrTail?: string;
	}>;
}

export type AntigravityConnectionFactory = (options: AntigravityConnectionOptions) => AntigravityAcpConnection;

/** Everything needed to open a binding for one planned native conversation. */
interface BindingRequest {
	key: string;
	acpModelId: string;
	nativeTools: NativeToolsMode;
	apiKey: string | undefined;
	writer: PiEventWriter;
	tools: NonNullable<Context["tools"]>;
	owner: HistoryOwner;
	persistent: boolean;
	plan: RestorePlan;
	signal: AbortSignal | undefined;
}

interface OpenedGeneration {
	session: AcpNewSessionResponse;
	generation: GenerationState;
}

/** A conversation whose process, tools, mode and model are confirmed. */
interface ReadyBinding {
	connection: AntigravityAcpConnection;
	initialize: InitializeResponse;
	opened: OpenedGeneration;
	projection: ToolProjection;
	mode: PermissionMode;
}

export class AntigravityRuntime {
	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly resolvedBindings = new Set<Binding>();
	private readonly bindingPromises = new WeakMap<Binding, Promise<Binding>>();
	private disposed = false;
	private closePromise: Promise<void> | undefined;
	private bindingEpoch = 0;
	private readonly sessionEpochs = new Map<string, number>();
	private readonly busyKeys = new Map<string, number>();
	private readonly activeConnections = new Set<AntigravityAcpConnection>();
	private readonly queues = new Map<string, Promise<void>>();
	private modeChanges = Promise.resolve();
	private evictionQueue: Promise<void> = Promise.resolve();
	private idleCleanupTimer: ReturnType<typeof setInterval> | undefined;
	private usageSeq = 0;

	private readonly connectionFactory: AntigravityConnectionFactory;
	private readonly ensureAgent: boolean;
	private readonly sync: HistorySync;
	private readonly maxBindings: number;
	private readonly idleMs: number;
	private readonly metrics = new RuntimeMetrics();
	private permissionMode: PermissionMode;
	private toolActivityMode: ToolActivityMode;
	/** Model discovery, quota, login and credential checks; each runs in its own short-lived process. */
	readonly account: AntigravityAccount;

	constructor(
		connectionFactory?: AntigravityConnectionFactory,
		permissionMode: PermissionMode = "yolo",
		history?: RuntimeHistory,
		options?: AntigravityRuntimeOptions,
	) {
		this.connectionFactory = connectionFactory ?? ((connectionOptions) => new AntigravityAcpConnection(connectionOptions));
		this.ensureAgent = connectionFactory === undefined;
		this.permissionMode = permissionMode;
		this.toolActivityMode = options?.toolActivityMode ?? "compact";
		this.account = new AntigravityAccount({
			ensureAgent: this.ensureAgent,
			epoch: () => this.bindingEpoch,
			assertActive: () => this.assertActive(),
			assertEpoch: (epoch) => this.assertEpoch(epoch),
			createConnection: (connectionOptions) => this.createConnection(connectionOptions),
			readUsage: options?.readUsage ?? readCliUsage,
		});
		this.sync = new HistorySync(history ?? { catalog: new NativeSessionCatalog(), native: createNativeHistoryBackend((connectionOptions) => this.createConnection(connectionOptions)) });
		this.maxBindings = positiveInt(options?.maxBindings ?? process.env.PI_ANTIGRAVITY_MAX_BINDINGS, DEFAULT_MAX_BINDINGS, 1);
		this.idleMs = positiveInt(options?.idleMs ?? process.env.PI_ANTIGRAVITY_BINDING_IDLE_MS, DEFAULT_BINDING_IDLE_MS, 1);
	}

	stream(model: AntigravityModel, context: Context, options: SimpleStreamOptions = {}): PiEventWriter {
		const writer = new PiEventWriter(model);
		// ACP has no mid-conversation system-message API. Replay Pi's prompt/tool
		// deltas into a checkpoint; its fingerprint invalidates stale warm sessions.
		try {
			const transcript = collapseSystemMessages(normalizeContext(context));
			const resolvedContext: Context = {
				messages: transcript.messages,
				systemPrompt: getCurrentSystemPrompt(transcript.messages),
				tools: getCurrentTools(transcript.messages),
			};
			currentSystemInstructions(resolvedContext);
			void this.runQueued(model, resolvedContext, options, writer)
				.then(() => {
					if (!writer.finished) {
						writer.fail(
							new AntigravityAcpError("protocol", "Antigravity ACP stream ended without completing the response"),
							options.signal?.aborted === true,
						);
					}
				})
				.catch((error: unknown) => {
					writer.fail(error, options.signal?.aborted === true || isAbort(error));
				});
		} catch (error) {
			writer.fail(error, options.signal?.aborted === true || isAbort(error));
		}
		return writer;
	}

	async logout(): Promise<void> {
		await this.closeBindings();
		await this.account.logout();
		this.account.clearQuota();
		// Forget generation ownership; native conversations and receipts stay on disk.
		this.sync.history.catalog.clear();
	}

	setPermissionMode(mode: PermissionMode): Promise<void> {
		const change = this.modeChanges.then(async () => {
			this.assertActive();
			this.permissionMode = mode;
			await Promise.all([...this.resolvedBindings].map(async (binding) => {
				if (binding.mode === mode && this.confirmedMode(binding) === mode) return;
				// Never change policy under an executing turn or leave an unsupported session alive.
				if (!binding.turnCompletion && supportsMode(binding.connection.getSessionState(binding.session.sessionId), mode)) {
					try {
						await binding.connection.setMode(binding.session.sessionId, mode);
						if (this.confirmedMode(binding) === mode) { binding.mode = mode; return; }
					} catch { /* Close below; the next turn must negotiate again. */ }
				}
				await this.invalidateBinding(binding);
			}));
		});
		this.modeChanges = change.catch(() => undefined);
		return change;
	}

	getPermissionMode(): PermissionMode {
		return this.permissionMode;
	}

	setToolActivityMode(mode: ToolActivityMode): void {
		this.toolActivityMode = mode;
	}

	getPermission(requestId: string): PermissionView | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.permission?.id === requestId) return permissionView(binding.permission);
		}
		return undefined;
	}

	async snapshot(includeStderr = false): Promise<RuntimeSnapshot> {
		const entries = [...this.bindings.entries()];
		const processes = await Promise.all(
			entries.map(async ([key, pending]) => {
				const binding = await pending;
				const pid = binding.connection.process.pid;
				return {
					key,
					...(pid === undefined ? {} : { pid }),
					generation: binding.connection.process.generation,
					sessionId: binding.session.sessionId,
					modelId: binding.modelId,
					confirmedPermissionMode: binding.mode,
					omittedTools: binding.omittedTools,
					alive: binding.connection.process.alive,
					waitingForPermission: binding.permission !== undefined,
					waitingForTools: binding.pendingTools.size,
					agentVersion: binding.initialize.agentInfo?.version,
					mcpHttp: binding.initialize.agentCapabilities?.mcpCapabilities?.http === true,
					restored: binding.restored,
					ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
					...(includeStderr ? { stderrTail: binding.connection.process.stderrTail } : {}),
				};
			}),
		);
		return {
			bindings: processes.length,
			permissionMode: this.permissionMode,
			toolActivityMode: this.toolActivityMode,
			metrics: this.metrics.snapshot(),
			historyEvents: this.sync.events.status(),
			processes,
		};
	}

	close(): Promise<void> {
		this.disposed = true;
		return this.closePromise ??= this.closeBindings();
	}

	/** Records the Pi file, cwd and fork ancestry of a hosted session; later requests with its ID use them. */
	registerPiSession(registration: PiSessionRegistration): void {
		this.sync.register(registration);
	}

	/** A new Pi selection retires any prompt still parked on the previous one. */
	retirePiSelection(piSessionId: string): void {
		const binding = this.resolvedBinding(`sid:${piSessionId}`);
		if (binding?.turnCompletion && (binding.permission || binding.pendingTools.size > 0)) this.retireTurn(binding);
	}

	async closePiSession(piSessionId: string): Promise<void> {
		this.sync.unregister(piSessionId);
		await this.closeSession(piSessionId);
	}

	/** Closes one Pi session's process; its native generations remain resumable. */
	async closeSession(piSessionId: string): Promise<void> {
		const key = `sid:${piSessionId}`;
		this.bumpSessionEpoch(key);
		this.queues.delete(key);
		const binding = await this.bindings.get(key)?.catch(() => undefined);
		if (!binding) return;
		const completion = binding.turnCompletion;
		if (completion) {
			abortTurn(binding);
			void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([completion, new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 1_500);
				timer.unref?.();
			})]);
			clearTimeout(timer);
		}
		await this.dropBinding(key, binding);
	}

	private async closeBindings(): Promise<void> {
		this.bindingEpoch += 1;
		const pending = [...this.bindings.values()];
		this.bindings.clear();
		for (const binding of this.resolvedBindings) {
			cancelPermission(binding);
			cancelPiTools(binding, "Provider shut down before Pi returned the tool result");
		}
		this.resolvedBindings.clear();
		this.syncIdleCleanupTimer(true);
		// Includes authentication/discovery and sessions still initializing, not just warm bindings.
		await Promise.allSettled([...this.activeConnections].map((connection) => connection.close()));
		await Promise.allSettled(
			pending.map(async (binding) => {
				const value = await binding;
				await Promise.allSettled([
					value.connection.close(),
					value.bridge?.close() ?? Promise.resolve(),
				]);
			}),
		);
	}

	private async runQueued(
		model: AntigravityModel,
		context: Context,
		options: SimpleStreamOptions,
		writer: PiEventWriter,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		const conversation = conversationMessages(context);
		// One-off requests (e.g. compaction summaries) never keep, save or reuse a session.
		const persistent = Boolean(options.sessionId) && options.cacheRetention !== "none" && options.disableContinuation !== true;
		const key = persistent
			? `sid:${options.sessionId}`
			: (this.findContinuationKey(conversation) ?? `ephemeral:${crypto.randomUUID()}`);
		const sessionEpoch = this.sessionEpoch(key);
		this.retainBusyKey(key);
		try {
			if (this.ensureAgent) await ensureAntigravityAcpReady();
			await this.modeChanges;
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			const tools = context.tools ?? [];
			const acpModelId = resolveAcpModelId(model, options.reasoning);
			// Read per request, so an edit to config.json applies to the next prompt.
			const nativeTools = loadConfig().nativeTools;

			// Permission and Pi tool results resume the still-running ACP prompt rather than
			// starting a second Antigravity turn, but only for the exact history that prompt received.
			if (await this.continueParkedTurn(key, context, conversation, tools, nativeTools, writer, options.signal, model.contextWindow)) return;

			const previous = this.queues.get(key) ?? Promise.resolve();
			let release!: () => void;
			const queue = new Promise<void>((resolve) => { release = resolve; });
			this.queues.set(key, queue);
			await previous;

			let completeTurn: (() => void) | undefined;
			let onTurnAbort: (() => void) | undefined;
			let binding: Binding | undefined;
			try {
				await this.modeChanges;
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				const claims = new HistoryClaims(conversation);
				const instructions = instructionsDigest(context, nativeTools);
				const selected = await this.bindingFor(key, persistent, acpModelId, nativeTools, options, writer, context, conversation, claims, instructions);
				const { input } = selected;
				binding = selected.binding;
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				binding.writer = writer;
				if (binding.modelId !== acpModelId) {
					try {
						await binding.connection.setModel(binding.session.sessionId, acpModelId, options.signal);
						binding.modelId = acpModelId;
						binding.generation.record = { ...binding.generation.record, acpModelId };
					} catch (error) {
						// A split selection can change the base before effort fails. Neither
						// the warm process nor its native session is trustworthy after failure.
						await this.invalidateBinding(binding);
						throw error;
					}
				}

				const sendInstructions = binding.generation.tip.instructions === instructions
					? undefined
					: currentSystemInstructions(context) || undefined;
				assertContextFits(model.contextWindow, binding.generation.tip.measured, conversation, sendInstructions, binding);
				const prompt = adaptPromptToCapabilities(
					input.kind === "prompt" ? buildLivePrompt(input.live, sendInstructions) : buildContinuePrompt(sendInstructions),
					binding.initialize,
				);
				await this.modeChanges;
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== this.permissionMode) {
					await this.invalidateBinding(binding);
					throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
				}
				if (isConnectionDead(binding.connection)) {
					await this.dropBinding(key, binding);
					throw new AntigravityAcpError("process_exit", "Antigravity ACP connection closed before prompting");
				}
				binding.turn = { count: conversation.length, digest: claims.digest(conversation.length), slice: undefined, instructions };
				// Until a receipt verifies the reply, the native history may hold more than its tip.
				binding.generation.dirty = true;
				binding.contextUsed = undefined;
				binding.inferences = 0;
				binding.turnCompletion = new Promise<void>((resolve) => {
					completeTurn = resolve;
				});
				this.touchBinding(binding);
				if (options.signal) {
					const promptBinding = binding;
					onTurnAbort = () => abortTurn(promptBinding);
					options.signal.addEventListener("abort", onTurnAbort, { once: true });
					if (options.signal.aborted) onTurnAbort();
				}
				const response = await binding.connection.prompt(
					{ sessionId: binding.session.sessionId, prompt },
					options.signal,
				);
				if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
				const activeWriter = binding.writer ?? writer;
				if (binding.abortRequested) throw abortError();
				const usage = usageFromPrompt(response, model);
				this.metrics.record(response, usage);
				if (usage.totalTokens === 0 || response.stopReason === "refusal") {
					checkAccountNotice(binding.modelId, activeWriter.message);
				}
				const { record } = binding.generation;
				const rebuilt = selected.route.history === "materialize";
				const source = rebuilt ? record.source : null;
				const copiedMessages = source?.receiptCount ?? 0;
				this.sync.events.prompt({
					...selected.route, persistent, model: binding.modelId, nativeSessionId: record.nativeSessionId,
					piSessionId: ownerPiSessionId(record.owner) ?? null, priorMessages: input.prior.length,
					source: source?.nativeSessionId ?? null, copiedMessages,
					importedMessages: rebuilt ? input.prior.length - copiedMessages : 0,
					inferences: binding.inferences, ...promptInputCounts(response, usage),
				});
				activeWriter.message.usage = contextUsage(usage, binding.contextUsed, binding.inferences);
				activeWriter.message.rawStopReason = response.stopReason;
				// A reply whose tool calls or permission never reached a continuation left native history diverged from Pi's.
				const settled = binding.turn.slice === undefined && binding.pendingTools.size === 0 && binding.permission === undefined;
				switch (response.stopReason) {
					case "cancelled":
						throw abortError();
					case "max_tokens":
					case "max_turn_requests":
						activeWriter.done("length");
						break;
					default:
						activeWriter.done("stop");
				}
				if (settled) this.recordTurn(binding, binding.turn, activeWriter.message);
			} catch (error) {
				if (binding) {
					if (isAbort(error) || binding.abortRequested) abortTurn(binding);
					// Evict closing connections before failing the stream can wake a retry.
					if (isConnectionDead(binding.connection)) await this.dropBinding(key, binding);
					binding.writer?.fail(error, isAbort(error));
				}
				throw identityRejected(binding) && !isAbort(error)
					? new AntigravityAcpError("history_unsupported", "Antigravity rejected the rebuilt conversation identity before inference", { cause: error })
					: error;
			} finally {
				if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
				if (binding) {
					// ACP can time out before Pi's tool finishes; a late result reconstructs history, never revives this prompt.
					cancelPermission(binding);
					cancelPiTools(binding, "Antigravity prompt ended before Pi returned the tool result");
					completeTurn?.();
					binding.turnCompletion = undefined;
					binding.turn = undefined;
					binding.abortRequested = false;
					binding.writer = undefined;
					this.touchBinding(binding);
				}
				release();
				if (this.queues.get(key) === queue) this.queues.delete(key);
				if (binding && !persistent) await this.dropBinding(key, binding);
				else if (this.bindings.size > this.maxBindings) void this.evictForCapacity();
			}
		} finally {
			this.releaseBusyKey(key);
		}
	}

	/** Delivers results to the exact parked turn they answer; retires the turn when they cannot be delivered. */
	private async continueParkedTurn(
		key: string,
		context: Context,
		conversation: ConversationMessage[],
		tools: NonNullable<Context["tools"]>,
		nativeTools: NativeToolsMode,
		writer: PiEventWriter,
		signal: AbortSignal | undefined,
		contextWindow: number,
	): Promise<boolean> {
		const binding = this.resolvedBinding(key);
		if (!binding) return false;
		if (binding.turnCompletion && alreadyDelivered(binding.turn, conversation)) {
			this.sync.events.append("warning", "duplicate-callback", { nativeSessionId: binding.session.sessionId });
			throw new AntigravityAcpError("history_conflict", "These tool results were already delivered to the running Antigravity prompt");
		}
		if (!binding.permission && binding.pendingTools.size === 0) return false;
		if (!binding.turnCompletion) {
			cancelPermission(binding);
			cancelPiTools(binding, "Antigravity turn ended before Pi returned the tool result");
			return false;
		}
		const verdict: ContinuationVerdict =
			binding.mode !== this.permissionMode || this.confirmedMode(binding) !== this.permissionMode ||
			binding.nativeTools !== nativeTools || binding.toolFingerprint !== piToolFingerprint(tools) || isConnectionDead(binding.connection)
				? { kind: "reject", reason: "the session configuration changed" }
				: validateContinuation(binding.turn, conversation, pendingCalls(binding));
		if (verdict.kind === "reject") {
			this.sync.events.append("warning", "continuation-retired", { nativeSessionId: binding.session.sessionId, reason: verdict.reason });
			this.retireTurn(binding);
			return false;
		}
		// agy reports an inference's usage before it calls the tools that inference requested, so it covers the history through the parked slice.
		const measured = binding.contextUsed === undefined
			? binding.generation.tip.measured
			: { tokens: binding.contextUsed, count: binding.turn!.count + 1 };
		const permission = binding.permission;
		try {
			if (needsPromptImport(verdict.steering)) {
				this.retireTurn(binding);
				return false;
			}
			assertContextFits(contextWindow, measured, conversation, undefined, binding);
			binding.writer = writer;
			binding.turn = { ...binding.turn!, count: verdict.count, digest: verdict.digest, slice: undefined };
			this.touchBinding(binding);
			deliverContinuation(binding, verdict, context);
		} catch (error) {
			this.retireTurn(binding);
			throw error;
		}
		await awaitContinuation(binding, signal);
		if (!writer.finished) {
			writer.fail(
				new AntigravityAcpError("protocol", permission
					? "Antigravity ACP permission continuation ended without completing the response"
					: "Antigravity ACP tool continuation ended without completing the response"),
				signal?.aborted === true,
			);
		}
		return true;
	}

	/** A warm binding is reused only when its native history holds exactly the selected prior history. */
	private async bindingFor(
		key: string,
		persistent: boolean,
		acpModelId: string,
		nativeTools: NativeToolsMode,
		options: SimpleStreamOptions,
		writer: PiEventWriter,
		context: Context,
		conversation: ConversationMessage[],
		claims: HistoryClaims,
		instructions: string,
	): Promise<{ binding: Binding; input: RequestInput; route: PromptHistory }> {
		const tools = context.tools ?? [];
		let input = partitionRequest(conversation);
		const existing = this.resolvedBinding(key);
		let miss = existing ? warmMiss(existing, this.permissionMode, nativeTools, tools, input.prior.length, claims, instructions) : null;
		const promptInstructions = existing && !miss ? undefined : context.systemPrompt;
		if (input.kind === "prompt" && needsPromptImport(input.live, promptInstructions)) {
			input = { kind: "continue", prior: conversation };
			if (existing) miss ??= "large-prompt";
		}
		if (existing) {
			if (!miss) {
				this.touchBinding(existing);
				return { binding: existing, input, route: { history: "warm", reason: null, warmMiss: null } };
			}
			await this.dropBinding(key, existing);
		}
		const cwd = process.cwd();
		const owner: HistoryOwner = persistent ? this.sync.ownerFor(options.sessionId!, cwd) : { kind: "api", sessionId: key, cwd };
		const plan = await this.sync.plan({ owner, persistent, prior: input.prior, claims, instructions, acpModelId });
		const binding = await this.createBinding({ key, acpModelId, nativeTools, apiKey: options.apiKey, writer, tools, owner, persistent, plan, signal: options.signal });
		return { binding, input, route: { history: plan.kind, reason: plan.kind === "materialize" ? plan.reason : null, warmMiss: miss } };
	}

	/** Cancels a parked prompt whose callbacks can no longer be delivered; its native records are never reused as-is. */
	private retireTurn(binding: Binding): void {
		abortTurn(binding);
		void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
	}

	private recordTurn(binding: Binding, ledger: TurnLedger, reply: AssistantMessage): void {
		checkToolDeclarations(binding, this.sync);
		try {
			// With a usage update, the reply's total is that inference's context size.
			this.sync.recordTurn(binding.generation, ledger, reply, binding.contextUsed === undefined ? undefined : reply.usage.totalTokens);
		} catch (error) {
			// The reply already reached Pi. Without a receipt the next turn rebuilds this history.
			binding.generation.dirty = true;
			this.sync.events.append("error", "receipt", {
				nativeSessionId: binding.session.sessionId,
				code: error instanceof AntigravityAcpError ? error.code : "unknown",
			});
		}
	}

	/** Finds the one-off parked turn a one-off callback answers; persistent sessions are never joined this way. */
	private findContinuationKey(conversation: ConversationMessage[]): string | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.generation.persistent || !binding.turnCompletion || (!binding.permission && binding.pendingTools.size === 0)) continue;
			if (validateContinuation(binding.turn, conversation, pendingCalls(binding)).kind === "deliver") return binding.key;
		}
		return undefined;
	}

	private resolvedBinding(key: string): Binding | undefined {
		for (const binding of this.resolvedBindings) if (binding.key === key) return binding;
		return undefined;
	}

	private async createBinding(request: BindingRequest): Promise<Binding> {
		let created!: Promise<Binding>;
		created = this.openBinding(request, () => created)
			.catch((error) => {
				if (this.bindings.get(request.key) === created) this.bindings.delete(request.key);
				throw error;
			});
		this.bindings.set(request.key, created);
		return created;
	}

	private async openBinding(request: BindingRequest, entryPromise: () => Promise<Binding>): Promise<Binding> {
		const { key, owner, plan, signal } = request;
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		let connection: AntigravityAcpConnection | undefined;
		let opened: OpenedGeneration | undefined;
		const epoch = this.bindingEpoch;
		const sessionEpoch = this.sessionEpoch(key);
		const assertCurrent = () => this.assertSessionEpoch(key, epoch, sessionEpoch);
		try {
			await this.evictForCapacity();
			assertCurrent();
			if (plan.kind === "materialize") await this.sync.history.native.materialize(plan.request, { nativeTools: request.nativeTools, permissionMode: this.permissionMode, apiKey: request.apiKey }, signal);
			assertCurrent();
			const projection = await projectTools(request.tools, (invocation) => requestPiTool(binding, invocation));
			bridge = projection.bridge;
			connection = this.createConnection({
				cwd: owner.cwd,
				nativeTools: request.nativeTools,
				workspaceSkillDirs: this.sync.registration(owner)?.workspaceSkillDirs,
				mcpServer: projection.server,
				handlers: {
					onUpdate: (notification) => this.consumeUpdate(binding, notification),
					onPermission: (permission) => requestPermission(binding, permission),
				},
			});
			const initialize = await connection.initialize();
			assertCurrent();
			await authenticateForCredential(connection, initialize, request.apiKey, signal);
			assertCurrent();
			opened = await this.openGeneration(request, connection, initialize, projection.bridge?.piToolNames ?? []);
			assertCurrent();
			const mode = await this.confirmSessionPolicy(connection, opened.session, request.acpModelId, plan.kind !== "new", signal);
			assertCurrent();
			if (mode !== this.permissionMode) throw new AntigravityAcpError("protocol", "Permission mode changed during session setup; retry the turn");
			binding = this.adoptBinding(request, { connection, initialize, opened, projection, mode }, entryPromise);
			return binding;
		} catch (error) {
			await Promise.allSettled([connection?.close() ?? Promise.resolve(), bridge?.close() ?? Promise.resolve()]);
			this.abandonOpening(plan, connection, opened);
			throw error;
		}
	}

	/** Creates the planned conversation, or restores it; a new conversation is claimed before anything writes to it. */
	private async openGeneration(
		request: BindingRequest,
		connection: AntigravityAcpConnection,
		initialize: InitializeResponse,
		declaredPiTools: readonly string[],
	): Promise<OpenedGeneration> {
		const { plan, owner, persistent, signal } = request;
		const options = antigravitySessionOptions(request.nativeTools, declaredPiTools);
		if (plan.kind !== "new") {
			const restored = await restoreSession(connection, initialize, plan.record.nativeSessionId, owner.cwd, options, signal);
			return {
				session: { sessionId: plan.record.nativeSessionId, ...restored },
				generation: { record: plan.record, claim: plan.claim, tip: plan.tip, dirty: false, persistent },
			};
		}
		const native = this.sync.history.native;
		const session = await connection.newSession(owner.cwd, signal, [], options);
		const claim = native.acquire(session.sessionId);
		if (!claim) throw new AntigravityAcpError("history_conflict", "Antigravity returned a conversation another writer has claimed");
		const record = {
			nativeSessionId: session.sessionId, owner, contractId: native.identity().contractId, source: null,
			acpModelId: request.acpModelId, lastActive: Date.now(),
		};
		return { session, generation: { record, claim, tip: freshTip(), dirty: false, persistent } };
	}

	/** Applies the requested permission mode and model; returns the confirmed mode. */
	private async confirmSessionPolicy(
		connection: AntigravityAcpConnection,
		session: AcpNewSessionResponse,
		acpModelId: string,
		restored: boolean,
		signal: AbortSignal | undefined,
	): Promise<PermissionMode> {
		const mode = this.permissionMode;
		if (!supportsMode(session, mode)) {
			throw new AntigravityAcpError("protocol", `Antigravity ${restored ? "restored" : "new"} session did not advertise permission mode '${mode}'; refusing to prompt`);
		}
		if (sessionModes(session)?.currentModeId !== mode) await connection.setMode(session.sessionId, mode, signal);
		if (sessionModes(connection.getSessionState(session.sessionId))?.currentModeId !== mode) {
			throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested permission mode");
		}
		if (sessionModels(session)?.currentModelId !== acpModelId) await connection.setModel(session.sessionId, acpModelId, signal);
		return mode;
	}

	/** Publishes a ready binding and releases its writer claim once its process exits. */
	private adoptBinding(request: BindingRequest, ready: ReadyBinding, entryPromise: () => Promise<Binding>): Binding {
		const { key, acpModelId, persistent, plan } = request;
		const { connection, opened: { session, generation }, projection: { bridge } } = ready;
		const native = this.sync.history.native;
		const binding: Binding = {
			key,
			connection,
			initialize: ready.initialize,
			session,
			mode: ready.mode,
			nativeTools: request.nativeTools,
			modelId: acpModelId,
			generation: { ...generation, record: { ...generation.record, acpModelId } },
			turn: undefined,
			writer: request.writer,
			permission: undefined,
			pendingTools: new Map(),
			contextUsed: undefined,
			inferences: 0,
			toolBatchTimer: undefined,
			bridge,
			toolFingerprint: piToolFingerprint(request.tools),
			omittedTools: ready.projection.omittedTools,
			turnCompletion: undefined,
			abortRequested: false,
			restored: plan.kind !== "new",
			lastUsedAt: Date.now(),
			lastUsedSeq: ++this.usageSeq,
		};
		if (plan.kind === "materialize") this.sync.recordMaterialized(binding.generation, plan.diagnostic);
		else if (plan.kind === "new") this.sync.recordNew(binding.generation);
		this.bindingPromises.set(binding, entryPromise());
		this.resolvedBindings.add(binding);
		this.syncIdleCleanupTimer();
		void connection.process.exited.then(() => {
			cancelPermission(binding);
			cancelPiTools(binding, "Antigravity process exited before Pi returned the tool result");
			this.resolvedBindings.delete(binding);
			this.syncIdleCleanupTimer();
			void bridge?.close().catch(() => undefined);
			if (this.bindings.get(key) === this.bindingPromises.get(binding)) this.bindings.delete(key);
			// The writer has stopped: release ownership, and remove one-off conversations nobody will resume.
			native.release(binding.generation.claim);
			if (!persistent) native.discard(session.sessionId);
		}).catch(() => undefined);
		return binding;
	}

	/** Releases what a failed open claimed, unless its process may still be writing. */
	private abandonOpening(plan: RestorePlan, connection: AntigravityAcpConnection | undefined, opened: OpenedGeneration | undefined): void {
		if (plan.kind === "new") {
			if (opened) this.sync.history.native.release(opened.generation.claim);
		} else if (!connection || !connection.process.alive) {
			this.sync.abandon(plan);
		} else {
			// A process that ignored termination may still write; keep its claim so nothing resumes it writably.
			this.sync.events.append("warning", "restore-writer-alive", { nativeSessionId: plan.record.nativeSessionId });
		}
	}

	private consumeUpdate(binding: Binding | undefined, notification: SessionNotification): void {
		if (!binding || notification.sessionId !== binding.session.sessionId) return;
		if ((notification.update.sessionUpdate === "config_option_update" || notification.update.sessionUpdate === "current_mode_update") &&
			this.confirmedMode(binding) !== this.permissionMode) {
			binding.writer?.fail(new AntigravityAcpError("protocol", "Antigravity changed the permission mode unexpectedly; session closed"), false);
			void this.invalidateBinding(binding).catch(() => undefined);
			return;
		}
		if (!binding.writer) return;
		for (const activity of mapSessionUpdate(notification)) {
			if (activity.type === "text") binding.writer.text(activity.delta);
			else if (activity.type === "thought") binding.writer.thinking(activity.delta);
			else if (activity.type === "plan") binding.writer.thinking(activity.text);
			else if (activity.type === "tool") {
				if (this.toolActivityMode === "full") {
					binding.writer.thinking(activity.text);
				} else if (this.toolActivityMode === "compact" && activity.compactText !== null) {
					binding.writer.thinking(activity.compactText);
				}
			} else if (activity.type === "usage") {
				binding.contextUsed = activity.used;
				binding.inferences += 1;
				if (!binding.writer.finished) binding.writer.message.usage.totalTokens = activity.used;
			}
		}
	}

	private async dropBinding(key: string, binding: Binding): Promise<void> {
		this.resolvedBindings.delete(binding);
		this.syncIdleCleanupTimer();
		const entryPromise = this.bindingPromises.get(binding);
		const current = this.bindings.get(key);
		if (current && (entryPromise ? entryPromise === current : (await current.catch(() => undefined)) === binding && this.bindings.get(key) === current)) {
			this.bindings.delete(key);
		}
		cancelPermission(binding);
		cancelPiTools(binding, "Antigravity session closed before Pi returned the tool result");
		await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve()]);
	}

	private touchBinding(binding: Binding): void {
		binding.lastUsedAt = Date.now();
		binding.lastUsedSeq = ++this.usageSeq;
	}

	private isBindingIdle(binding: Binding): boolean {
		return (
			binding.turnCompletion === undefined &&
			binding.permission === undefined &&
			binding.pendingTools.size === 0 &&
			!this.queues.has(binding.key) &&
			(this.busyKeys.get(binding.key) ?? 0) === 0
		);
	}

	private syncIdleCleanupTimer(forceStop = false): void {
		if (forceStop || this.disposed || this.resolvedBindings.size === 0) {
			if (this.idleCleanupTimer) {
				clearInterval(this.idleCleanupTimer);
				this.idleCleanupTimer = undefined;
			}
			return;
		}
		if (this.idleCleanupTimer) return;
		const intervalMs = Math.max(10, Math.min(Math.floor(this.idleMs / 2), 30_000));
		this.idleCleanupTimer = setInterval(() => {
			void this.evictExpiredBindings();
		}, intervalMs);
		this.idleCleanupTimer.unref();
	}

	private runEviction(task: () => Promise<void>): Promise<void> {
		const next = this.evictionQueue.then(task, task);
		this.evictionQueue = next.catch(() => undefined);
		return next;
	}

	private evictExpiredBindings(): Promise<void> {
		return this.runEviction(async () => {
			if (this.disposed) return;
			const now = Date.now();
			const expired = [...this.resolvedBindings].filter(
				(binding) => this.isBindingIdle(binding) && now - binding.lastUsedAt >= this.idleMs,
			);
			await Promise.all(expired.map((binding) => this.dropBinding(binding.key, binding)));
		});
	}

	private evictForCapacity(): Promise<void> {
		return this.runEviction(async () => {
			if (this.disposed || this.bindings.size <= this.maxBindings) return;
			const excess = this.bindings.size - this.maxBindings;
			const candidates = [...this.resolvedBindings]
				.filter((binding) => this.isBindingIdle(binding))
				.sort((left, right) => left.lastUsedAt - right.lastUsedAt || left.lastUsedSeq - right.lastUsedSeq)
				.slice(0, excess);
			await Promise.all(candidates.map((binding) => this.dropBinding(binding.key, binding)));
		});
	}

	private confirmedMode(binding: Binding): string | undefined {
		return sessionModes(binding.connection.getSessionState(binding.session.sessionId))?.currentModeId;
	}

	private async invalidateBinding(binding: Binding): Promise<void> {
		if (binding.turnCompletion) abortTurn(binding);
		await this.dropBinding(binding.key, binding);
	}

	private createConnection(options: AntigravityConnectionOptions): AntigravityAcpConnection {
		this.assertActive();
		const connection = this.connectionFactory({ ...options, permissionMode: this.permissionMode });
		this.activeConnections.add(connection);
		void connection.process.exited.then(() => this.activeConnections.delete(connection)).catch(() => undefined);
		return connection;
	}

	private sessionEpoch(key: string): number {
		return this.sessionEpochs.get(key) ?? 0;
	}

	private bumpSessionEpoch(key: string): void {
		this.sessionEpochs.set(key, this.sessionEpoch(key) + 1);
	}

	private retainBusyKey(key: string): void {
		this.busyKeys.set(key, (this.busyKeys.get(key) ?? 0) + 1);
	}

	private releaseBusyKey(key: string): void {
		const count = this.busyKeys.get(key) ?? 0;
		if (count <= 1) this.busyKeys.delete(key);
		else this.busyKeys.set(key, count - 1);
	}

	private assertSessionEpoch(key: string, epoch: number, sessionEpoch: number): void {
		this.assertEpoch(epoch);
		if (this.sessionEpoch(key) !== sessionEpoch) {
			throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
		}
	}

	private assertEpoch(epoch: number): void {
		this.assertActive();
		if (epoch !== this.bindingEpoch) throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
	}

	private assertActive(): void {
		if (this.disposed) throw new AntigravityAcpError("process_exit", "Antigravity ACP runtime is closed");
	}
}

function positiveInt(value: number | string | undefined, fallback: number, minimum = 1): number {
	if (value === undefined || value === "") return fallback;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}

function supportsMode(session: SessionState, mode: PermissionMode): boolean {
	return sessionModes(session)?.availableModes.some((candidate) => candidate.id === mode) === true;
}

function isAbort(error: unknown): boolean {
	return error instanceof AntigravityAcpError
		? error.code === "aborted"
		: error instanceof DOMException && error.name === "AbortError";
}
