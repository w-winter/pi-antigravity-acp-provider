import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "./errors.js";

export type HistoryEventLevel = "debug" | "info" | "warning" | "error";

export interface HistoryEventSummary {
	at: string;
	level: HistoryEventLevel;
	stage: string;
}

/** What doctor and status show about history operations in this process. */
export interface HistoryEventStatus {
	latest: HistoryEventSummary | null;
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
	private writeError: string | null = null;

	constructor(private readonly root: string) {}

	append(level: HistoryEventLevel, stage: string, fields: Record<string, string | number | boolean | null>): void {
		const event = { at: new Date().toISOString(), level, stage };
		this.latest = event;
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
		return { latest: this.latest, writeError: this.writeError };
	}
}
