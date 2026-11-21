import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { PI_MCP_SERVER_NAME } from "../mcp/bridge.js";
import { removeConversation, resolveAntigravityAcpDirectory } from "./antigravity.js";
import { AntigravityAcpError, errorMessage } from "./errors.js";
import {
	FIELD,
	NATIVE_SCHEMA,
	ROOT_TRAJECTORY_TYPE,
	STEP_SOURCE,
	STEP_STATUS,
	STEP_TYPE,
} from "./native-contract.js";
import { ProtoWriter, rewriteFields, type FieldTree } from "./native-wire.js";

/** Row counts of the three indexed native tables at a verified history boundary. */
export interface NativeBoundary {
	steps: number;
	generators: number;
	executors: number;
}

export interface ImportImage {
	mimeType: string;
	/** Base64 image bytes, as Pi stores them. */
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
 * text before images in user and result records, and text before calls in an
 * assistant record, which is how Antigravity itself replays those records.
 */
export type ImportRecord =
	| { kind: "user"; texts: readonly string[]; images: readonly ImportImage[] }
	| { kind: "assistant"; text: string; calls: readonly ImportCall[]; failed: boolean }
	| { kind: "result"; call: ImportCall; text: string; images: readonly ImportImage[]; failed: boolean }
	/** Inert, attributed history with no callable structure, such as a result whose call is not selected. */
	| { kind: "note"; text: string; images: readonly ImportImage[] };

export interface SourceInspection {
	boundary: NativeBoundary;
	/** Steps before this index can be relocated into an independent copy. */
	copyLimit: number;
}

export interface MaterializeRequest {
	destinationId: string;
	cwd: string;
	/** Verified native prefix to copy, or undefined to build the destination from records alone. */
	prefix: { sourceId: string; boundary: NativeBoundary } | undefined;
	records: readonly ImportRecord[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** Identity fields a copy rewrites, and file references into the source's artifact directory it relocates. */
const STEP_IDENTITY: FieldTree = {
	[FIELD.step.metadata]: { [FIELD.stepMetadata.sourceTrajectoryStepInfo]: { [FIELD.sourceTrajectoryStepInfo.trajectoryId]: true, [FIELD.sourceTrajectoryStepInfo.cascadeId]: true } },
	[FIELD.step.mcpTool]: { [FIELD.mcpTool.resultUri]: true },
	[FIELD.step.viewFile]: { [FIELD.viewFile.absolutePathUri]: true },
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

	counts(id: string): NativeBoundary {
		const db = this.openSource(id);
		try {
			return readBoundary(db);
		} finally {
			db.close();
		}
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
			return { boundary, copyLimit: Math.min(copyLimit(copy, id, this.brain), this.subagentLimit(id)) };
		} finally {
			copy.close();
			fs.rmSync(snapshot, { force: true });
		}
	}

	async materialize(request: MaterializeRequest): Promise<void> {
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
			if (copyLimit(db, sourceId, this.brain) < boundary.steps) {
				throw new AntigravityAcpError("history_unavailable", "Native source prefix contains records that cannot be relocated");
			}
			const meta = db.prepare("UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ? WHERE trajectory_id = ? AND cascade_id = ?")
				.run(id, id, sourceId, sourceId);
			if (meta.changes !== 1) throw new AntigravityAcpError("history_unsupported", "Native source has an unexpected trajectory identity");
			const relocate = this.identityRewrite(sourceId, id);
			const update = db.prepare("UPDATE steps SET metadata = ?, step_payload = ? WHERE idx = ?");
			for (const row of db.prepare("SELECT idx, metadata, step_payload FROM steps ORDER BY idx").all()) {
				const metadata = row.metadata instanceof Uint8Array ? rewriteFields(row.metadata, METADATA_IDENTITY, relocate) : row.metadata;
				const payload = rewriteFields(blob(row.step_payload), STEP_IDENTITY, relocate);
				update.run(metadata ?? null, payload, Number(row.idx));
			}
			for (const row of db.prepare("SELECT id, data FROM trajectory_metadata_blob").all()) {
				db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?")
					.run(rewriteFields(blob(row.data), TRAJECTORY_IDENTITY, relocate), String(row.id));
			}
			if (residualStep(db, sourceId) !== undefined || residualTrajectory(db, sourceId)) {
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
	private identityRewrite(sourceId: string, id: string) {
		const sourceBytes = Buffer.from(sourceId);
		const sourceBrain = path.join(this.brain, sourceId);
		// The destination directory is new, so a file already present was copied for an earlier step.
		const copied = new Set<string>();
		return (fieldPath: readonly number[], value: Uint8Array): Uint8Array | undefined => {
			if (isFileReference(fieldPath)) {
				const relative = brainRelative(Buffer.from(value).toString("utf8"), sourceBrain);
				if (relative === undefined) return undefined;
				const target = path.join(this.brain, id, relative);
				if (!copied.has(relative)) {
					fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
					fs.copyFileSync(path.join(sourceBrain, relative), target, fs.constants.COPYFILE_EXCL);
					copied.add(relative);
				}
				return Buffer.from(pathToFileURL(target).href);
			}
			return Buffer.from(value).equals(sourceBytes) ? Buffer.from(id) : undefined;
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
function copyLimit(db: DatabaseSync, sourceId: string, brain: string): number {
	const trajectories = db.prepare("SELECT trajectory_id, cascade_id, trajectory_type FROM trajectory_meta").all();
	const root = trajectories.length === 1 && trajectories[0]!.trajectory_id === sourceId &&
		trajectories[0]!.cascade_id === sourceId && Number(trajectories[0]!.trajectory_type) === ROOT_TRAJECTORY_TYPE;
	const nested = ["parent_references", "battle_mode_infos"]
		.some((table) => Number(db.prepare(`SELECT count(*) AS rows FROM ${table}`).get()!.rows) > 0);
	if (!root || nested) return 0;
	const sourceBrain = path.join(brain, sourceId);
	const relocate = (fieldPath: readonly number[], value: Uint8Array): Uint8Array | undefined => {
		if (isFileReference(fieldPath)) {
			const relative = brainRelative(Buffer.from(value).toString("utf8"), sourceBrain);
			return relative !== undefined && regularFile(path.join(sourceBrain, relative)) ? Buffer.from("relocated") : undefined;
		}
		return Buffer.from(value).toString("utf8") === sourceId ? Buffer.from("relocated") : undefined;
	};
	const metadataBlob = db.prepare("SELECT data FROM trajectory_metadata_blob").all()
		.map((row) => rewriteFields(blob(row.data), TRAJECTORY_IDENTITY, relocate));
	if (metadataBlob.some((bytes) => containsIdentity(bytes, sourceId))) return 0;
	const rows = db.prepare(`SELECT idx, step_type, metadata, step_payload, ${OTHER_STEP_BLOBS.join(", ")} FROM steps ORDER BY idx`).all();
	for (const row of rows) {
		const index = Number(row.idx);
		if (Number(row.step_type) === STEP_TYPE.invokeSubagent) return index;
		const metadata = row.metadata instanceof Uint8Array
			? withoutContent(rewriteFields(row.metadata, METADATA_IDENTITY, relocate), METADATA_CONTENT)
			: undefined;
		const payload = withoutContent(rewriteFields(blob(row.step_payload), STEP_IDENTITY, relocate), STEP_CONTENT);
		const others = OTHER_STEP_BLOBS.map((column) => row[column]).filter((value) => value instanceof Uint8Array);
		if ([metadata, payload, ...others].some((bytes) => bytes !== undefined && containsIdentity(bytes, sourceId))) return index;
	}
	return rows.length;
}

function residualStep(db: DatabaseSync, sourceId: string): number | undefined {
	for (const row of db.prepare(`SELECT idx, metadata, step_payload, ${OTHER_STEP_BLOBS.join(", ")} FROM steps ORDER BY idx`).all()) {
		const blobs = [
			row.metadata instanceof Uint8Array ? withoutContent(row.metadata, METADATA_CONTENT) : undefined,
			withoutContent(blob(row.step_payload), STEP_CONTENT),
			...OTHER_STEP_BLOBS.map((column) => row[column]),
		];
		if (blobs.some((value) => value instanceof Uint8Array && containsIdentity(value, sourceId))) return Number(row.idx);
	}
	return undefined;
}

/** The message with its historical content fields emptied, leaving only fields that could hold a reference. */
function withoutContent(bytes: Uint8Array, content: FieldTree): Uint8Array {
	return rewriteFields(bytes, content, () => EMPTY);
}

function isFileReference(fieldPath: readonly number[]): boolean {
	const [message, field] = fieldPath;
	return fieldPath.length === 2 && (
		(message === FIELD.step.mcpTool && field === FIELD.mcpTool.resultUri) ||
		(message === FIELD.step.viewFile && field === FIELD.viewFile.absolutePathUri)
	);
}

function residualTrajectory(db: DatabaseSync, sourceId: string): boolean {
	return db.prepare("SELECT data FROM trajectory_metadata_blob").all().some((row) => containsIdentity(blob(row.data), sourceId));
}

/** Matches the identity in its hyphenated and compact spellings. */
function containsIdentity(bytes: Uint8Array, id: string): boolean {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return buffer.includes(id) || buffer.includes(id.replaceAll("-", ""));
}

/** Path of a local file URI relative to the source's artifact directory, if it lies inside it. */
function brainRelative(uri: string, sourceBrain: string): string | undefined {
	if (!URL.canParse(uri)) return undefined;
	const url = new URL(uri);
	if (url.protocol !== "file:" || url.host !== "") return undefined;
	const relative = path.relative(sourceBrain, path.resolve(fileURLToPath(url)));
	return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : undefined;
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
			writeMedia(writer, FIELD.userInput.media, record.images);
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
			const writer = new ProtoWriter()
				.string(FIELD.mcpTool.serverName, PI_MCP_SERVER_NAME)
				.bytes(FIELD.mcpTool.toolCall, encodeCall(record.call, "bridge"))
				.string(FIELD.mcpTool.resultString, record.text);
			writeMedia(writer, FIELD.mcpTool.media, record.images);
			const error = record.failed
				? new ProtoWriter()
					.string(FIELD.errorDetails.userErrorMessage, record.text)
					.string(FIELD.errorDetails.shortError, record.text)
					.string(FIELD.errorDetails.fullError, record.text)
					.string(FIELD.errorDetails.modelErrorMessage, record.text)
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

/** Writes each image as one `Media` entry of `field`, in order. */
function writeMedia(writer: ProtoWriter, field: number, images: readonly ImportImage[]): void {
	for (const image of images) {
		writer.bytes(field, new ProtoWriter()
			.string(FIELD.media.mimeType, image.mimeType)
			.bytes(FIELD.media.inlineData, Buffer.from(image.data, "base64"))
			.finish());
	}
}
