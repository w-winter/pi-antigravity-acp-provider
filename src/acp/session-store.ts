import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { resolvePiAgentDir } from "../config.js";
import { AntigravityAcpError, errorMessage } from "./errors.js";
import type { NativeBoundary } from "./native-history.js";
import { withStoreLock } from "./store-lock.js";

/** Who may write a native generation. Only the same owner resumes a generation writably. */
export type HistoryOwner =
	| { kind: "pi-file"; piSessionId: string; sessionFile: string; cwd: string }
	| { kind: "pi-memory"; piSessionId: string; cwd: string }
	| { kind: "api"; sessionId: string; cwd: string };

/** One native Antigravity conversation this provider created or adopted. */
export interface GenerationRecord {
	nativeSessionId: string;
	/** Reserved before session/new assigns a native ID. Provider-created copies use their native ID directly. */
	homeId?: string;
	owner: HistoryOwner;
	/** Storage contract the generation was written under. */
	contractId: string;
	/** The generation and receipt its copied native prefix came from, if any. */
	source: { nativeSessionId: string; receiptCount: number } | null;
	acpModelId: string;
	lastActive: number;
}

/** Verified correspondence between a Pi history prefix and a native history boundary. */
/** Antigravity's own token count for the native history that holds the first `count` Pi messages. */
export interface ContextMeasurement {
	/** `usage_update.used` of the inference that produced message `count - 1`. */
	tokens: number;
	count: number;
}

export interface HistoryReceipt {
	/** Number of Pi conversation messages the native history holds. */
	count: number;
	/** `HistoryClaims.digest(count)` of that Pi history. */
	digest: string;
	/** Digest of the Pi instructions most recently sent into this native history, or null if none were. */
	instructions: string | null;
	boundary: NativeBoundary;
	/** Latest measurement of this native history, covering at most `count` messages; null before any inference reported one. */
	measured: ContextMeasurement | null;
	at: number;
}

interface CatalogFile {
	version: 2;
	generations: GenerationRecord[];
}

const CATALOG_VERSION = 2;

export function resolveProviderConfigRoot(): string {
	return path.join(resolvePiAgentDir(), "antigravity-acp-provider");
}

export function sameOwner(left: HistoryOwner, right: HistoryOwner): boolean {
	switch (left.kind) {
		case "pi-file":
			return right.kind === "pi-file" && right.sessionFile === left.sessionFile;
		case "pi-memory":
			return right.kind === "pi-memory" && right.piSessionId === left.piSessionId;
		case "api":
			return right.kind === "api" && right.sessionId === left.sessionId && right.cwd === left.cwd;
	}
}

/** Pi session ID an owner carries, if it is a Pi session. */
export function ownerPiSessionId(owner: HistoryOwner): string | undefined {
	return owner.kind === "api" ? undefined : owner.piSessionId;
}

/**
 * Catalogue of native generations (`native-sessions.json`) plus one
 * append-only receipt log per generation. The catalogue is rewritten under a
 * short cross-process lock; only a generation's writer-claim holder appends
 * its receipts.
 */
export class NativeSessionCatalog {
	readonly file: string;
	private readonly receiptsDirectory: string;

	constructor(root = resolveProviderConfigRoot()) {
		this.file = path.join(root, "native-sessions.json");
		this.receiptsDirectory = path.join(root, "native-history");
	}

	generations(): GenerationRecord[] {
		return this.read().generations;
	}

	publish(record: GenerationRecord): void {
		withStoreLock(this.file, () => {
			const catalog = this.read();
			const generations = catalog.generations.filter((candidate) => candidate.nativeSessionId !== record.nativeSessionId);
			generations.push(record);
			this.write({ version: CATALOG_VERSION, generations });
		});
	}

	touch(nativeSessionId: string, acpModelId: string): void {
		withStoreLock(this.file, () => {
			const catalog = this.read();
			const generations = catalog.generations.map((record) => record.nativeSessionId === nativeSessionId
				? { ...record, acpModelId, lastActive: Date.now() }
				: record);
			this.write({ version: CATALOG_VERSION, generations });
		});
	}

	remove(nativeSessionId: string): void {
		withStoreLock(this.file, () => {
			const catalog = this.read();
			this.write({ version: CATALOG_VERSION, generations: catalog.generations.filter((record) => record.nativeSessionId !== nativeSessionId) });
		});
	}

	/** Forgets every generation without deleting native conversations or receipts. */
	clear(): void {
		withStoreLock(this.file, () => this.write({ version: CATALOG_VERSION, generations: [] }));
	}

	appendReceipt(nativeSessionId: string, receipt: HistoryReceipt): void {
		fs.mkdirSync(this.receiptsDirectory, { recursive: true, mode: 0o700 });
		try {
			fs.appendFileSync(this.receiptFile(nativeSessionId), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
		} catch (error) {
			throw new AntigravityAcpError("history_io", `Could not record native history receipt: ${errorMessage(error)}`, { cause: error });
		}
	}

	receipts(nativeSessionId: string): HistoryReceipt[] {
		// A generation's receipt log starts with its first receipt, and receipts are never deleted.
		const file = this.receiptFile(nativeSessionId);
		if (!fs.existsSync(file)) return [];
		const text = readText(file, "Could not read native history receipts");
		const lines = text.split("\n");
		// A crash can leave one unterminated final line; every complete line must be valid.
		const complete = lines.slice(0, -1);
		return complete.map((line) => {
			const receipt = parseRecord(line, `Malformed native history receipt for ${nativeSessionId}`);
			if (!Value.Check(RECEIPT, receipt)) throw new AntigravityAcpError("history_io", `Malformed native history receipt for ${nativeSessionId}`);
			return receipt;
		});
	}

	private receiptFile(nativeSessionId: string): string {
		// The identity names a file, so it must be a plain identifier that cannot leave this directory.
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(nativeSessionId)) throw new AntigravityAcpError("history_io", "Invalid native session identity");
		return path.join(this.receiptsDirectory, `${nativeSessionId}.jsonl`);
	}

	private read(): CatalogFile {
		// The catalogue is created by its first write and only ever replaced, never deleted.
		if (!fs.existsSync(this.file)) return { version: CATALOG_VERSION, generations: [] };
		const text = readText(this.file, `Could not read ${this.file}`);
		const parsed = parseRecord(text, `Unrecognized native session catalogue at ${this.file}`);
		if (!Value.Check(CATALOG, parsed)) throw new AntigravityAcpError("history_io", `Unrecognized native session catalogue at ${this.file}`);
		return parsed;
	}

	private write(catalog: CatalogFile): void {
		fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
		const temporary = `${this.file}.${process.pid}.tmp`;
		fs.writeFileSync(temporary, `${JSON.stringify(catalog, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, this.file);
	}
}

const COUNT = Type.Integer({ minimum: 0 });
const OWNER = Type.Union([
	Type.Object({ kind: Type.Literal("pi-file"), piSessionId: Type.String(), sessionFile: Type.String(), cwd: Type.String() }),
	Type.Object({ kind: Type.Literal("pi-memory"), piSessionId: Type.String(), cwd: Type.String() }),
	Type.Object({ kind: Type.Literal("api"), sessionId: Type.String(), cwd: Type.String() }),
]);
const GENERATION = Type.Object({
	nativeSessionId: Type.String(),
	homeId: Type.Optional(Type.String({ pattern: "^[0-9a-f-]{36}$" })),
	owner: OWNER,
	contractId: Type.String(),
	source: Type.Union([Type.Object({ nativeSessionId: Type.String(), receiptCount: COUNT }), Type.Null()]),
	acpModelId: Type.String(),
	lastActive: Type.Number(),
});
const CATALOG = Type.Object({ version: Type.Literal(CATALOG_VERSION), generations: Type.Array(GENERATION) });
const RECEIPT = Type.Object({
	count: COUNT,
	digest: Type.String(),
	instructions: Type.Union([Type.String(), Type.Null()]),
	boundary: Type.Object({ steps: COUNT, generators: COUNT, executors: COUNT }),
	measured: Type.Union([Type.Object({ tokens: COUNT, count: COUNT }), Type.Null()]),
	at: Type.Number(),
});

function readText(file: string, message: string): string {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error) throw new AntigravityAcpError("history_io", `${message}: ${errorMessage(error)}`, { cause: error });
		throw error;
	}
}

/** Parses JSON for schema validation; text that is not JSON fails with `message`. */
function parseRecord(text: string, message: string): object | string | number | boolean | null {
	try {
		return JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) throw new AntigravityAcpError("history_io", `${message}: ${error.message}`, { cause: error });
		throw error;
	}
}
