import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { AntigravityAcpError } from "./acp/errors.js";
import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "./acp/connection.js";
import { authenticateForCredential } from "./account.js";
import type { NativeToolsMode, PermissionMode } from "./config.js";
import { HistoryEventLog, type RebuildReason } from "./acp/history-events.js";
import { NativeWriterClaims, type WriterClaim } from "./acp/native-lease.js";
import {
	NativeHistoryStore,
	type MaterializeRequest,
	type NativeBoundary,
	type NativePromptStats,
	type SourceInspection,
} from "./acp/native-history.js";
import {
	NativeSessionCatalog,
	ownerPiSessionId,
	sameOwner,
	type GenerationRecord,
	type HistoryOwner,
	type HistoryReceipt,
} from "./acp/session-store.js";
import { activeNativeContract } from "./acp/setup.js";
import {
	EMPTY_HISTORY_DIGEST,
	extendDigest,
	HistoryClaims,
	importRecords,
	messageClaim,
	type ConversationMessage,
} from "./history.js";
import { PERMISSION_TOOL_NAME } from "./constants.js";

/** Native storage operations the runtime needs; tests substitute a double that writes no databases. */
/** Storage contract of the active runtime. Generations record it; only a qualified contract may copy or import history. */
export type RuntimeIdentity =
	| { qualified: true; contractId: string }
	| { qualified: false; contractId: string; reason: string };

export interface NativeHistoryBackend {
	identity(): RuntimeIdentity;
	counts(nativeSessionId: string): NativeBoundary;
	promptStats(id: string, from: NativeBoundary, previous?: NativePromptStats): NativePromptStats;
	declaredTools(nativeSessionId: string, firstGenerator: number): ReadonlySet<string> | undefined;
	needsUploadRelocation(nativeSessionId: string, privateHome: string): boolean;
	inspectSource(nativeSessionId: string): Promise<SourceInspection>;
	materialize(request: MaterializeRequest, policy: NativeSessionPolicy, signal?: AbortSignal): Promise<void>;
	discard(nativeSessionId: string): void;
	acquire(nativeSessionId: string): WriterClaim | undefined;
	release(claim: WriterClaim): void;
}

export interface NativeSessionPolicy {
	nativeTools: NativeToolsMode;
	permissionMode: PermissionMode;
	apiKey: string | undefined;
}

export function createNativeHistoryBackend(
	connectionFactory: (options: AntigravityConnectionOptions) => AntigravityAcpConnection = (options) => new AntigravityAcpConnection(options),
): NativeHistoryBackend {
	const store = new NativeHistoryStore();
	const claims = new NativeWriterClaims(store.directory);
	return {
		identity() {
			const contract = activeNativeContract();
			return contract.kind === "qualified"
				? { qualified: true, contractId: contract.runtime.contractId }
				: { qualified: false, contractId: `unqualified:${contract.reason}`, reason: contract.reason };
		},
		counts: (id) => store.counts(id),
		promptStats: (id, from, previous) => store.promptStats(id, from, previous),
		declaredTools: (id, firstGenerator) => store.declaredTools(id, firstGenerator),
		needsUploadRelocation: (id, home) => store.needsUploadRelocation(id, home),
		inspectSource: (id) => store.inspectSource(id),
		async materialize(request, policy, signal) {
			// agy persists an agent configuration only for the private agent; its standard agent needs none.
			if (policy.nativeTools !== "none") return store.materialize(request);
			const connection = connectionFactory({ cwd: request.cwd, nativeTools: policy.nativeTools, permissionMode: policy.permissionMode });
			let bootstrapId: string | undefined;
			let claim: WriterClaim | undefined;
			try {
				const initialized = await connection.initialize(signal);
				await authenticateForCredential(connection, initialized, policy.apiKey, signal);
				bootstrapId = (await connection.newSession(request.cwd, signal)).sessionId;
				claim = claims.acquire(bootstrapId);
				if (!claim) throw new AntigravityAcpError("history_conflict", "Cannot claim the agent-configuration bootstrap conversation");
				await connection.close();
				if (connection.process.alive) throw new AntigravityAcpError("history_conflict", "Agent-configuration writer did not stop");
				if (signal?.aborted) throw new AntigravityAcpError("aborted", "History preparation was cancelled");
				await store.materialize(request, store.agentConfiguration(bootstrapId));
			} finally {
				await connection.close();
				if (bootstrapId && !connection.process.alive) {
					store.discard(bootstrapId);
					if (claim) claims.release(claim);
				}
			}
		},
		discard: (id) => store.discard(id),
		acquire: (id) => claims.acquire(id),
		release: (claim) => claims.release(claim),
	};
}

export interface RuntimeHistory {
	catalog: NativeSessionCatalog;
	native: NativeHistoryBackend;
}

/** Pi lifecycle identity the extension registers for each session it hosts. */
export interface PiSessionRegistration {
	piSessionId: string;
	/** Persisted session file, or undefined for an in-memory session. */
	sessionFile: string | undefined;
	cwd: string;
	/** Persisted parent session file from the session header. */
	parentSessionFile: string | undefined;
	/** Pi session this in-memory session was forked from. */
	parentPiSessionId: string | undefined;
	/** Directories of workspace skills advertised by the Pi host, absent for programmatic sessions. */
	readonly workspaceSkillDirs?: readonly string[];
	/** Shows a provider diagnostic in the registered session's UI. */
	notify: ((message: string, level: "info" | "warning") => void) | undefined;
}

/** A native conversation bound to a runtime process. */
export interface GenerationState {
	record: GenerationRecord;
	claim: WriterClaim;
	/** Latest verified boundary; the native history holds exactly this Pi history unless `dirty`. */
	tip: HistoryReceipt;
	/** Native records may extend past `tip`, for example after a cancelled or failed prompt. */
	dirty: boolean;
	/** Ephemeral generations are never catalogued and are removed after their process exits. */
	persistent: boolean;
}

/** The Pi history an in-flight ACP prompt has received, used to admit its tool and permission callbacks. */
export interface TurnLedger {
	count: number;
	digest: string;
	/** Assistant slice delivered to Pi whose tool or permission results are pending. */
	slice: AssistantMessage | undefined;
	instructions: string;
}

export type RestorePlan =
	| { kind: "new"; homeId: string }
	| { kind: "resume"; record: GenerationRecord; tip: HistoryReceipt; claim: WriterClaim }
	| { kind: "materialize"; reason: RebuildReason; record: GenerationRecord; tip: HistoryReceipt; claim: WriterClaim; request: MaterializeRequest; diagnostic: string | undefined };

export function privateHomeFor(chat: GenerationRecord | Extract<RestorePlan, { kind: "new" }>): string {
	const id = "kind" in chat ? chat.homeId : chat.homeId ?? chat.nativeSessionId;
	return path.join(os.tmpdir(), "pi-antigravity-home-" + id);
}

export interface PlanInput {
	owner: HistoryOwner;
	persistent: boolean;
	prior: readonly ConversationMessage[];
	claims: HistoryClaims;
	instructions: string;
	acpModelId: string;
}

export type ContinuationVerdict =
	/** `steering` holds the user messages Pi queued after the results, in order. */
	| { kind: "deliver"; results: ToolResultMessage[]; steering: UserMessage[]; count: number; digest: string }
	| { kind: "reject"; reason: string };

interface Candidate {
	record: GenerationRecord;
	receipt: HistoryReceipt;
	owned: boolean;
}

export class HistorySync {
	private readonly registrations = new Map<string, PiSessionRegistration>();

	readonly events: HistoryEventLog;

	constructor(readonly history: RuntimeHistory) {
		this.events = new HistoryEventLog(path.dirname(history.catalog.file));
	}

	register(registration: PiSessionRegistration): void {
		this.registrations.set(registration.piSessionId, registration);
	}

	unregister(piSessionId: string): void {
		this.registrations.delete(piSessionId);
	}

	/** A registered Pi session owns its history; any other caller owns an API session rooted at `apiCwd`. */
	ownerFor(sessionId: string, apiCwd: string): HistoryOwner {
		const registration = this.registrations.get(sessionId);
		if (!registration) return { kind: "api", sessionId, cwd: apiCwd };
		return registration.sessionFile
			? { kind: "pi-file", piSessionId: sessionId, sessionFile: registration.sessionFile, cwd: registration.cwd }
			: { kind: "pi-memory", piSessionId: sessionId, cwd: registration.cwd };
	}

	registration(owner: HistoryOwner): PiSessionRegistration | undefined {
		const id = ownerPiSessionId(owner);
		return id ? this.registrations.get(id) : undefined;
	}

	/** Chooses how the native history will come to hold exactly `prior`. */
	async plan(input: PlanInput): Promise<RestorePlan> {
		const { owner, prior, claims } = input;
		if (prior.length === 0) return { kind: "new", homeId: randomUUID() };
		const identity = this.history.native.identity();
		const candidates = input.persistent ? this.candidates(owner, identity.contractId, input) : [];
		const exact = this.exactOwnedTip(candidates, prior.length);
		if (exact.kind === "resume") return exact;
		if (!identity.qualified) {
			throw new AntigravityAcpError("history_unsupported", `Antigravity cannot rebuild this selected history: ${identity.reason}`);
		}
		const contractId = identity.contractId;
		const chosen = await this.copyableSource(candidates);
		const copied = chosen?.receipt.count ?? 0;
		// Candidates are sorted longest first; a shorter copy means a matching conversation could not be copied.
		const matched = candidates[0]?.receipt.count ?? 0;
		const remainder = prior.slice(copied);
		const records = importRecords(remainder);
		const destinationId = randomUUID();
		const claim = this.history.native.acquire(destinationId);
		if (!claim) throw new AntigravityAcpError("history_conflict", "A fresh native conversation identity is already claimed");
		const boundary = chosen?.receipt.boundary ?? { steps: 0, generators: 0, executors: 0 };
		const tip: HistoryReceipt = {
			count: prior.length,
			digest: claims.digest(prior.length),
			instructions: chosen ? chosen.receipt.instructions : null,
			boundary: { ...boundary, steps: boundary.steps + records.length },
			// Imported records were never sent to a model; only the copied prefix is measured.
			measured: chosen ? chosen.receipt.measured : null,
			at: Date.now(),
		};
		return {
			kind: "materialize",
			reason: !input.persistent ? "one-off" : copied < matched ? "copy-unavailable" : exact.reason,
			record: {
				nativeSessionId: destinationId,
				owner,
				contractId,
				source: chosen ? { nativeSessionId: chosen.record.nativeSessionId, receiptCount: copied } : null,
				acpModelId: input.acpModelId,
				lastActive: Date.now(),
			},
			tip,
			claim,
			request: {
				destinationId,
				cwd: owner.cwd,
				prefix: chosen ? { sourceId: chosen.record.nativeSessionId, boundary } : undefined,
				records,
			},
			diagnostic: copied < matched
				? `Antigravity's records for the first ${matched} selected messages could not be copied, so ${remainder.length} messages were imported from Pi's history instead, without Antigravity's thoughts or built-in tool steps.`
				: undefined,
		};
	}

	/** Releases a plan that was never handed to a runtime process. */
	abandon(plan: RestorePlan): void {
		if (plan.kind === "new") return;
		if (plan.kind === "materialize") this.history.native.discard(plan.record.nativeSessionId);
		this.history.native.release(plan.claim);
	}

	recordMaterialized(state: GenerationState, diagnostic: string | undefined): void {
		if (!state.persistent) return;
		this.history.catalog.publish(state.record);
		this.history.catalog.appendReceipt(state.record.nativeSessionId, state.tip);
		this.events.append("info", "materialized", {
			nativeSessionId: state.record.nativeSessionId,
			source: state.record.source?.nativeSessionId ?? null,
			copiedMessages: state.record.source?.receiptCount ?? 0,
			importedMessages: state.tip.count - (state.record.source?.receiptCount ?? 0),
		});
		if (diagnostic) this.registration(state.record.owner)?.notify?.(diagnostic, "info");
	}

	recordNew(state: GenerationState): void {
		if (state.persistent) this.history.catalog.publish(state.record);
	}

	/** Records that the native history now holds `count` Pi messages ending with `reply`. */
	/** `contextTokens` is the reply's `usage_update.used`, or undefined when the turn reported none. */
	recordTurn(state: GenerationState, ledger: TurnLedger, reply: AssistantMessage, contextTokens: number | undefined): void {
		const count = ledger.count + 1;
		const receipt: HistoryReceipt = {
			count,
			digest: extendDigest(ledger.digest, reply),
			instructions: ledger.instructions,
			boundary: this.history.native.counts(state.record.nativeSessionId),
			measured: contextTokens === undefined ? state.tip.measured : { tokens: contextTokens, count },
			at: Date.now(),
		};
		state.tip = receipt;
		state.dirty = false;
		if (!state.persistent) return;
		this.history.catalog.appendReceipt(state.record.nativeSessionId, receipt);
		this.history.catalog.touch(state.record.nativeSessionId, state.record.acpModelId);
	}

	/** Receipts of related generations that match the selected history, longest first. */
	private candidates(owner: HistoryOwner, contractId: string, input: PlanInput): Candidate[] {
		const ancestors = this.ancestry(owner);
		const candidates: Candidate[] = [];
		for (const record of this.history.catalog.generations()) {
			if (record.contractId !== contractId || !related(record.owner, owner, ancestors)) continue;
			const owned = sameOwner(record.owner, owner);
			for (const receipt of this.history.catalog.receipts(record.nativeSessionId)) {
				if (matchesSelection(receipt, input)) candidates.push({ record, receipt, owned });
			}
		}
		return candidates.sort((left, right) => right.receipt.count - left.receipt.count || right.record.lastActive - left.record.lastActive);
	}

	/**
	 * An owned generation that currently holds exactly the selected history is resumed without copying.
	 * Its row counts must still equal the receipt's, so a later or interrupted turn forces a copy instead.
	 */
	private exactOwnedTip(candidates: readonly Candidate[], count: number):
		Extract<RestorePlan, { kind: "resume" }> | { kind: "rebuild"; reason: RebuildReason } {
		const best = candidates[0];
		let reason: RebuildReason = !best ? "no-matching-prefix" : best.receipt.count < count ? "partial-prefix" : "related-session";
		for (const candidate of candidates) {
			if (!candidate.owned || candidate.receipt.count !== count) continue;
			const id = candidate.record.nativeSessionId;
			try {
				if (!sameBoundary(this.history.native.counts(id), candidate.receipt.boundary)) {
					reason = "tip-changed";
					continue;
				}
				if (this.history.native.needsUploadRelocation(id, privateHomeFor(candidate.record))) {
					reason = "upload-relocation";
					continue;
				}
			} catch {
				reason = "copy-unavailable";
				continue;
			}
			const claim = this.history.native.acquire(id);
			if (claim) return { kind: "resume", record: candidate.record, tip: candidate.receipt, claim };
			reason = "writer-busy";
		}
		return { kind: "rebuild", reason };
	}

	private async copyableSource(candidates: readonly Candidate[]): Promise<Candidate | undefined> {
		const inspections = new Map<string, SourceInspection | undefined>();
		for (const candidate of candidates) {
			const id = candidate.record.nativeSessionId;
			if (!inspections.has(id)) {
				try {
					inspections.set(id, await this.history.native.inspectSource(id));
				} catch (error) {
					// A missing or unrecognized source is a normal planning outcome: another source or a full import follows.
					this.events.append("warning", "source-unavailable", {
						nativeSessionId: id,
						code: error instanceof AntigravityAcpError ? error.code : "unknown",
					});
					inspections.set(id, undefined);
				}
			}
			const inspection = inspections.get(id);
			const boundary = candidate.receipt.boundary;
			if (
				inspection &&
				boundary.steps <= inspection.copyLimit &&
				boundary.steps <= inspection.boundary.steps &&
				boundary.generators <= inspection.boundary.generators &&
				boundary.executors <= inspection.boundary.executors
			) {
				return candidate;
			}
		}
		return undefined;
	}

	/** Explicit Pi fork ancestry: persisted parent files (followed through their headers) and in-memory parents. */
	private ancestry(owner: HistoryOwner): Ancestry {
		const files = new Set<string>();
		const memory = new Set<string>();
		const id = ownerPiSessionId(owner);
		const registration = id ? this.registrations.get(id) : undefined;
		if (registration?.parentPiSessionId) memory.add(registration.parentPiSessionId);
		let parent = registration?.parentSessionFile;
		while (parent && !files.has(parent)) {
			files.add(parent);
			parent = readParentSessionFile(parent);
		}
		return { files, memory };
	}
}

/**
 * Admits a tool or permission callback only for the exact history the parked
 * prompt received: the same prefix, the assistant slice it delivered, the pending
 * results, and then only the user messages Pi queued while the tools ran. Those
 * steering messages require a parked Pi tool call, not just a permission decision.
 */
export function validateContinuation(
	ledger: TurnLedger | undefined,
	messages: readonly ConversationMessage[],
	/** Pending call ID to the tool name its result must carry. */
	pending: ReadonlyMap<string, string>,
): ContinuationVerdict {
	if (!ledger?.slice) return { kind: "reject", reason: "no delivered tool slice is awaiting results" };
	if (messages.length < ledger.count + 2) return { kind: "reject", reason: "the request does not extend the delivered slice" };
	const claims = new HistoryClaims(messages);
	if (claims.digest(ledger.count) !== ledger.digest) return { kind: "reject", reason: "the selected history before the tool call changed" };
	const slice = messages[ledger.count]!;
	if (slice.role !== "assistant" || messageClaim(slice) !== messageClaim(ledger.slice)) {
		return { kind: "reject", reason: "the assistant slice that issued the call changed" };
	}
	const following = messages.slice(ledger.count + 1);
	const firstSteering = following.findIndex((message) => message.role !== "toolResult");
	const results = following.slice(0, firstSteering === -1 ? following.length : firstSteering)
		.filter((message): message is ToolResultMessage => message.role === "toolResult");
	const steering = following.slice(results.length);
	if (!steering.every((message): message is UserMessage => message.role === "user")) {
		return { kind: "reject", reason: "new input arrived between the tool results" };
	}
	const ids = results.map((result) => result.toolCallId);
	if (
		new Set(ids).size !== ids.length || ids.length !== pending.size ||
		results.some((result) => pending.get(result.toolCallId) !== result.toolName)
	) {
		return { kind: "reject", reason: "the tool results do not match the pending calls" };
	}
	if (steering.length > 0 && results.every((result) => result.toolName === PERMISSION_TOOL_NAME)) {
		return { kind: "reject", reason: "steering arrived during a permission decision with no Pi tool call" };
	}
	return { kind: "deliver", results, steering, count: messages.length, digest: claims.digest(messages.length) };
}

/** Whether `messages` ends with tool results, and any steering after them, that the running prompt already received for exactly this history. */
export function alreadyDelivered(ledger: TurnLedger | undefined, messages: readonly ConversationMessage[]): boolean {
	const lastInput = messages.filter((message) => message.role !== "user").at(-1);
	return ledger !== undefined && messages.length === ledger.count && lastInput?.role === "toolResult" &&
		new HistoryClaims(messages).digest(ledger.count) === ledger.digest;
}

export function freshTip(): HistoryReceipt {
	return { count: 0, digest: EMPTY_HISTORY_DIGEST, instructions: null, boundary: { steps: 0, generators: 0, executors: 0 }, measured: null, at: Date.now() };
}

function sameBoundary(left: NativeBoundary, right: NativeBoundary): boolean {
	return left.steps === right.steps && left.generators === right.generators && left.executors === right.executors;
}

function readParentSessionFile(file: string): string | undefined {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(file, "r");
		const buffer = Buffer.alloc(64 * 1024);
		const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
		const header: unknown = JSON.parse(buffer.subarray(0, length).toString("utf8").split("\n", 1)[0]!);
		return Value.Check(FORKED_SESSION_HEADER, header) ? path.resolve(header.parentSession) : undefined;
	} catch {
		// A missing or unreadable ancestor ends the explicit ancestry chain.
		return undefined;
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
}

/** Pi session files and in-memory Pi sessions this owner was forked from. */
interface Ancestry {
	files: Set<string>;
	memory: Set<string>;
}

/** The first line of a Pi session file that records its fork parent. */
const FORKED_SESSION_HEADER = Type.Object({ type: Type.Literal("session"), parentSession: Type.String() });

/** Generations whose history the owner may copy: its own, its Pi session's, or its Pi ancestors'. */
function related(recordOwner: HistoryOwner, owner: HistoryOwner, ancestors: Ancestry): boolean {
	if (sameOwner(recordOwner, owner)) return true;
	const piSessionId = ownerPiSessionId(owner);
	if (piSessionId !== undefined && ownerPiSessionId(recordOwner) === piSessionId) return true;
	switch (recordOwner.kind) {
		case "pi-file":
			return ancestors.files.has(recordOwner.sessionFile);
		case "pi-memory":
			return ancestors.memory.has(recordOwner.piSessionId);
		case "api":
			return false;
	}
}

function matchesSelection(receipt: HistoryReceipt, input: PlanInput): boolean {
	return receipt.count > 0 && receipt.count <= input.prior.length && receipt.instructions === input.instructions &&
		input.claims.digest(receipt.count) === receipt.digest;
}
