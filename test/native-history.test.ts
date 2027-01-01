import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import protobuf from "protobufjs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FIELD, STEP_STATUS, STEP_TYPE } from "../src/acp/native-contract.js";
import { NativeHistoryStore, type ImportRecord } from "../src/acp/native-history.js";
import { NativeWriterClaims } from "../src/acp/native-lease.js";
import { collectFields, ProtoWriter, rewriteFields, type FieldTree } from "../src/acp/native-wire.js";

// Synthetic databases built with the provider's own encoder. The live qualification
// suite (npm run test:qualify) checks these encodings against the runtime.
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function store(): NativeHistoryStore {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-history-"));
	roots.push(root);
	return new NativeHistoryStore(root);
}

const call = { id: "call-1", mcpName: "pi_read", argumentsJson: "{\"path\":\"a.ts\"}" };
const userRecord = (text: string): ImportRecord => ({ kind: "user", texts: [text], media: [] });
const replyRecord = (text: string): ImportRecord => ({ kind: "assistant", text, calls: [], failed: false });

function rows(native: NativeHistoryStore, id: string) {
	const db = new DatabaseSync(path.join(native.conversations, `${id}.db`), { readOnly: true });
	try {
		return {
			meta: db.prepare("SELECT trajectory_id, cascade_id, trajectory_type FROM trajectory_meta").all(),
			steps: db.prepare("SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx").all(),
			metadataBlob: db.prepare("SELECT data FROM trajectory_metadata_blob").get()?.data,
		};
	} finally { db.close(); }
}

function bytes(value: SQLOutputValue | undefined): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new Error("Expected a blob column");
	return value;
}

/** UTF-8 values at one nested field path of a protobuf blob. */
function text(payload: SQLOutputValue | undefined, fieldPath: readonly number[]): string[] {
	let tree: FieldTree | true = true;
	for (const field of [...fieldPath].reverse()) tree = { [field]: tree };
	if (tree === true) return [];
	return collectFields(bytes(payload), tree).map(({ value }) => Buffer.from(value).toString("utf8"));
}

function fileHash(file: string): string {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Appends a native view-file step, as the runtime writes when the model reads a file. */
function addViewFile(native: NativeHistoryStore, id: string, index: number, uri: string, content: string): void {
	const db = new DatabaseSync(path.join(native.conversations, `${id}.db`));
	try {
		const metadata = new ProtoWriter().bytes(FIELD.stepMetadata.sourceTrajectoryStepInfo, new ProtoWriter()
			.string(FIELD.sourceTrajectoryStepInfo.trajectoryId, id).string(FIELD.sourceTrajectoryStepInfo.cascadeId, id).finish()).finish();
		const payload = new ProtoWriter().varint(FIELD.step.type, STEP_TYPE.viewFile).varint(FIELD.step.status, 3)
			.bytes(FIELD.step.metadata, metadata)
			.bytes(FIELD.step.viewFile, new ProtoWriter().string(FIELD.viewFile.absolutePathUri, uri).string(FIELD.viewFile.content, content).finish())
			.finish();
		db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, 3, ?, ?)").run(index, STEP_TYPE.viewFile, metadata, payload);
	} finally { db.close(); }
}

/** Appends a file-backed MCP result step, as the runtime writes when it offloads large output. */
function addFileBackedResult(native: NativeHistoryStore, id: string, index: number, uri: string): void {
	const db = new DatabaseSync(path.join(native.conversations, `${id}.db`));
	try {
		const metadata = new ProtoWriter().bytes(FIELD.stepMetadata.sourceTrajectoryStepInfo, new ProtoWriter()
			.string(FIELD.sourceTrajectoryStepInfo.trajectoryId, id).string(FIELD.sourceTrajectoryStepInfo.cascadeId, id).finish()).finish();
		const payload = new ProtoWriter().varint(FIELD.step.type, STEP_TYPE.mcpTool).varint(FIELD.step.status, 3)
			.bytes(FIELD.step.metadata, metadata)
			.bytes(FIELD.step.mcpTool, new ProtoWriter().string(FIELD.mcpTool.serverName, "pi-bridge")
				.string(FIELD.mcpTool.resultString, "Result saved").string(FIELD.mcpTool.resultUri, uri).finish())
			.finish();
		db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, 3, ?, ?)").run(index, STEP_TYPE.mcpTool, metadata, payload);
	} finally { db.close(); }
}

describe("native history store", () => {
	it("measures only new generations and detects both truncation and checkpointing", async () => {
		const native = store();
		const id = randomUUID();
		await native.materialize({ destinationId: id, cwd: "/work", prefix: undefined, records: [userRecord("prefix")] });
		const db = new DatabaseSync(path.join(native.conversations, id + ".db"));
		const generation = (fresh: number, cached: number, truncated: boolean) => {
			const usage = new ProtoWriter().varint(2, fresh);
			if (cached) usage.varint(5, cached);
			const window = new ProtoWriter().varint(1, 777_730).varint(4, 786_432);
			if (truncated) window.varint(2, 2);
			// agy encodes checkpoint_index = -1 as a ten-byte int32 outside the context-window fields.
			const start = protobuf.Writer.create().uint32(16).int32(-1).uint32(82).bytes(window.finish()).finish();
			const model = new ProtoWriter().bytes(4, usage.finish()).bytes(9, start).finish();
			return new ProtoWriter().bytes(1, model).finish();
		};
		try {
			const insert = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
			insert.run(0, generation(1500, 9000, false));
			const prefix = native.counts(id);
			insert.run(1, generation(665_130, 0, true));
			insert.run(2, generation(3000, 50_000, false));
			const report = vi.fn();
			const stats = native.promptStats(id, prefix, undefined, report);
			expect(stats).toEqual({
				firstInput: 665_130, firstCacheRead: 0, nativeGenerations: 2, nativeTruncation: true, nativeCheckpoint: false,
			});
			db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, 23, 3, ?)").run(new Uint8Array());
			expect(native.promptStats(id, prefix, stats, report).nativeCheckpoint).toBe(true);
			expect(report.mock.calls.map(([index]) => index)).toEqual([1, 2]);
			expect((await native.inspectSource(id)).copyLimit).toBe(1);
		} finally { db.close(); }
	});

	it("imports structured history into a fresh conversation with its own identity", async () => {
		const native = store();
		const id = randomUUID();
		await native.materialize({ destinationId: id, cwd: "/work", prefix: undefined, records: [
			userRecord("question"),
			{ kind: "assistant", text: "checking", calls: [call], failed: false },
			{ kind: "result", call, text: "contents", images: [{ mimeType: "image/png", data: "aGVsbG8=" }], failed: false },
		] });
		const { meta, steps, metadataBlob } = rows(native, id);
		expect(meta).toEqual([{ trajectory_id: id, cascade_id: id, trajectory_type: 4 }]);
		expect(steps.map((row) => Number(row.step_type))).toEqual([STEP_TYPE.userInput, STEP_TYPE.plannerResponse, STEP_TYPE.mcpTool]);
		expect(text(steps[0]!.step_payload, [FIELD.step.userInput, FIELD.userInput.userResponse])).toEqual(["question"]);
		expect(text(steps[1]!.step_payload, [FIELD.step.plannerResponse, FIELD.plannerResponse.toolCalls, FIELD.chatToolCall.name])).toEqual(["mcp_pi-bridge_pi_read"]);
		expect(text(steps[2]!.step_payload, [FIELD.step.mcpTool, FIELD.mcpTool.toolCall, FIELD.chatToolCall.id])).toEqual(["call-1"]);
		expect(text(steps[2]!.step_payload, [FIELD.step.metadata, FIELD.stepMetadata.sourceTrajectoryStepInfo, FIELD.sourceTrajectoryStepInfo.trajectoryId])).toEqual([id]);
		expect(text(metadataBlob, [FIELD.trajectoryMetadata.workspaceUris])).toEqual(["file:///work/"]);
		expect(native.counts(id)).toEqual({ steps: 3, generators: 0, executors: 0 });
	});

	it.each([false, true])("preserves UTF-8 output past agy's inline limit with the original call and image (failed: %s)", async (failed) => {
		const native = store();
		const id = randomUUID();
		const limit = 48 * 1024 - (failed ? Buffer.byteLength("Encountered error in step execution: ") : 0);
		const fits = "x".repeat(limit - 1) + "y";
		const over = "x".repeat(limit - 1) + "π";
		const other = { ...call, id: "call-2" };
		await native.materialize({ destinationId: id, cwd: "/work", prefix: undefined, records: [
			userRecord("read both"),
			{ kind: "assistant", text: "", calls: [call, other], failed: false },
			{ kind: "result", call, text: fits, images: [], failed },
			{ kind: "result", call: other, text: over, images: [{ mimeType: "image/png", data: "aGVsbG8=" }], failed },
		] });
		const { steps } = rows(native, id);
		const output = steps[3]!.step_payload;
		expect(text(steps[2]!.step_payload, [FIELD.step.mcpTool, FIELD.mcpTool.resultString])).toEqual([fits]);
		expect(text(output, [FIELD.step.mcpTool, FIELD.mcpTool.toolCall, FIELD.chatToolCall.id])).toEqual([other.id]);
		expect(text(output, [FIELD.step.mcpTool, FIELD.mcpTool.media, FIELD.media.mimeType])).toEqual(["text/plain", "image/png"]);
		expect(text(output, [FIELD.step.mcpTool, FIELD.mcpTool.media, FIELD.media.inlineData])).toEqual([over, "hello"]);
		expect(steps[3]!.status).toBe(failed ? STEP_STATUS.error : STEP_STATUS.done);
	});

	it("copies a verified prefix under a new identity, leaves the source unchanged and excludes its later records", async () => {
		const native = store();
		const parent = randomUUID();
		const child = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [
			userRecord("shared question"), replyRecord("shared answer"), userRecord("parent only"), replyRecord("parent reply"),
		] });
		const parentFile = path.join(native.conversations, `${parent}.db`);
		const before = fileHash(parentFile);
		const inspection = await native.inspectSource(parent);
		expect(inspection).toEqual({ boundary: { steps: 4, generators: 0, executors: 0 }, copyLimit: 4 });
		await native.materialize({ destinationId: child, cwd: "/work",
			prefix: { sourceId: parent, boundary: { steps: 2, generators: 0, executors: 0 } }, records: [userRecord("child only")] });
		expect(fileHash(parentFile)).toBe(before);
		const copied = rows(native, child);
		expect(copied.meta).toEqual([{ trajectory_id: child, cascade_id: child, trajectory_type: 4 }]);
		const texts = copied.steps.flatMap((row) => [
			...text(row.step_payload, [FIELD.step.userInput, FIELD.userInput.userResponse]),
			...text(row.step_payload, [FIELD.step.plannerResponse, FIELD.plannerResponse.response]),
		]);
		expect(texts).toEqual(["shared question", "shared answer", "child only"]);
		for (const row of copied.steps) expect(Buffer.from(bytes(row.step_payload)).includes(parent)).toBe(false);
		expect(text(copied.metadataBlob, [FIELD.trajectoryMetadata.rootConversationId])).toEqual([child]);
	});

	it("copies a literal source ID in user text, tool arguments and results unchanged while relocating identity fields", async () => {
		const native = store();
		const parent = randomUUID();
		const quoted = { ...call, argumentsJson: JSON.stringify({ path: `/notes/${parent}.md` }) };
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [
			userRecord(`see conversation ${parent}`),
			{ kind: "assistant", text: `reading ${parent}`, calls: [quoted], failed: false },
			{ kind: "result", call: quoted, text: `contents of ${parent}`, images: [], failed: false },
		] });
		expect((await native.inspectSource(parent)).copyLimit).toBe(3);
		const child = randomUUID();
		await native.materialize({ destinationId: child, cwd: "/work",
			prefix: { sourceId: parent, boundary: { steps: 3, generators: 0, executors: 0 } }, records: [] });
		const { meta, steps } = rows(native, child);
		expect(meta).toEqual([{ trajectory_id: child, cascade_id: child, trajectory_type: 4 }]);
		expect(text(steps[0]!.step_payload, [FIELD.step.userInput, FIELD.userInput.userResponse])).toEqual([`see conversation ${parent}`]);
		expect(text(steps[1]!.step_payload, [FIELD.step.plannerResponse, FIELD.plannerResponse.toolCalls, FIELD.chatToolCall.argumentsJson])).toEqual([quoted.argumentsJson]);
		expect(text(steps[2]!.step_payload, [FIELD.step.mcpTool, FIELD.mcpTool.resultString])).toEqual([`contents of ${parent}`]);
		for (const row of steps) {
			expect(text(row.step_payload, [FIELD.step.metadata, FIELD.stepMetadata.sourceTrajectoryStepInfo, FIELD.sourceTrajectoryStepInfo.trajectoryId])).toEqual([child]);
		}
	});

	it("stops copying at a step that holds the source ID in a field the contract does not recognize", async () => {
		const native = store();
		const parent = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord("a"), replyRecord("b"), userRecord("c")] });
		const db = new DatabaseSync(path.join(native.conversations, `${parent}.db`));
		try {
			const row = db.prepare("SELECT step_payload FROM steps WHERE idx = 1").get()!;
			const unknownField = 999;
			db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1")
				.run(Buffer.concat([bytes(row.step_payload), new ProtoWriter().string(unknownField, parent).finish()]));
		} finally { db.close(); }
		expect((await native.inspectSource(parent)).copyLimit).toBe(1);
		await expect(native.materialize({ destinationId: randomUUID(), cwd: "/work",
			prefix: { sourceId: parent, boundary: { steps: 2, generators: 0, executors: 0 } }, records: [] }))
			.rejects.toMatchObject({ code: "history_unavailable" });
		expect(fs.readdirSync(native.conversations).filter((name) => name.includes("staging"))).toEqual([]);
	});

	it("gives a copied view of a file in the source's artifact directory its own copy, keeping the viewed content", async () => {
		const native = store();
		const parent = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord("q")] });
		const schema = path.join(native.directory, "brain", parent, "mcp", "pi-bridge", "pi_read.json");
		fs.mkdirSync(path.dirname(schema), { recursive: true });
		fs.writeFileSync(schema, "{\"name\":\"pi_read\"}");
		addViewFile(native, parent, 1, pathToFileURL(schema).href, `schema viewed from ${parent}`);
		expect((await native.inspectSource(parent)).copyLimit).toBe(2);

		const child = randomUUID();
		await native.materialize({ destinationId: child, cwd: "/work",
			prefix: { sourceId: parent, boundary: { steps: 2, generators: 0, executors: 0 } }, records: [] });
		const step = rows(native, child).steps[1]!.step_payload;
		const childSchema = path.join(native.directory, "brain", child, "mcp", "pi-bridge", "pi_read.json");
		expect(text(step, [FIELD.step.viewFile, FIELD.viewFile.absolutePathUri])).toEqual([pathToFileURL(childSchema).href]);
		expect(text(step, [FIELD.step.viewFile, FIELD.viewFile.content])).toEqual([`schema viewed from ${parent}`]);
		expect(fs.readFileSync(childSchema, "utf8")).toBe("{\"name\":\"pi_read\"}");
	});

	it("gives a copied file-backed result its own artifact and stops at one whose file is missing", async () => {
		const native = store();
		const parent = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord("q")] });
		const artifact = path.join(native.directory, "brain", parent, ".system_generated", "steps", "1", "output.txt");
		fs.mkdirSync(path.dirname(artifact), { recursive: true });
		fs.writeFileSync(artifact, "LARGE RESULT");
		addFileBackedResult(native, parent, 1, pathToFileURL(artifact).href);
		addFileBackedResult(native, parent, 2, pathToFileURL(path.join(native.directory, "brain", parent, "missing.txt")).href);
		expect((await native.inspectSource(parent)).copyLimit).toBe(2);

		const child = randomUUID();
		await native.materialize({ destinationId: child, cwd: "/work",
			prefix: { sourceId: parent, boundary: { steps: 2, generators: 0, executors: 0 } }, records: [] });
		fs.writeFileSync(artifact, "PARENT CHANGED LATER");
		const copiedUri = text(rows(native, child).steps[1]!.step_payload, [FIELD.step.mcpTool, FIELD.mcpTool.resultUri])[0]!;
		const childArtifact = path.join(native.directory, "brain", child, ".system_generated", "steps", "1", "output.txt");
		expect(copiedUri).toBe(pathToFileURL(childArtifact).href);
		expect(fs.readFileSync(childArtifact, "utf8")).toBe("LARGE RESULT");
	});

	it("copies a CLI trajectory whose native ID differs from its conversation ID", async () => {
		const native = store();
		const parent = randomUUID();
		const trajectory = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord(`Reference ${trajectory}`), replyRecord("a")] });
		const db = new DatabaseSync(path.join(native.conversations, `${parent}.db`));
		try {
			db.prepare("UPDATE trajectory_meta SET trajectory_id = ?").run(trajectory);
			const tree: FieldTree = { [FIELD.step.metadata]: { [FIELD.stepMetadata.sourceTrajectoryStepInfo]: { [FIELD.sourceTrajectoryStepInfo.trajectoryId]: true } } };
			for (const row of db.prepare("SELECT idx, step_payload FROM steps").all()) {
				const payload = rewriteFields(bytes(row.step_payload), tree, () => Buffer.from(trajectory));
				db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(payload, Number(row.idx));
			}
		} finally { db.close(); }
		expect((await native.inspectSource(parent)).copyLimit).toBe(2);
		const child = randomUUID();
		await native.materialize({ destinationId: child, cwd: "/work", prefix: { sourceId: parent, boundary: { steps: 2, generators: 0, executors: 0 } }, records: [] });
		const copied = rows(native, child);
		expect(copied.meta).toEqual([{ trajectory_id: child, cascade_id: child, trajectory_type: 4 }]);
		expect(text(copied.steps[0]!.step_payload, [FIELD.step.userInput, FIELD.userInput.userResponse])).toEqual([`Reference ${trajectory}`]);
		expect(text(copied.steps[0]!.step_payload, [FIELD.step.metadata, FIELD.stepMetadata.sourceTrajectoryStepInfo, FIELD.sourceTrajectoryStepInfo.trajectoryId])).toEqual([child]);
	});

	it("relocates the typed recipient of a CLI restart notice without losing the notice", async () => {
		const native = store();
		const parent = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord("q"), replyRecord("a")] });
		const db = new DatabaseSync(path.join(native.conversations, `${parent}.db`));
		const payload = new ProtoWriter().varint(FIELD.step.type, STEP_TYPE.systemMessage).varint(FIELD.step.status, 3)
			.bytes(FIELD.step.systemMessage, new ProtoWriter().string(FIELD.systemMessage.message, "The previous process stopped.")
				.bytes(FIELD.systemMessage.agentMessage, new ProtoWriter().string(FIELD.agentMessage.recipient, parent).finish()).finish()).finish();
		try { db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (2, ?, 3, ?)").run(STEP_TYPE.systemMessage, payload); } finally { db.close(); }
		expect((await native.inspectSource(parent)).copyLimit).toBe(3);
		const child = randomUUID();
		await native.materialize({ destinationId: child, cwd: "/work", prefix: { sourceId: parent, boundary: { steps: 3, generators: 0, executors: 0 } }, records: [] });
		const notice = rows(native, child).steps[2]!.step_payload;
		expect(text(notice, [FIELD.step.systemMessage, FIELD.systemMessage.agentMessage, FIELD.agentMessage.recipient])).toEqual([child]);
		expect(text(notice, [FIELD.step.systemMessage, FIELD.systemMessage.message])).toEqual(["The previous process stopped."]);
	});

	it("copies a generic CLI tool result through its temporary Gemini-home alias", async () => {
		const native = store();
		const parent = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord("q")] });
		const relative = "steps/1/output.txt";
		const artifact = path.join(native.directory, "brain", parent, relative);
		fs.mkdirSync(path.dirname(artifact), { recursive: true });
		fs.writeFileSync(artifact, "GENERIC_RESULT");
		const alias = path.join(os.tmpdir(), "pi-antigravity-home-expired", path.basename(native.directory), "brain", parent, relative);
		const payload = new ProtoWriter().varint(FIELD.step.type, STEP_TYPE.generic).varint(FIELD.step.status, 3)
			.bytes(FIELD.step.generic, new ProtoWriter().bytes(FIELD.generic.result, new ProtoWriter()
				.string(FIELD.genericResult.result, "GENERIC_RESULT").string(FIELD.genericResult.fullOutputUri, pathToFileURL(alias).href).finish()).finish()).finish();
		const db = new DatabaseSync(path.join(native.conversations, `${parent}.db`));
		try { db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, ?, 3, ?)").run(STEP_TYPE.generic, payload); } finally { db.close(); }
		expect((await native.inspectSource(parent)).copyLimit).toBe(2);
		const child = randomUUID();
		await native.materialize({ destinationId: child, cwd: "/work", prefix: { sourceId: parent, boundary: { steps: 2, generators: 0, executors: 0 } }, records: [] });
		const copied = path.join(native.directory, "brain", child, relative);
		expect(fs.readFileSync(copied, "utf8")).toBe("GENERIC_RESULT");
		expect(text(rows(native, child).steps[1]!.step_payload, [FIELD.step.generic, FIELD.generic.result, FIELD.genericResult.fullOutputUri])).toEqual([pathToFileURL(copied).href]);
	});

	it("relocates only selected uploads through expired home aliases, including both native path fields", async () => {
		const native = store();
		const parent = randomUUID();
		const child = randomUUID();
		const dir = path.join(native.directory, "brain", parent, ".user_uploaded");
		const home = path.join(os.tmpdir(), "pi-antigravity-home-expired");
		const alias = path.join(home, path.basename(native.directory), "brain", parent, ".user_uploaded");
		const source = path.join(alias, "clip.mp4");
		const later = path.join(alias, "later.wav");
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [
			userRecord(source), replyRecord("done"), userRecord("later"),
		] });
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "clip.mp4"), "clip bytes");
		fs.writeFileSync(path.join(dir, "later.wav"), "later bytes");
		const file = path.join(native.conversations, parent + ".db");
		const db = new DatabaseSync(file);
		try {
			const media = (name: string) => new ProtoWriter().string(5, name).string(25, name).finish();
			for (const [idx, name] of [[0, source], [2, later]] as const) {
				const step = bytes(db.prepare("SELECT step_payload FROM steps WHERE idx = ?").get(idx)?.step_payload);
				const edited = rewriteFields(step, { 19: true }, (_, value) =>
					Buffer.concat([value, new ProtoWriter().bytes(9, media(name)).finish()]));
				db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(edited, idx);
			}
			const message = new ProtoWriter().string(3, source).bytes(19, media(source)).finish();
			const chat = new ProtoWriter().bytes(2, message).finish();
			db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)").run(new ProtoWriter().bytes(1, chat).finish());
		} finally { db.close(); }
		const before = fileHash(file);
		expect(native.needsUploadRelocation(parent, home)).toBe(false);
		expect(native.needsUploadRelocation(parent, home + "-new")).toBe(true);
		expect((await native.inspectSource(parent)).copyLimit).toBe(3);
		await native.materialize({ destinationId: child, cwd: "/work",
			prefix: { sourceId: parent, boundary: { steps: 2, generators: 1, executors: 0 } }, records: [] });
		expect(fileHash(file)).toBe(before);
		const childDir = path.join(native.directory, "brain", child, ".user_uploaded");
		expect(fs.readdirSync(childDir)).toEqual(["clip.mp4"]);
		const target = path.join(childDir, "clip.mp4");
		const payload = rows(native, child).steps[0]!.step_payload;
		expect(text(payload, [19, 2])).toEqual([source]);
		const copy = new DatabaseSync(path.join(native.conversations, child + ".db"), { readOnly: true });
		try {
			const generation = copy.prepare("SELECT data FROM gen_metadata").get()?.data;
			expect(text(generation, [1, 2, 3])).toEqual([source]);
			for (const field of [5, 25]) {
				expect(text(payload, [19, 9, field])).toEqual([target]);
				expect(text(generation, [1, 2, 19, field])).toEqual([target]);
			}
		} finally { copy.close(); }
		fs.renameSync(path.join(dir, "clip.mp4"), path.join(dir, "moved.mp4"));
		expect(fs.readFileSync(target, "utf8")).toBe("clip bytes");
		expect(native.needsUploadRelocation(child, home)).toBe(false);
		expect(native.needsUploadRelocation(parent, home)).toBe(true);
		expect((await native.inspectSource(parent)).copyLimit).toBe(0);
		expect((await native.inspectSource(child)).copyLimit).toBe(2);
	});

	it("stops copies before the first subagent spawn, whose conversation the source shares", async () => {
		const native = store();
		const parent = randomUUID();
		await native.materialize({ destinationId: parent, cwd: "/work", prefix: undefined, records: [userRecord("a"), replyRecord("b"), userRecord("c")] });
		fs.mkdirSync(path.join(native.conversations, "subagents", parent), { recursive: true });
		fs.writeFileSync(path.join(native.conversations, "subagents", parent, "nested.json"), JSON.stringify({ spawnStepIndex: 1 }));
		expect((await native.inspectSource(parent)).copyLimit).toBe(1);
	});

	it("never replaces an existing destination", async () => {
		const native = store();
		const id = randomUUID();
		await native.materialize({ destinationId: id, cwd: "/work", prefix: undefined, records: [userRecord("original")] });
		const before = fileHash(path.join(native.conversations, `${id}.db`));
		await expect(native.materialize({ destinationId: id, cwd: "/work", prefix: undefined, records: [userRecord("other")] }))
			.rejects.toMatchObject({ code: "history_conflict" });
		expect(fileHash(path.join(native.conversations, `${id}.db`))).toBe(before);
	});

	it("rejects a source with gaps in its step indices", async () => {
		const native = store();
		const id = randomUUID();
		await native.materialize({ destinationId: id, cwd: "/work", prefix: undefined, records: [userRecord("a"), replyRecord("b")] });
		const db = new DatabaseSync(path.join(native.conversations, `${id}.db`));
		try { db.exec("DELETE FROM steps WHERE idx = 0"); } finally { db.close(); }
		expect(() => native.counts(id)).toThrow(/not contiguous/u);
	});
});

describe("protobuf wire rewriting", () => {
	it("rewrites one nested leaf and keeps every other field byte for byte", () => {
		const inner = new ProtoWriter().string(1, "source").varint(2, 7).string(3, "keep").finish();
		const message = Buffer.concat([new ProtoWriter().varint(1, 300).bytes(5, inner).string(9, "untouched").finish(), Buffer.from([0x75, 1, 2, 3, 4])]);
		const rewritten = rewriteFields(message, { 5: { 1: true } }, (_path, value) => Buffer.from(value).toString() === "source" ? Buffer.from("rewritten value") : undefined);
		const reader = protobuf.Reader.create(rewritten);
		const decoded: Array<[number, number | string | Buffer]> = [];
		let nestedBytes = Buffer.alloc(0);
		while (reader.pos < reader.len) {
			const tag = reader.uint32();
			const field = tag >>> 3;
			if (field === 1) decoded.push([1, reader.uint32()]);
			else if (field === 5) {
				nestedBytes = Buffer.from(reader.bytes());
				decoded.push([5, nestedBytes]);
			} else if (field === 9) decoded.push([9, reader.string()]);
			else { decoded.push([field, reader.fixed32()]); }
		}
		expect(decoded[0]).toEqual([1, 300]);
		expect(decoded[2]).toEqual([9, "untouched"]);
		expect(decoded[3]![0]).toBe(14);
		const nested = protobuf.Reader.create(nestedBytes);
		expect([nested.uint32(), nested.string(), nested.uint32(), nested.uint32(), nested.uint32(), nested.string()])
			.toEqual([10, "rewritten value", 16, 7, 26, "keep"]);
		expect(rewriteFields(message, { 5: { 1: true } }, () => undefined)).toBe(message);
	});
});

describe("native writer claims", () => {
	it("admits one writer, releases only its own claim and never reclaims an abandoned one by age", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-claims-"));
		roots.push(root);
		const first = new NativeWriterClaims(root);
		const second = new NativeWriterClaims(root);
		const id = randomUUID();
		const claim = first.acquire(id);
		expect(claim).toBeDefined();
		expect(second.acquire(id)).toBeUndefined();
		second.release({ nativeSessionId: id, nonce: "someone else" });
		expect(second.acquire(id)).toBeUndefined();
		const file = path.join(root, "pi-branching-claims", `${id}.json`);
		const old = new Date(Date.now() - 365 * 24 * 60 * 60_000);
		fs.utimesSync(file, old, old);
		expect(second.acquire(id)).toBeUndefined();
		first.release(claim!);
		expect(second.acquire(id)).toBeDefined();
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	});
});
