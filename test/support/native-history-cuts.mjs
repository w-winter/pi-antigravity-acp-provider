import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { appendHistory, createHistoryDb, orderCompletedParallelResults } from "./native-history-import.mjs";
import { encodeMessage, walkMessage } from "./native-history-wire.mjs";

export async function probeSignatureSanitization({ directory, schema, types, acp, request, save, assertions }) {
	const id = randomUUID();
	const dbPath = path.join(directory, `${id}.db`);
	const sentinel = "SYNTHETIC_UNTRUSTED_THOUGHT_SIGNATURE";
	const db = new DatabaseSync(dbPath);
	try {
		createHistoryDb(db, schema, types, id, directory);
		const planner = encodeMessage(types, ".gemini_coder.Step", {
			type: 15, status: 3, metadata: { source: 2 },
			planner_response: { response: "HISTORICAL_SIGNED_TEXT", modified_response: "HISTORICAL_SIGNED_TEXT",
				thinking_signature: Buffer.from(sentinel) },
		});
		db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (0, 15, 3, ?)").run(planner);
	} finally { db.close(); }
	const signaturePresent = () => {
		const stored = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const { step_payload } = stored.prepare("SELECT step_payload FROM steps WHERE idx = 0").get();
			return Buffer.from(step_payload).includes(sentinel);
		} finally { stored.close(); }
	};
	assert(signaturePresent());
	await acp("signature-sanitization", id, "session/load", "LIVE_AFTER_SIGNATURE_CHECK");
	assert(!signaturePresent());
	const prior = JSON.stringify(request("signature-sanitization"));
	assert(prior.includes("HISTORICAL_SIGNED_TEXT"));
	assert(!prior.includes(sentinel));
	save("signature-sanitization", { id, destinationSignatureRemoved: true, assistantTextRetained: true });
	assertions.push("Q4 ACP: destination restore strips a stored synthetic thought signature and retains assistant text");
}

export function verifyNativeCall({ directory, types, execution, contents, save }) {
	const meta = execution._meta;
	const id = meta["antigravity.google/conversation_id"];
	const token = meta.progressToken;
	assert.equal(meta["antigravity.google/root_conversation_id"], id);
	assert(token.startsWith(`${id}:`));
	const step = Number(token.slice(id.length + 1));
	assert(Number.isSafeInteger(step) && step >= 0);
	const db = new DatabaseSync(path.join(directory, `${id}.db`), { readOnly: true });
	const fields = new Map();
	try {
		const row = db.prepare("SELECT step_payload FROM steps WHERE idx = ?").get(step);
		assert(row);
		walkMessage(row.step_payload, types, ".gemini_coder.Step", (field, value) => {
			fields.set(field, Buffer.from(value).toString());
		});
	} finally { db.close(); }
	const nativeId = fields.get(".gemini_coder.Step.metadata.tool_call.id");
	assert(nativeId);
	assert.equal(fields.get(".gemini_coder.Step.mcp_tool.tool_call.id"), nativeId);
	const parts = contents.flatMap((entry) => entry.parts);
	assert(parts.some((part) => part.functionCall?.id === nativeId));
	assert(parts.some((part) => part.functionResponse?.id === nativeId));
	save(`native-call-correlation-${step}`, { fixtureInvocation: execution.id, conversation: id, step, nativeId });
	return nativeId;
}

export async function probeNativeParallel({ fixture, endpoint, turn, save, assertions, modelToolName }) {
	const id = randomUUID();
	await turn("native-parallel", id, "CREATE_ONLY", "RUN_IDENTICAL_PARALLEL_TOOL_CALLS");
	const history = endpoint.requests.filter(({ phase }) => phase === "native-parallel").at(-1).contents;
	const executions = endpoint.tools.filter(({ phase }) => phase === "native-parallel");
	assert.equal(executions.length, 2);
	const ids = executions.map((execution) => verifyNativeCall({ directory: fixture.directory, types: fixture.types, execution, contents: history, save }));
	assert.equal(new Set(ids).size, 2);
	const replies = history.flatMap((entry) => entry.parts).flatMap((part) => part.functionResponse ? [part.functionResponse] : []);
	for (const [index, id] of ids.entries()) {
		const step = executions[index]._meta.progressToken.split(":").at(-1);
		const reply = replies.find((entry) => entry.id === id);
		assert.equal(reply.name, modelToolName);
		assert(reply.response.output.includes(`NATIVE_RESULT_STEP_${step}`));
	}
	save("native-parallel-correlations", { ids, executions: executions.map(({ id, _meta }) => ({ id, progressToken: _meta.progressToken })) });
	assertions.push("Q4: two identical native calls correlate by trajectory and step to their distinct model results");
}

const snapshotTables = ["steps", "trajectory_meta", "trajectory_metadata_blob", "gen_metadata",
	"executor_metadata", "parent_references", "battle_mode_infos"];

export function nestedModelParts(contents) {
	const parts = contents.flatMap((entry) => entry.parts);
	const called = (name) => parts.some((part) => part.functionCall?.name === name || part.functionResponse?.name === name);
	if (parts.some((part) => part.text?.includes("NESTED_CHILD_REQUEST") && !part.text?.includes("NESTED_ROOT_REQUEST"))) {
		return [{ text: "NESTED_CHILD_REPLY" }];
	}
	if (!called("define_subagent")) return [{ functionCall: { name: "define_subagent", args: {
		name: "history_fixture", description: "Synthetic history fixture", system_prompt: "Return a fixed text marker. Take no action.",
		toolSummary: "Fixture definition", toolAction: "Defining fixture",
	} } }];
	if (!called("invoke_subagent")) return [{ functionCall: { name: "invoke_subagent", args: {
		Subagents: [{ TypeName: "history_fixture", Role: "Fixture Writer", Prompt: "NESTED_CHILD_REQUEST", Workspace: "inherit" }],
		toolSummary: "Fixture invocation", toolAction: "Invoking fixture",
	} } }];
	return [{ text: "NESTED_ROOT_REPLY" }];
}

export async function probeNested({ acp, acpDbRoot, endpoint, save, assertions, fixture, relocate }) {
	const filesBefore = new Set(fs.readdirSync(acpDbRoot));
	const parent = await acp("native-nested", undefined, "session/new", "NESTED_ROOT_REQUEST");
	const files = fs.readdirSync(acpDbRoot).filter((file) => file.endsWith(".db") && !filesBefore.has(file));
	const root = new DatabaseSync(path.join(acpDbRoot, `${parent}.db`), { readOnly: true });
	try {
		const steps = root.prepare("SELECT idx, step_type, status, has_subtrajectory FROM steps ORDER BY idx").all();
		const requests = endpoint.requests.filter(({ phase }) => phase === "native-nested");
		save("native-nested", { parent, files, steps, requests: requests.length });
		assert(requests.some(({ contents }) => JSON.stringify(contents).includes("NESTED_CHILD_REQUEST") &&
			!JSON.stringify(contents).includes("NESTED_ROOT_REQUEST")), "Q4: no nested inference reached the loopback model");
		const [metadata] = fs.readdirSync(path.join(acpDbRoot, "subagents", parent));
		const nested = JSON.parse(fs.readFileSync(path.join(acpDbRoot, "subagents", parent, metadata)));
		assert(files.includes(`${nested.conversationId}.db`));
		assert(steps.some(({ idx }) => idx === nested.spawnStepIndex));
		await acp("native-nested-reopen", parent, "session/resume", "NESTED_REOPEN_INPUT");
		const reopened = endpoint.requests.find(({ phase }) => phase === "native-nested-reopen");
		assert(JSON.stringify(reopened.contents).includes("NESTED_CHILD_REPLY"));
		assert.equal(endpoint.requests.filter(({ phase }) => phase === "native-nested-reopen").length, 1);
		save("nested-dependencies", { root: parent, nested: nested.conversationId, spawnStepIndex: nested.spawnStepIndex, metadata });
		await probeNestedFork({ acp, acpDbRoot, endpoint, save, fixture, relocate, parent, nested });
	} finally { root.close(); }
	assertions.push("Q4 ACP: a native nested turn has a separate database and sidecar; same-ID restore retains its result without rerunning the child");
	assertions.push("Q4 ACP: an independent root and nested database retain the nested result without launching another subagent");
}

async function probeNestedFork({ acp, acpDbRoot, endpoint, save, fixture, relocate, parent, nested }) {
	const before = nested.conversationId;
	const branch = randomUUID();
	const child = randomUUID().replaceAll("-", "");
	const identities = new Map([[parent, branch], [before, child]]);
	const originals = [...identities.keys()].map((id) => inspect(path.join(acpDbRoot, `${id}.db`)));
	for (const [from, to] of identities) {
		const source = new DatabaseSync(path.join(acpDbRoot, `${from}.db`), { readOnly: true });
		try { await backup(source, path.join(acpDbRoot, `${to}.db`)); }
		finally { source.close(); }
		relocate(from, to);
		rewriteNestedReferences(acpDbRoot, fixture.types, to, identities);
	}
	const metaDir = path.join(acpDbRoot, "subagents", branch);
	fs.mkdirSync(metaDir, { recursive: true });
	fs.writeFileSync(path.join(metaDir, `${child}.json`), JSON.stringify({ ...nested, conversationId: child }), { flag: "wx" });
	await acp("native-nested-fork", branch, "session/resume", "NESTED_FORK_INPUT");
	const requests = endpoint.requests.filter(({ phase }) => phase === "native-nested-fork");
	assert.equal(requests.length, 1);
	const parts = requests[0].contents.flatMap((entry) => entry.parts);
	const invocation = parts.find((part) => part.functionResponse?.name === "invoke_subagent");
	assert(invocation?.functionResponse.response.output.includes(child));
	assert(parts.some((part) => part.text?.includes("NESTED_CHILD_REPLY")));
	assert.deepEqual([...identities.keys()].map((id) => inspect(path.join(acpDbRoot, `${id}.db`))), originals);
	save("nested-fork", { root: branch, nested: child, sourceRoot: parent, sourceNested: before, unchangedSources: true });
}

function rewriteNestedReferences(directory, types, id, identities) {
	const identityPaths = new Set([
		".gemini_coder.Step.invoke_subagent.results.conversation_id",
		".gemini_coder.Step.system_message.agent_message.recipient",
		".gemini_coder.Step.system_message.agent_message.sender",
		".gemini_coder.Step.system_message.agent_message.source_metadata.tool.conversation_id",
		".exa.cortex_pb.CortexTrajectoryMetadata.parent_conversation_id",
		".exa.cortex_pb.CortexTrajectoryMetadata.root_conversation_id",
	]);
	const artifactPaths = new Set([
		".gemini_coder.Step.invoke_subagent.results.log_absolute_uri",
		".exa.cortex_pb.CortexTrajectoryMetadata.agent_script.config.agent_config.customization_discovery.agent_path",
		".exa.cortex_pb.CortexTrajectoryMetadata.static_config.agent_config.customization_discovery.agent_path",
	]);
	const brain = path.join(path.dirname(directory), "brain");
	const db = new DatabaseSync(path.join(directory, `${id}.db`));
	try {
		for (const [table, column, key, type] of [
			["steps", "step_payload", "idx", ".gemini_coder.Step"],
			["trajectory_metadata_blob", "data", "id", ".exa.cortex_pb.CortexTrajectoryMetadata"],
		]) {
			const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`);
			for (const row of db.prepare(`SELECT ${column} AS bytes, ${key} AS key FROM ${table}`).all()) {
				const rewritten = walkMessage(row.bytes, types, type, (field, bytes) => {
					const value = Buffer.from(bytes).toString();
					if (identityPaths.has(field) && identities.has(value)) return Buffer.from(identities.get(value));
					if (artifactPaths.has(field)) return copyNestedFile(value, brain, identities);
				});
				if (rewritten !== row.bytes) update.run(rewritten, row.key);
			}
		}
	} finally { db.close(); }
}

function copyNestedFile(uri, brain, identities) {
	const file = fileURLToPath(uri);
	const [owner, ...relative] = path.relative(brain, fs.realpathSync(file)).split(path.sep);
	assert(identities.has(owner) && relative.length > 0);
	const target = path.join(brain, identities.get(owner), ...relative);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	if (!fs.existsSync(target)) fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
	assert.deepEqual(fs.readFileSync(target), fs.readFileSync(file));
	return Buffer.from(pathToFileURL(target).href);
}

function inspect(file) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return Object.fromEntries(snapshotTables.map((table) => {
			const rows = db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
			const hashes = rows.map((row) => createHash("sha256").update(JSON.stringify(row)).digest("hex"));
			return [table, hashes];
		}));
	} finally { db.close(); }
}

export async function probeLaterCut({ directory, parent, turn, request, relocate, save, assertions, toolExecutions }) {
	const checkpointPath = path.join(directory, "selected-checkpoint.db");
	const original = inspect(checkpointPath);
	const later = inspect(path.join(directory, `${parent}.db`));
	const changed = snapshotTables.flatMap((table) => original[table].flatMap((hash, index) =>
		hash === later[table][index] ? [] : [{ table, index, before: hash, after: later[table][index] }]));
	save("later-cut-boundary", { original, later, changed });
	assert(later.steps.length > original.steps.length);
	assert.deepEqual(later.steps.slice(0, original.steps.length), original.steps, "The test requires unchanged selected steps");
	assert(changed.some(({ table }) => table === "gen_metadata"), "The test must exercise in-place generator metadata changes");

	const id = randomUUID();
	const checkpoint = new DatabaseSync(checkpointPath, { readOnly: true });
	try { await backup(checkpoint, path.join(directory, `${id}.db`)); }
	finally { checkpoint.close(); }
	relocate(id);
	const executions = toolExecutions();
	await turn("later-cut", id, "RESUME", "NEW_AFTER_LATER_CUT");
	const contents = request("later-cut");
	assert.deepEqual(contents.slice(0, -1), request("resume-parent").slice(0, -1));
	assert.match(contents.at(-1).parts[0].text, /NEW_AFTER_LATER_CUT/u);
	assert.equal(toolExecutions(), executions);
	assert.deepEqual(inspect(path.join(directory, `${parent}.db`)), later);
	assertions.push("Q4 direct harness: later turns changed existing generator metadata; the retained checkpoint restores the selected prefix without replay");

	const candidate = randomUUID();
	const source = new DatabaseSync(path.join(directory, `${parent}.db`), { readOnly: true });
	const destination = path.join(directory, `${candidate}.db`);
	try { await backup(source, destination); }
	finally { source.close(); }
	const cut = new DatabaseSync(destination);
	try {
		for (const table of ["steps", "gen_metadata", "executor_metadata"]) {
			assert.deepEqual(cut.prepare(`SELECT idx FROM ${table} ORDER BY idx`).all().map(({ idx }) => idx),
				later[table].map((_, idx) => idx), "Fixture must have contiguous index spaces");
			cut.prepare(`DELETE FROM ${table} WHERE idx >= ?`).run(original[table].length);
		}
	} finally { cut.close(); }
	relocate(candidate);
	await turn("later-cut-current-rows", candidate, "RESUME", "LIVE_AFTER_CURRENT_ROWS_CUT");
	const rebuilt = request("later-cut-current-rows");
	assert.deepEqual(rebuilt.slice(0, -1), contents.slice(0, -1));
	assert.equal(toolExecutions(), executions);
	assert.deepEqual(inspect(path.join(directory, `${parent}.db`)), later);
	save("later-cut-comparison", { candidate, retainedCheckpoint: id, identicalPriorContents: true, changed });
	assertions.push("Q4: in this fixture, truncating the later snapshot at separately verified index boundaries retains the same model history despite generator metadata mutation");
}

export async function probeCompaction({ directory, turn, request, save, assertions, relocate }) {
	const id = randomUUID();
	const config = { tokenThreshold: 8192, checkpointIntervalTokens: 256, useModelReportedTokenCount: true };
	await turn("compaction-seed", id, "CREATE_ONLY", "EARLIER_NATIVE_CONTENT ".repeat(64), config);
	await turn("compaction-next", id, "RESUME", "CONTINUE_AFTER_COMPACTION_TRIGGER ".repeat(64), config);
	const db = new DatabaseSync(path.join(directory, `${id}.db`), { readOnly: true });
	try {
		const steps = db.prepare("SELECT idx, step_type, status FROM steps ORDER BY idx").all();
		const checkpoint = steps.find(({ step_type }) => step_type === 23);
		assert(checkpoint, "Q4: fixture did not produce a native checkpoint");
		assert.equal(checkpoint.status, 3);
		const summary = request("compaction-next").slice(0, -1);
		assert.match(summary[0].parts[0].text, /Resuming from a compaction/u);
		save("native-compaction", { id, steps, summary });
		for (const [phase, boundary] of [["before-native-compaction", checkpoint.idx], ["after-native-compaction", checkpoint.idx + 1]]) {
			const child = randomUUID();
			const file = path.join(directory, `${child}.db`);
			await backup(db, file);
			const cut = new DatabaseSync(file);
			try {
				cut.prepare("DELETE FROM steps WHERE idx >= ?").run(boundary);
				// The fixture has one original execution followed by one discarded future.
				cut.exec("DELETE FROM executor_metadata WHERE idx >= 1");
				if (phase === "before-native-compaction") cut.exec("DELETE FROM gen_metadata WHERE idx >= 1");
			} finally { cut.close(); }
			relocate(id, child);
			await turn(phase, child, "RESUME", "NEW_CHILD_INPUT", { tokenThreshold: 65_536 });
			const prior = request(phase).slice(0, -1);
			assert(!JSON.stringify(prior).includes("CONTINUE_AFTER_COMPACTION_TRIGGER"));
			if (phase === "after-native-compaction") assert.deepEqual(prior, summary);
			else {
				assert.match(prior[0].parts[0].text, /EARLIER_NATIVE_CONTENT/u);
				assert.equal(prior[1].parts[0].text, "REPLY_COMPACTION-SEED");
				assert(!JSON.stringify(prior).includes("Resuming from a compaction"));
			}
		}
	} finally { db.close(); }
	assertions.push("Q4: cuts before and after a native compaction checkpoint restore the original history and the summary respectively");
}

export async function probeSteeredBatch({ directory, schema, types, turn, request, save, tool, toolExecutions, assertions }) {
	const callId = randomUUID();
	const text = (value) => [{ type: "text", text: value }];
	const selected = [
		{ role: "user", content: text("BEFORE_BATCH") },
		{ role: "assistant", content: [{ type: "toolCall", id: callId, name: tool.name, arguments: {} }] },
		{ role: "user", content: text("STEER_BETWEEN_CALL_AND_RESULT") },
		{ role: "toolResult", toolCallId: callId, toolName: tool.name, outcome: "done", content: text("RESULT_AFTER_STEER") },
	];
	const executions = toolExecutions();
	const inspectLayout = async (phase, history) => {
		const id = randomUUID();
		const db = new DatabaseSync(path.join(directory, `${id}.db`));
		try {
			createHistoryDb(db, schema, types, id, directory);
			appendHistory(db, types, id, history, tool);
		} finally { db.close(); }
		await turn(phase, id, "RESUME", "LIVE_AFTER_STEER");
		const parts = request(phase).flatMap((entry) => entry.parts);
		save(phase, { selected: history, parts });
		return {
			call: parts.findIndex((part) => part.functionCall?.id === callId),
			steer: parts.findIndex((part) => part.text?.includes("STEER_BETWEEN_CALL_AND_RESULT")),
			result: parts.findIndex((part) => part.functionResponse?.id === callId &&
				part.functionResponse.response.output === "RESULT_AFTER_STEER"),
		};
	};
	const imported = orderCompletedParallelResults(selected);
	assert.deepEqual(imported, [selected[0], selected[1], selected[3], selected[2]]);
	assert.equal(selected[2].role, "user");
	const control = await inspectLayout("steered-batch", imported);
	assert.equal(toolExecutions(), executions);
	assert(control.call >= 0 && control.result > control.call && control.steer > control.result);
	assertions.push("Q4: import places steering after its completed tool batch and retains the original content and pairing");
}

export async function probeUserMediaOrder({ acp, request, imageBlock, probeImport, save, assertions, ...context }) {
	const blocks = [{ type: "text", text: "BEFORE_INLINE_IMAGE" }, imageBlock, { type: "text", text: "AFTER_INLINE_IMAGE" }];
	await acp("native-media-order", undefined, "session/new", blocks);
	const native = request("native-media-order");
	const imported = await probeImport({ ...context, acp, request, save }, "import-media-order", [{ role: "user", content: blocks }]);
	const split = await probeImport({ ...context, acp, request, save }, "import-media-order-split", blocks.map((block) => ({ role: "user", content: [block] })));
	const describe = (contents) => contents.flatMap(({ parts }) => parts).flatMap((part) => {
		if (part.inlineData?.data === imageBlock.data) return ["image"];
		return part.text?.match(/(?:BEFORE|AFTER)_INLINE_IMAGE/gu) ?? [];
	});
	const observed = { native: describe(native), imported: describe(imported), split: describe(split), splitUserRecords: split.filter(({ role }) => role === "user").length - 1 };
	save("user-media-order", { selected: blocks.map(({ type }) => type), ...observed });
	assert.deepEqual(observed.native, ["BEFORE_INLINE_IMAGE", "AFTER_INLINE_IMAGE", "image"]);
	assert.deepEqual(observed.imported, observed.native);
	assert.equal(imported.length, 2, "Expected one historical user record and one live input");
	assert.equal(imported[0].role, "user");
	assertions.push("Q4: imported user text and image bytes match native ACP order in one historical record");
}

export async function probeInvalidCut({ acp, request, probeImport, save, assertions, endpoint, ...context }) {
	const callId = randomUUID();
	const toolCount = endpoint.tools.length;
	const selected = [
		{ role: "user", content: [{ type: "text", text: "BEFORE_INVALID_CUT" }] },
		{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "pi_probe", arguments: { marker: "INVALID_CUT" } }] },
	];
	const contents = await probeImport({ ...context, acp, request, save }, "invalid-cut", selected);
	const parts = contents.flatMap((entry) => entry.parts);
	assert.match(parts[0].text, /BEFORE_INVALID_CUT/u);
	assert.match(parts.at(-1).text, /LIVE_AFTER_SELECTION/u);
	assert(!parts.some((part) => part.functionCall?.id === callId || part.functionResponse?.id === callId));
	assert.equal(endpoint.tools.length, toolCount);
	save("invalid-cut-observation", { callId, parts, outcome: "selected-call-omitted" });
	assertions.push("Q5 ACP: a cut with no result closure reaches inference but silently omits the selected call; require a verified closure before publishing");
}

export async function probeResultMediaOrder({ acp, request, probeImport, save, assertions, imageBlock, endpoint, ...context }) {
	const callId = randomUUID();
	const executions = endpoint.tools.length;
	const selected = [
		{ role: "user", content: [{ type: "text", text: "BEFORE_RESULT_MEDIA" }] },
		{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "pi_probe", arguments: {} }] },
		{ role: "toolResult", toolCallId: callId, toolName: "pi_probe", outcome: "done", content: [
			{ type: "text", text: "RESULT_BEFORE_IMAGE" }, imageBlock, { type: "text", text: "RESULT_AFTER_IMAGE" },
		] },
	];
	const contents = await probeImport({ ...context, acp, request, save }, "result-media-order", selected);
	const reply = contents.flatMap(({ parts }) => parts).find((part) => part.functionResponse?.id === callId)?.functionResponse;
	assert(reply);
	assert.equal(reply.response.output, "RESULT_BEFORE_IMAGE\nRESULT_AFTER_IMAGE");
	assert.deepEqual(reply.parts.map((part) => part.inlineData), [{ data: imageBlock.data, mimeType: imageBlock.mimeType }]);
	assert.equal(endpoint.tools.length, executions);
	await acp("native-result-media", undefined, "session/new", "MAKE_RESULT_MEDIA_CONTROL");
	assert.equal(endpoint.tools.length, executions + 1);
	const control = endpoint.requests.filter(({ phase }) => phase === "native-result-media").at(-1);
	const nativeReply = control.contents.flatMap(({ parts }) => parts)
		.find((part) => part.functionResponse?.response.output?.includes("RESULT_BEFORE_IMAGE"))?.functionResponse;
	save("result-media-order", { selected, reply, nativeReply });
	assert(nativeReply);
	assert.deepEqual(reply.parts, nativeReply.parts);
	assertions.push("Q4: imported MCP result retains both text segments, exact image bytes and the original call ID in one Gemini response");
}

export async function probeOrphanResult({ acp, acpDbRoot, fixture, schema, request, endpoint, save, assertions, imageBlock }) {
	const id = randomUUID();
	const toolCallId = randomUUID();
	const selected = { role: "toolResult", toolCallId, toolName: "pi_probe", content: [
		{ type: "text", text: "ORPHAN_RESULT_BODY" }, imageBlock,
	] };
	const annotation = `[Pi historical result from ${selected.toolName}, call ${toolCallId}; no call in the selected history]\nORPHAN_RESULT_BODY`;
	const db = new DatabaseSync(path.join(acpDbRoot, `${id}.db`));
	try {
		createHistoryDb(db, schema, fixture.types, id, fixture.workspace);
		appendHistory(db, fixture.types, id, [{ role: "user", content: [{ type: "text", text: "BEFORE_ORPHAN_RESULT" }] }], {});
		const payload = encodeMessage(fixture.types, ".gemini_coder.Step", {
			type: 15, status: 3, metadata: { source: 2 },
			planner_response: {
				response: annotation, modified_response: annotation,
				media: [{ mime_type: imageBlock.mimeType, inline_data: Buffer.from(imageBlock.data, "base64") }],
			},
		});
		db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, 15, 3, ?)").run(payload);
	} finally { db.close(); }
	const executions = endpoint.tools.length;
	await acp("orphan-result", id, "session/load", "LIVE_AFTER_ORPHAN");
	const contents = request("orphan-result");
	const parts = contents.flatMap((entry) => entry.parts);
	save("orphan-result", { selected, contents });
	assert(parts.some((part) => part.text === annotation));
	assert(!parts.some((part) => part.functionCall || part.functionResponse));
	assert.equal(endpoint.tools.length, executions);
	assert(parts.some((part) => part.inlineData?.data === imageBlock.data && part.inlineData.mimeType === imageBlock.mimeType),
		"Q4: inert orphan-result representation retained its annotation but lost the selected image");
	assertions.push("Q4: attributed orphan result retains its content and media without fabricating or running a tool call");
}
