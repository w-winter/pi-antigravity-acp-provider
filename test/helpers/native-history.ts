import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WriterClaim } from "../../src/acp/native-lease.js";
import type { MaterializeRequest, NativeBoundary, NativePromptStats, SourceInspection } from "../../src/acp/native-history.js";
import { NativeSessionCatalog, type GenerationRecord } from "../../src/acp/session-store.js";
import type { NativeHistoryBackend, RuntimeHistory, RuntimeIdentity } from "../../src/history-sync.js";

/**
 * In-memory stand-in for Antigravity's native conversation storage. It records
 * materialization requests instead of writing databases, so runtime tests can
 * assert which native prefix was copied and which Pi messages were imported.
 * It is not evidence about the real storage format.
 */
export class FakeNativeHistory implements NativeHistoryBackend {
	readonly materialized: MaterializeRequest[] = [];
	readonly discarded: string[] = [];
	private readonly boundaries = new Map<string, NativeBoundary>();
	/** Claimed native session IDs and the nonce of each claim. */
	readonly claims = new Map<string, string>();

	constructor(private readonly qualified = true) {}

	identity(): RuntimeIdentity {
		return this.qualified
			? { qualified: true, contractId: "test-contract" }
			: { qualified: false, contractId: "unqualified:test", reason: "test runtime is not qualified" };
	}

	counts(id: string): NativeBoundary {
		return this.boundaries.get(id) ?? { steps: 0, generators: 0, executors: 0 };
	}

	declaredTools(): ReadonlySet<string> | undefined {
		return undefined;
	}

	promptStats(): NativePromptStats {
		return { firstInput: null, firstCacheRead: null, nativeGenerations: 0, nativeCheckpoint: false, nativeTruncation: false };
	}

	/** Simulates records a runtime process appended, such as an interrupted turn's partial output. */
	write(id: string, steps = 1): void {
		const boundary = this.counts(id);
		this.boundaries.set(id, { ...boundary, steps: boundary.steps + steps });
	}

	needsUploadRelocation(): boolean {
		return false;
	}

	async inspectSource(id: string): Promise<SourceInspection> {
		const boundary = this.counts(id);
		return { boundary, copyLimit: boundary.steps };
	}

	async materialize(request: MaterializeRequest): Promise<void> {
		this.materialized.push(request);
		const prefix = request.prefix?.boundary ?? { steps: 0, generators: 0, executors: 0 };
		this.boundaries.set(request.destinationId, { ...prefix, steps: prefix.steps + request.records.length });
	}

	discard(id: string): void {
		this.discarded.push(id);
	}

	acquire(id: string): WriterClaim | undefined {
		if (this.claims.has(id)) return undefined;
		const claim = { nativeSessionId: id, nonce: randomUUID() };
		this.claims.set(id, claim.nonce);
		return claim;
	}

	release(claim: WriterClaim): void {
		if (this.claims.get(claim.nativeSessionId) === claim.nonce) this.claims.delete(claim.nativeSessionId);
	}
}

export interface TestHistory extends RuntimeHistory {
	native: FakeNativeHistory;
	root: string;
}

/** A temp catalogue plus a fake native store. Share one instance between runtimes to model a restart. */
export function testHistory(options: { qualified?: boolean } = {}): TestHistory {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-history-"));
	return { root, catalog: new NativeSessionCatalog(root), native: new FakeNativeHistory(options.qualified ?? true) };
}

/** Generations the runtime published for an unregistered provider caller's session ID. */
export function generationsFor(history: RuntimeHistory, sessionId: string): GenerationRecord[] {
	return history.catalog.generations().filter((record) => record.owner.kind === "api" && record.owner.sessionId === sessionId);
}
