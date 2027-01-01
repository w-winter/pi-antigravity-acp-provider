import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "./errors.js";
import type { GenerationModel, NativePromptStats } from "./native-history.js";

export type HistoryEventLevel = "debug" | "info" | "warning" | "error";

export interface HistoryEventSummary {
	at: string;
	level: HistoryEventLevel;
	stage: string;
}

export type RebuildReason = "no-matching-prefix" | "partial-prefix" | "related-session" | "copy-unavailable" |
	"tip-changed" | "writer-busy" | "upload-relocation" | "one-off";

export type WarmMiss = "connection-closed" | "permission-mode" | "native-tools" | "tools" |
	"unfinished-turn" | "message-count" | "history-edited" | "instructions" | "large-prompt";

export type PromptHistory = {
	history: "new" | "warm" | "resume" | "materialize";
	warmMiss: WarmMiss | null;
	reason: RebuildReason | null;
};

/** Latest generation's labels and counts across the entire ACP turn. */
export type PromptModelCheck = GenerationModel & {
	modelMismatches: number;
	unverifiedGenerations: number;
};

/** One ACP turn, including any parked tools and steering. Missing counts are not cache misses. */
export type PromptObservation = PromptHistory & NativePromptStats & PromptModelCheck & {
	nativeSessionId: string;
	piSessionId: string | null;
	model: string;
	persistent: boolean;
	source: string | null;
	copiedMessages: number;
	importedMessages: number;
	priorMessages: number;
	cliVersion: string;
	idleSeconds: number | null;
	usageUpdates: number;
	input: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
};

/** What doctor and status show about history operations in this process. */
export interface HistoryEventStatus {
	latest: HistoryEventSummary | null;
	latestPrompt: PromptObservation | null;
	/** Why the most recent write to the event log failed, or null after a successful write. */
	writeError: string | null;
}

/**
 * Metadata-only history operation log: `history-events.jsonl` in the provider
 * configuration directory, plus the latest event for status output. Callers
 * pass identities, counts and error codes; never prompts, tool content,
 * images or credentials.
 */
export class HistoryEventLog {
	private latest: HistoryEventSummary | null = null;
	private latestPrompt: PromptObservation | null = null;
	private writeError: string | null = null;

	constructor(private readonly root: string) {}

	prompt(observation: PromptObservation): void {
		this.latestPrompt = observation;
		this.write({ at: new Date().toISOString(), level: "info", stage: "prompt" }, observation);
	}

	append(level: HistoryEventLevel, stage: string, fields: Record<string, string | number | boolean | null>): void {
		const event = { at: new Date().toISOString(), level, stage };
		this.latest = event;
		this.write(event, fields);
	}

	private write(event: HistoryEventSummary, fields: Record<string, string | number | boolean | null>): void {
		try {
			fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
			fs.appendFileSync(path.join(this.root, "history-events.jsonl"), `${JSON.stringify({ ...event, ...fields })}\n`, { mode: 0o600 });
			this.writeError = null;
		} catch (error) {
			// Diagnostics never alter history; status reports the failed write instead.
			this.writeError = errorMessage(error);
		}
	}

	status(): HistoryEventStatus {
		return { latest: this.latest, latestPrompt: this.latestPrompt, writeError: this.writeError };
	}
}
