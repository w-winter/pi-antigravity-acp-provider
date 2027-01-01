import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { PI_MCP_SERVER_NAME } from "../mcp/bridge.js";
import { effortFromName, validModelId, type ModelEffort } from "../models.js";
import { removeConversation, resolveAntigravityAcpDirectory } from "./antigravity.js";
import { AntigravityAcpError, errorMessage } from "./errors.js";
import {
	FIELD,
	NATIVE_SCHEMA,
	needsResultAttachment,
	ROOT_TRAJECTORY_TYPE,
	STEP_SOURCE,
	STEP_STATUS,
	STEP_TYPE,
	TRUNCATION_MAX_TOKEN_LIMIT,
} from "./native-contract.js";
import { collectFields, ProtoWriter, rewriteFields, varintField, type FieldTree } from "./native-wire.js";

/** Row counts of the three indexed native tables at a verified history boundary. */
export interface NativeBoundary {
	steps: number;
	generators: number;
	executors: number;
}

export type NativePromptStats = {
	firstInput: number | null;
	firstCacheRead: number | null;
	nativeGenerations: number;
	nativeCheckpoint: boolean;
	nativeTruncation: boolean;
};

export type GenerationModel = {
	responseModel: string | null;
	recordedEffort: ModelEffort | null;
};

export interface ImportMedia {
	mimeType: string;
	/** Base64 media bytes, as Pi stores them. */
	data: string;
}

export interface ImportCall {
	id: string;
	/** Bridge tool name; the model saw `mcp_<server>_<mcpName>`. */
	mcpName: string;
	argumentsJson: string;
}

/**
 * One native record synthesized from selected Pi history. The encoder writes
 * text before media in user and result records, and text before calls in an
 * assistant record, which is how Antigravity itself replays those records.
 */
export type ImportRecord =
	| { kind: "user"; texts: readonly string[]; media: readonly ImportMedia[] }
	| { kind: "assistant"; text: string; calls: readonly ImportCall[]; failed: boolean }
	| { kind: "result"; call: ImportCall; text: string; images: readonly ImportMedia[]; failed: boolean }
	/** Inert, attributed history with no callable structure, such as a result whose call is not selected. */
	| { kind: "note"; text: string; images: readonly ImportMedia[] };

export interface SourceInspection {
	boundary: NativeBoundary;
	/** Steps before this index can be relocated into an independent copy. */
	copyLimit: number;
}

/** The selected CLI agent as persisted by an empty, owned bootstrap conversation. */
export interface NativeAgentConfiguration {
	agentScript: Uint8Array;
	staticConfig: Uint8Array;
}

export interface MaterializeRequest {
	destinationId: string;
	cwd: string;
	/** Verified native prefix to copy, or undefined to build the destination from records alone. */
	prefix: { sourceId: string; boundary: NativeBoundary } | undefined;
	records: readonly ImportRecord[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const UPLOAD_PATHS: FieldTree = { [FIELD.media.uploadPath]: true, [FIELD.media.alternateUploadPath]: true };
const USER_UPLOADS: FieldTree = { [FIELD.step.userInput]: { [FIELD.userInput.media]: UPLOAD_PATHS } };
const GENERATOR_UPLOADS: FieldTree = {
	[FIELD.generatorMetadata.chatModel]: { [FIELD.chatModelMetadata.messages]: { [FIELD.chatMessage.media]: UPLOAD_PATHS } },
};
/** Identity fields a copy rewrites, and file references into the source's artifact directory it relocates. */
const STEP_IDENTITY: FieldTree = {
	...USER_UPLOADS,
	[FIELD.step.metadata]: { [FIELD.stepMetadata.sourceTrajectoryStepInfo]: { [FIELD.sourceTrajectoryStepInfo.trajectoryId]: true, [FIELD.sourceTrajectoryStepInfo.cascadeId]: true } },
	[FIELD.step.mcpTool]: { [FIELD.mcpTool.resultUri]: true },
	[FIELD.step.viewFile]: { [FIELD.viewFile.absolutePathUri]: true },
	[FIELD.step.systemMessage]: { [FIELD.systemMessage.agentMessage]: { [FIELD.agentMessage.recipient]: true } },
	[FIELD.step.generic]: { [FIELD.generic.result]: { [FIELD.genericResult.fullOutputUri]: true } },
};
const METADATA_IDENTITY: FieldTree = {
	[FIELD.stepMetadata.sourceTrajectoryStepInfo]: { [FIELD.sourceTrajectoryStepInfo.trajectoryId]: true, [FIELD.sourceTrajectoryStepInfo.cascadeId]: true },
};
/**
 * Historical content a copy keeps byte for byte. The source ID may appear here as text the user
 * or model wrote, or in the arguments of a call the model made; it is not a reference to resolve.
 */
const ARGUMENTS: FieldTree = { [FIELD.chatToolCall.argumentsJson]: true };
const METADATA_CONTENT: FieldTree = { [FIELD.stepMetadata.toolCall]: ARGUMENTS };
const STEP_CONTENT: FieldTree = {
	[FIELD.step.metadata]: METADATA_CONTENT,
	[FIELD.step.userInput]: {
		[FIELD.userInput.query]: true, [FIELD.userInput.userResponse]: true, [FIELD.userInput.items]: { [FIELD.textOrScopeItem.text]: true },
	},
	[FIELD.step.plannerResponse]: {
		[FIELD.plannerResponse.response]: true, [FIELD.plannerResponse.modifiedResponse]: true, [FIELD.plannerResponse.thinking]: true,
		[FIELD.plannerResponse.rawThinking]: true, [FIELD.plannerResponse.toolCalls]: ARGUMENTS,
	},
	[FIELD.step.mcpTool]: { [FIELD.mcpTool.toolCall]: ARGUMENTS, [FIELD.mcpTool.resultString]: true },
	[FIELD.step.viewFile]: { [FIELD.viewFile.content]: true, [FIELD.viewFile.rawContent]: true },
	[FIELD.step.generic]: {
		[FIELD.generic.args]: { [FIELD.genericArgs.value]: true },
		[FIELD.generic.result]: { [FIELD.genericResult.result]: true, [FIELD.genericResult.resultStruct]: true, [FIELD.genericResult.resultValue]: true, [FIELD.genericResult.media]: true },
	},
};
const TRAJECTORY_IDENTITY: FieldTree = { [FIELD.trajectoryMetadata.rootConversationId]: true };
const OTHER_STEP_BLOBS = ["error_details", "permissions", "task_details", "render_info"] as const;
const EMPTY = new Uint8Array(0);
/** The part of `conversations/subagents/<root>/<child>.json` that places a subagent spawn in its root conversation. */
const SUBAGENT_SIDECAR = Type.Object({ spawnStepIndex: Type.Integer({ minimum: 0 }) });

/**
 * Reads and writes Antigravity's private conversation databases under the
 * qualified storage contract. Never opens a source for writing and never
 * replaces an existing destination.
 */
export class NativeHistoryStore {
	constructor(readonly directory = resolveAntigravityAcpDirectory()) {}

	get conversations(): string {
		return path.join(this.directory, "conversations");
	}

	private get brain(): string {
		return path.join(this.directory, "brain");
	}

	exists(id: string): boolean {
		return fs.existsSync(this.databasePath(id));
	}

	/** A native checkpoint invalidates the correspondence between these counts and Pi's history. */
	counts(id: string): NativeBoundary {
		const db = this.openSource(id);
		try {
			if (hasCheckpoint(db, 0)) throw new AntigravityAcpError("history_unavailable", "Antigravity compacted this conversation.");
			return readBoundary(db);
		} finally {
			db.close();
		}
	}

	/** Report each new generation in index order, retaining the first request's cache split across handoffs. */
	promptStats(
		id: string, from: NativeBoundary, previous: NativePromptStats | undefined,
		report: (index: number, model: GenerationModel) => void,
	): NativePromptStats {
		const db = this.openSource(id);
		try {
			const stats = previous ? { ...previous } : {
				firstInput: null, firstCacheRead: null, nativeGenerations: 0, nativeCheckpoint: false, nativeTruncation: false,
			};
			const rows = db.prepare("SELECT data FROM gen_metadata WHERE idx >= ? ORDER BY idx");
			for (const row of rows.iterate(from.generators + stats.nativeGenerations)) {
				report(from.generators + stats.nativeGenerations, readGeneration(blob(row.data), stats));
				stats.nativeGenerations++;
			}
			stats.nativeCheckpoint = hasCheckpoint(db, from.steps);
			return stats;
		} finally { db.close(); }
	}

	/** Names from the last model request since this turn began. A copied prefix is not evidence for this turn. */
	declaredTools(id: string, firstGenerator: number): ReadonlySet<string> | undefined {
		const db = this.openSource(id);
		try {
			const row = db.prepare("SELECT data FROM gen_metadata WHERE idx >= ? ORDER BY idx DESC LIMIT 1").get(firstGenerator);
			if (!row) return undefined;
			const names = collectFields(blob(row.data), {
				[FIELD.generatorMetadata.chatModel]: { [FIELD.chatModelMetadata.tools]: { [FIELD.toolDefinition.name]: true } },
			});
			return new Set(names.map(({ value }) => Buffer.from(value).toString("utf8")));
		} finally { db.close(); }
	}

	/** Uploads must resolve through the next supervisor's home or the permanent conversation store. */
	needsUploadRelocation(id: string, privateHome: string): boolean {
		const db = this.openSource(id);
		try {
			const rows = db.prepare("SELECT step_payload FROM steps WHERE step_type = ? AND instr(step_payload, '.user_uploaded') > 0");
			const source = path.join(this.brain, id);
			const alias = path.join(privateHome, path.basename(this.directory), "brain", id, ".user_uploaded");
			for (const row of rows.iterate(STEP_TYPE.userInput)) {
				for (const { value } of collectFields(blob(row.step_payload), USER_UPLOADS)) {
					const file = Buffer.from(value).toString();
					if (path.dirname(file) !== alias && path.dirname(file) !== path.join(source, ".user_uploaded")) return true;
					if (!brainRelative(file, source, true)) return true;
				}
			}
			return false;
		} finally { db.close(); }
	}

	/** Consistent read-only inspection; native processes may still be writing the source. */
	async inspectSource(id: string): Promise<SourceInspection> {
		const snapshot = path.join(this.conversations, `.${id}.${randomUUID()}.inspect.db`);
		const db = this.openSource(id);
		try {
			await backup(db, snapshot);
		} finally {
			db.close();
		}
		const copy = new DatabaseSync(snapshot, { readOnly: true });
		try {
			const boundary = readBoundary(copy);
			return { boundary, copyLimit: Math.min(copyLimit(copy, sourceIdentity(copy, id), this.brain), this.subagentLimit(id)) };
		} finally {
			copy.close();
			fs.rmSync(snapshot, { force: true });
		}
	}

	/** Reads agent configuration after its bootstrap writer has stopped. */
	agentConfiguration(id: string): NativeAgentConfiguration {
		const db = this.openSource(id);
		try {
			const data = blob(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get()?.data);
			const read = (field: number): Uint8Array => {
				const values = collectFields(data, { [field]: true });
				if (values.length !== 1 || values[0]!.value.length === 0) throw new AntigravityAcpError("history_unsupported", "The CLI did not persist its selected agent configuration");
				return values[0]!.value;
			};
			return { agentScript: read(FIELD.trajectoryMetadata.agentScript), staticConfig: read(FIELD.trajectoryMetadata.staticConfig) };
		} finally { db.close(); }
	}

	async materialize(request: MaterializeRequest, configuration: NativeAgentConfiguration | null = null): Promise<void> {
		const { destinationId: id } = request;
		if (!UUID.test(id)) throw new AntigravityAcpError("history_conflict", "Native destination identity is not a UUID");
		if (["", "-wal", "-shm"].some((suffix) => fs.existsSync(this.databasePath(id) + suffix)) ||
			fs.existsSync(path.join(this.conversations, `${id}.meta`)) || fs.existsSync(path.join(this.brain, id))) {
			throw new AntigravityAcpError("history_conflict", "Native destination already exists");
		}
		fs.mkdirSync(this.conversations, { recursive: true, mode: 0o700 });
		const staging = path.join(this.conversations, `.${id}.${randomUUID()}.staging.db`);
		let published = false;
		try {
			let next = 0;
			if (request.prefix) {
				const source = this.openSource(request.prefix.sourceId);
				try {
					await backup(source, staging);
				} finally {
					source.close();
				}
				next = this.relocatePrefix(staging, request.prefix.sourceId, id, request.prefix.boundary);
			} else {
				createEmpty(staging, id, request.cwd);
			}
			appendRecords(staging, id, next, request.records);
			if (configuration) writeAgentConfiguration(staging, configuration);
			fs.linkSync(staging, this.databasePath(id));
			published = true;
		} catch (error) {
			if (!published) fs.rmSync(path.join(this.brain, id), { recursive: true, force: true });
			throw error instanceof AntigravityAcpError
				? error
				: new AntigravityAcpError("history_io", `Native history materialization failed: ${errorMessage(error)}`, { cause: error });
		} finally {
			fs.rmSync(staging, { force: true });
		}
	}

	/** Removes a destination this provider created and never handed to a runtime process. */
	discard(id: string): void {
		removeConversation(id, this.directory);
		if (UUID.test(id)) fs.rmSync(path.join(this.brain, id), { recursive: true, force: true });
	}

	private relocatePrefix(file: string, sourceId: string, id: string, boundary: NativeBoundary): number {
		const db = new DatabaseSync(file);
		try {
			db.exec("PRAGMA journal_mode=DELETE");
			db.exec("BEGIN");
			db.prepare("DELETE FROM steps WHERE idx >= ?").run(boundary.steps);
			db.prepare("DELETE FROM gen_metadata WHERE idx >= ?").run(boundary.generators);
			db.prepare("DELETE FROM executor_metadata WHERE idx >= ?").run(boundary.executors);
			const remaining = readBoundary(db);
			if (remaining.steps !== boundary.steps || remaining.generators !== boundary.generators || remaining.executors !== boundary.executors) {
				throw new AntigravityAcpError("history_unavailable", "Native source no longer contains the verified history boundary");
			}
			const identity = sourceIdentity(db, sourceId);
			if (!identity) throw new AntigravityAcpError("history_unsupported", "Native source has an unexpected trajectory identity");
			if (copyLimit(db, identity, this.brain) < boundary.steps) {
				throw new AntigravityAcpError("history_unavailable", "Native source prefix contains records that cannot be relocated");
			}
			const meta = db.prepare("UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ? WHERE trajectory_id = ? AND cascade_id = ?")
				.run(id, id, identity.trajectoryId, identity.cascadeId);
			if (meta.changes !== 1) throw new AntigravityAcpError("history_unsupported", "Native source has an unexpected trajectory identity");
			const uploads = new Map<string, Buffer>();
			const relocate = this.identityRewrite(identity, id, uploads);
			const update = db.prepare("UPDATE steps SET metadata = ?, step_payload = ? WHERE idx = ?");
			for (const row of db.prepare("SELECT idx, metadata, step_payload FROM steps ORDER BY idx").all()) {
				const metadata = row.metadata instanceof Uint8Array ? rewriteFields(row.metadata, METADATA_IDENTITY, relocate) : row.metadata;
				const payload = rewriteFields(blob(row.step_payload), STEP_IDENTITY, relocate);
				update.run(metadata ?? null, payload, Number(row.idx));
			}
			if (uploads.size) {
				const updateGenerator = db.prepare("UPDATE gen_metadata SET data = ? WHERE idx = ?");
				for (const row of db.prepare("SELECT idx, data FROM gen_metadata WHERE instr(data, '.user_uploaded') > 0").all()) {
					const data = blob(row.data);
					const rewritten = rewriteFields(data, GENERATOR_UPLOADS, (_, value) => uploads.get(Buffer.from(value).toString()));
					if (rewritten !== data) updateGenerator.run(rewritten, Number(row.idx));
				}
			}
			for (const row of db.prepare("SELECT id, data FROM trajectory_metadata_blob").all()) {
				db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?")
					.run(rewriteFields(blob(row.data), TRAJECTORY_IDENTITY, relocate), String(row.id));
			}
			if (residualStep(db, identity) !== undefined || residualTrajectory(db, identity)) {
				throw new AntigravityAcpError("history_unsupported", "Native prefix retains its source identity after relocation");
			}
			db.exec("COMMIT");
			return boundary.steps;
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		} finally {
			db.close();
		}
	}

	/** Rewrites typed identity fields and copies referenced artifact files into the destination's own directory. */
	private identityRewrite(identity: SourceIdentity, id: string, uploads: Map<string, Buffer>) {
		const sourceBytes = [Buffer.from(identity.trajectoryId), Buffer.from(identity.cascadeId)];
		const sourceBrain = path.join(this.brain, identity.cascadeId);
		// The destination directory is new, so a file already present was copied for an earlier step.
		const copied = new Set<string>();
		return (fieldPath: readonly number[], value: Uint8Array): Uint8Array | undefined => {
			const upload = fieldPath[0] === FIELD.step.userInput;
			if (upload || isFileReference(fieldPath)) {
				const reference = Buffer.from(value).toString("utf8");
				const relative = brainRelative(reference, sourceBrain, upload);
				if (relative === undefined) return undefined;
				const target = path.join(this.brain, id, relative);
				if (!copied.has(relative)) {
					fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
					fs.copyFileSync(path.join(sourceBrain, relative), target, fs.constants.COPYFILE_EXCL);
					copied.add(relative);
				}
				if (!upload) return Buffer.from(pathToFileURL(target).href);
				const relocated = Buffer.from(target);
				uploads.set(reference, relocated);
				return relocated;
			}
			return sourceBytes.some((bytes) => Buffer.from(value).equals(bytes)) ? Buffer.from(id) : undefined;
		};
	}

	/** Subagent conversations are separate databases shared by the source; copies stop before the first spawn. */
	private subagentLimit(id: string): number {
		const directory = path.join(this.conversations, "subagents", id);
		if (!fs.existsSync(directory)) return Number.POSITIVE_INFINITY;
		let limit = Number.POSITIVE_INFINITY;
		for (const name of fs.readdirSync(directory)) {
			if (!name.endsWith(".json")) continue;
			const sidecar: unknown = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
			// An unreadable spawn index leaves no step known to precede the subagent.
			limit = Math.min(limit, Value.Check(SUBAGENT_SIDECAR, sidecar) ? sidecar.spawnStepIndex : 0);
		}
		return limit;
	}

	private databasePath(id: string): string {
		if (!UUID.test(id)) throw new AntigravityAcpError("history_unavailable", "Native conversation identity is not a UUID");
		return path.join(this.conversations, `${id}.db`);
	}

	private openSource(id: string): DatabaseSync {
		const file = this.databasePath(id);
		if (!fs.existsSync(file)) throw new AntigravityAcpError("history_unavailable", `Native conversation ${id} is unavailable`);
		return new DatabaseSync(file, { readOnly: true });
	}
}

function hasCheckpoint(db: DatabaseSync, firstStep: number): boolean {
	return db.prepare("SELECT 1 FROM steps WHERE idx >= ? AND step_type = ? LIMIT 1").get(firstStep, STEP_TYPE.checkpoint) !== undefined;
}

// agy 1.6.4 records Neon's tier in ModelUsageStats.model, even though response_model omits it.
const NEON_EFFORT = new Map<number, ModelEffort>([[1532, "high"], [1533, "medium"], [1534, "low"], [1535, "xhigh"]]);

function readGeneration(data: Uint8Array, stats: NativePromptStats): GenerationModel {
	const model = FIELD.chatModelMetadata;
	const fields = collectFields(data, {
		[FIELD.generatorMetadata.chatModel]: {
			[model.usage]: true, [model.chatStart]: { [FIELD.chatStart.contextWindow]: true },
			[model.responseModel]: true, [model.modelDisplayName]: true,
		},
	});
	let responseModel: string | null = null;
	let usage: Uint8Array | undefined;
	let displayName: Uint8Array | undefined;
	for (const { path, value } of fields) {
		if (path[1] === model.chatStart) {
			if (varintField(value, FIELD.contextWindow.truncationReason) === TRUNCATION_MAX_TOKEN_LIMIT) stats.nativeTruncation = true;
		} else if (path[1] === model.responseModel) {
			const id = Buffer.from(value).toString();
			if (validModelId(id)) responseModel = id;
		} else if (path[1] === model.modelDisplayName) {
			displayName = value;
		} else {
			usage = value;
		}
	}
	if (usage && stats.nativeGenerations === 0) readFirstInput(usage, stats);
	const recordedEffort = generationEffort(responseModel, usage, displayName);
	return { responseModel, recordedEffort: recordedEffort ?? null };
}

function generationEffort(responseModel: string | null, usage: Uint8Array | undefined, displayName: Uint8Array | undefined) {
	if (responseModel === "gemini-4-neon") {
		const id = usage && varintField(usage, FIELD.modelUsage.model);
		return id === undefined ? undefined : NEON_EFFORT.get(id);
	}
	return displayName && effortFromName(Buffer.from(displayName).toString())?.effort;
}

function readFirstInput(usage: Uint8Array, stats: NativePromptStats): void {
	const input = varintField(usage, FIELD.modelUsage.input);
	const cached = varintField(usage, FIELD.modelUsage.cacheRead);
	// Protobuf omits zero counters. No input counters at all means the request was not metered.
	if (input === undefined && cached === undefined) return;
	stats.firstInput = input ?? 0;
	stats.firstCacheRead = cached ?? 0;
}

function readBoundary(db: DatabaseSync): NativeBoundary {
	const count = (table: string): number => {
		const row = db.prepare(`SELECT count(*) AS rows, coalesce(max(idx) + 1, 0) AS next, coalesce(min(idx), 0) AS first FROM ${table}`).get()!;
		if (Number(row.rows) !== Number(row.next) || Number(row.first) !== 0) {
			throw new AntigravityAcpError("history_unsupported", `Native ${table} indices are not contiguous`);
		}
		return Number(row.rows);
	};
	return { steps: count("steps"), generators: count("gen_metadata"), executors: count("executor_metadata") };
}

/** First step that cannot be copied into an independent conversation; the step count when all can. */
function copyLimit(db: DatabaseSync, identity: SourceIdentity | undefined, brain: string): number {
	const nested = ["parent_references", "battle_mode_infos"]
		.some((table) => Number(db.prepare(`SELECT count(*) AS rows FROM ${table}`).get()!.rows) > 0);
	if (!identity || nested) return 0;
	const sourceBrain = path.join(brain, identity.cascadeId);
	const relocate = (fieldPath: readonly number[], value: Uint8Array): Uint8Array | undefined => {
		const upload = fieldPath[0] === FIELD.step.userInput;
		if (upload || isFileReference(fieldPath)) {
			const relative = brainRelative(Buffer.from(value).toString("utf8"), sourceBrain, upload);
			return relative !== undefined ? Buffer.from("relocated") : undefined;
		}
		const text = Buffer.from(value).toString("utf8");
		return text === identity.trajectoryId || text === identity.cascadeId ? Buffer.from("relocated") : undefined;
	};
	const metadataBlob = db.prepare("SELECT data FROM trajectory_metadata_blob").all()
		.map((row) => rewriteFields(blob(row.data), TRAJECTORY_IDENTITY, relocate));
	if (metadataBlob.some((bytes) => containsSourceIdentity(bytes, identity))) return 0;
	const rows = db.prepare(`SELECT idx, step_type, metadata, step_payload, ${OTHER_STEP_BLOBS.join(", ")} FROM steps ORDER BY idx`).all();
	for (const row of rows) {
		const index = Number(row.idx);
		if (row.step_type === STEP_TYPE.invokeSubagent || row.step_type === STEP_TYPE.checkpoint) return index;
		const metadata = row.metadata instanceof Uint8Array
			? withoutContent(rewriteFields(row.metadata, METADATA_IDENTITY, relocate), METADATA_CONTENT)
			: undefined;
		const payload = withoutContent(rewriteFields(blob(row.step_payload), STEP_IDENTITY, relocate), STEP_CONTENT);
		const others = OTHER_STEP_BLOBS.map((column) => row[column]).filter((value) => value instanceof Uint8Array);
		if ([metadata, payload, ...others].some((bytes) => bytes !== undefined && containsSourceIdentity(bytes, identity))) return index;
	}
	return rows.length;
}

function residualStep(db: DatabaseSync, identity: SourceIdentity): number | undefined {
	for (const row of db.prepare(`SELECT idx, metadata, step_payload, ${OTHER_STEP_BLOBS.join(", ")} FROM steps ORDER BY idx`).all()) {
		const blobs = [
			row.metadata instanceof Uint8Array ? withoutContent(row.metadata, METADATA_CONTENT) : undefined,
			withoutContent(blob(row.step_payload), STEP_CONTENT),
			...OTHER_STEP_BLOBS.map((column) => row[column]),
		];
		if (blobs.some((value) => value instanceof Uint8Array && containsSourceIdentity(value, identity))) return Number(row.idx);
	}
	return undefined;
}

/** The message with its historical content fields emptied, leaving only fields that could hold a reference. */
function withoutContent(bytes: Uint8Array, content: FieldTree): Uint8Array {
	return rewriteFields(bytes, content, () => EMPTY);
}

function isFileReference(fieldPath: readonly number[]): boolean {
	const [message, field] = fieldPath;
	return (fieldPath.length === 2 && (
		(message === FIELD.step.mcpTool && field === FIELD.mcpTool.resultUri) ||
		(message === FIELD.step.viewFile && field === FIELD.viewFile.absolutePathUri)
	)) || (fieldPath.length === 3 && message === FIELD.step.generic && field === FIELD.generic.result && fieldPath[2] === FIELD.genericResult.fullOutputUri);
}

function residualTrajectory(db: DatabaseSync, identity: SourceIdentity): boolean {
	return db.prepare("SELECT data FROM trajectory_metadata_blob").all().some((row) => containsSourceIdentity(blob(row.data), identity));
}

interface SourceIdentity {
	trajectoryId: string;
	cascadeId: string;
}

const ROOT_IDENTITY = Type.Object({ trajectory_id: Type.String({ pattern: UUID.source }), cascade_id: Type.String({ pattern: UUID.source }), trajectory_type: Type.Literal(ROOT_TRAJECTORY_TYPE) });

/** The CLI stores the trajectory ID and its owning conversation ID separately. */
function sourceIdentity(db: DatabaseSync, conversationId: string): SourceIdentity | undefined {
	const rows = db.prepare("SELECT trajectory_id, cascade_id, trajectory_type FROM trajectory_meta").all();
	const row = rows[0];
	if (rows.length !== 1 || !Value.Check(ROOT_IDENTITY, row) || row.cascade_id !== conversationId) return undefined;
	return { trajectoryId: row.trajectory_id, cascadeId: row.cascade_id };
}

function containsSourceIdentity(bytes: Uint8Array, identity: SourceIdentity): boolean {
	return containsIdentity(bytes, identity.trajectoryId) || containsIdentity(bytes, identity.cascadeId);
}

/** Matches the identity in its hyphenated and compact spellings. */
function containsIdentity(bytes: Uint8Array, id: string): boolean {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return buffer.includes(id) || buffer.includes(id.replaceAll("-", ""));
}

function artifactPath(reference: string, upload: boolean): string | undefined {
	if (upload) return path.isAbsolute(reference) && path.normalize(reference) === reference ? reference : undefined;
	if (!URL.canParse(reference)) return undefined;
	const url = new URL(reference);
	return url.protocol === "file:" && !url.host ? fileURLToPath(url) : undefined;
}

/** Uploads use absolute paths; other artifacts use file URIs. Both can name an expired supervisor home. */
function brainRelative(reference: string, sourceBrain: string, upload: boolean): string | undefined {
	const file = artifactPath(reference, upload);
	if (!file) return undefined;
	const namespace = path.join(path.basename(path.dirname(path.dirname(sourceBrain))), "brain", path.basename(sourceBrain)) + path.sep;
	const marker = path.sep + namespace;
	const at = file.lastIndexOf(marker);
	if (at === -1) return undefined;
	const relative = file.slice(at + marker.length);
	if (!relative || path.isAbsolute(relative) || relative.startsWith("..")) return undefined;
	if (upload && path.dirname(relative) !== ".user_uploaded") return undefined;
	try {
		const local = path.join(sourceBrain, relative);
		if (!regularFile(local)) return undefined;
		const actual = fs.realpathSync(local);
		const root = fs.realpathSync(sourceBrain);
		const resolved = path.relative(root, actual);
		if (resolved.startsWith("..") || path.isAbsolute(resolved)) return undefined;
		return relative;
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
		throw error;
	}
}

function regularFile(file: string): boolean {
	return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function blob(value: SQLOutputValue | undefined): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new AntigravityAcpError("history_unsupported", "Native record is missing its payload");
	return value;
}

function createEmpty(file: string, id: string, cwd: string): void {
	const db = new DatabaseSync(file);
	try {
		for (const statement of NATIVE_SCHEMA) db.exec(statement);
		db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, ?, 0)").run(id, id, ROOT_TRAJECTORY_TYPE);
		const metadata = new ProtoWriter()
			.string(FIELD.trajectoryMetadata.rootConversationId, id)
			.string(FIELD.trajectoryMetadata.workspaceUris, pathToFileURL(cwd.endsWith(path.sep) ? cwd : cwd + path.sep).href)
			.finish();
		db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(metadata);
	} finally {
		db.close();
	}
}

function appendRecords(file: string, id: string, start: number, records: readonly ImportRecord[]): void {
	const db = new DatabaseSync(file);
	try {
		db.exec("BEGIN");
		const insert = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, ?, ?, ?)");
		records.forEach((record, offset) => {
			const step = encodeStep(record, id, start + offset);
			insert.run(start + offset, step.type, step.status, step.metadata, step.error ?? null, step.payload);
		});
		db.exec("COMMIT");
		const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
		if (integrity !== "ok") throw new AntigravityAcpError("history_io", "Materialized native history failed its integrity check");
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	} finally {
		db.close();
	}
}

interface EncodedStep {
	type: number;
	status: number;
	metadata: Buffer;
	error: Buffer | undefined;
	payload: Buffer;
}

function encodeStep(record: ImportRecord, id: string, index: number): EncodedStep {
	const source = record.kind === "user" ? STEP_SOURCE.userExplicit : STEP_SOURCE.model;
	const metadata = new ProtoWriter().varint(FIELD.stepMetadata.source, source);
	if (record.kind === "result") metadata.bytes(FIELD.stepMetadata.toolCall, encodeCall(record.call, "model"));
	metadata.bytes(FIELD.stepMetadata.sourceTrajectoryStepInfo, new ProtoWriter()
		.string(FIELD.sourceTrajectoryStepInfo.trajectoryId, id)
		.varint(FIELD.sourceTrajectoryStepInfo.stepIndex, index)
		.string(FIELD.sourceTrajectoryStepInfo.cascadeId, id)
		.finish());
	const metadataBytes = metadata.finish();
	const failed = (record.kind === "assistant" || record.kind === "result") && record.failed;
	const status = failed ? STEP_STATUS.error : STEP_STATUS.done;
	const { type, field, body, error } = encodeBody(record);
	const payload = new ProtoWriter()
		.varint(FIELD.step.type, type)
		.varint(FIELD.step.status, status)
		.bytes(FIELD.step.metadata, metadataBytes);
	if (error) payload.bytes(FIELD.step.error, error);
	payload.bytes(field, body);
	return { type, status, metadata: metadataBytes, error, payload: payload.finish() };
}

interface StepBody {
	type: number;
	/** `Step` field that holds the body. */
	field: number;
	body: Buffer;
	error: Buffer | undefined;
}

function encodeBody(record: ImportRecord): StepBody {
	switch (record.kind) {
		case "user": {
			const writer = new ProtoWriter().string(FIELD.userInput.userResponse, record.texts.join("\n"));
			for (const text of record.texts) writer.bytes(FIELD.userInput.items, new ProtoWriter().string(FIELD.textOrScopeItem.text, text).finish());
			writeMedia(writer, FIELD.userInput.media, record.media);
			return { type: STEP_TYPE.userInput, field: FIELD.step.userInput, body: writer.finish(), error: undefined };
		}
		case "assistant": {
			const writer = new ProtoWriter()
				.string(FIELD.plannerResponse.response, record.text)
				.string(FIELD.plannerResponse.modifiedResponse, record.text);
			for (const call of record.calls) writer.bytes(FIELD.plannerResponse.toolCalls, encodeCall(call, "model"));
			return { type: STEP_TYPE.plannerResponse, field: FIELD.step.plannerResponse, body: writer.finish(), error: undefined };
		}
		case "note": {
			const writer = new ProtoWriter()
				.string(FIELD.plannerResponse.response, record.text)
				.string(FIELD.plannerResponse.modifiedResponse, record.text);
			writeMedia(writer, FIELD.plannerResponse.media, record.images);
			return { type: STEP_TYPE.plannerResponse, field: FIELD.step.plannerResponse, body: writer.finish(), error: undefined };
		}
		case "result": {
			const attach = needsResultAttachment(record.text, record.failed);
			const text = attach ? "The complete tool output is attached as text/plain." : record.text;
			const writer = new ProtoWriter()
				.string(FIELD.mcpTool.serverName, PI_MCP_SERVER_NAME)
				.bytes(FIELD.mcpTool.toolCall, encodeCall(record.call, "bridge"))
				.string(FIELD.mcpTool.resultString, text);
			if (attach) writer.bytes(FIELD.mcpTool.media, encodeMedia("text/plain", record.text, "utf8"));
			writeMedia(writer, FIELD.mcpTool.media, record.images);
			const error = record.failed
				? new ProtoWriter()
					.string(FIELD.errorDetails.userErrorMessage, text)
					.string(FIELD.errorDetails.shortError, text)
					.string(FIELD.errorDetails.fullError, text)
					.string(FIELD.errorDetails.modelErrorMessage, text)
					.finish()
				: undefined;
			return { type: STEP_TYPE.mcpTool, field: FIELD.step.mcpTool, body: writer.finish(), error };
		}
	}
}

/**
 * The model saw the bridge tool as `mcp_<server>_<mcpName>`. Calls in planner and step metadata carry
 * that name; an MCP result step names the bridge tool itself.
 */
function encodeCall(call: ImportCall, named: "model" | "bridge"): Buffer {
	const modelName = `mcp_${PI_MCP_SERVER_NAME}_${call.mcpName}`;
	return new ProtoWriter()
		.string(FIELD.chatToolCall.id, call.id)
		.string(FIELD.chatToolCall.name, named === "model" ? modelName : call.mcpName)
		.string(FIELD.chatToolCall.argumentsJson, call.argumentsJson)
		.string(FIELD.chatToolCall.originalName, modelName)
		.finish();
}

/** Writes each attachment as one `Media` entry of `field`, in order. */
function writeMedia(writer: ProtoWriter, field: number, media: readonly ImportMedia[]): void {
	for (const item of media) {
		writer.bytes(field, encodeMedia(item.mimeType, item.data, "base64"));
	}
}

function encodeMedia(mimeType: string, data: string, encoding: "utf8" | "base64"): Buffer {
	const bytes = Buffer.from(data, encoding);
	return new ProtoWriter()
		.string(FIELD.media.mimeType, mimeType)
		.bytes(FIELD.media.inlineData, bytes)
		.finish();
}

/** Replaces configuration fields while retaining every other trajectory-metadata field. */
function writeAgentConfiguration(file: string, configuration: NativeAgentConfiguration): void {
	const db = new DatabaseSync(file);
	try {
		const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get()!;
		const fields = new Map<number, Uint8Array>([[FIELD.trajectoryMetadata.agentScript, configuration.agentScript], [FIELD.trajectoryMetadata.staticConfig, configuration.staticConfig]]);
		const missing = new Map(fields);
		const data = rewriteFields(blob(row.data), { [FIELD.trajectoryMetadata.agentScript]: true, [FIELD.trajectoryMetadata.staticConfig]: true }, ([field]) => {
			missing.delete(field!);
			return fields.get(field!);
		});
		const appended = new ProtoWriter();
		for (const [field, value] of missing) appended.bytes(field, value);
		db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(Buffer.concat([data, appended.finish()]));
	} finally { db.close(); }
}
