import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import protobuf from "protobufjs";
import WebSocket from "ws";
import { encodeMessage, readDescriptors, walkMessage } from "../test/support/native-history-wire.mjs";
import { appendHistory, createHistoryDb, orderCompletedParallelResults } from "../test/support/native-history-import.mjs";
import { probeCompaction, probeInvalidCut, probeLaterCut, probeNativeParallel, probeNested, probeOrphanResult, probeResultMediaOrder, probeSignatureSanitization, probeSteeredBatch, probeUserMediaOrder, verifyNativeCall } from "../test/support/native-history-cuts.mjs";
import { serve } from "../test/support/native-history-endpoint.mjs";
import { probeProductionPath } from "../test/support/native-history-production.mjs";

// SHA-256 of each runtime's executables, extracted from the signed darwin-arm64 archive Google publishes.
const pinnedBinaries = {
	"1.5.0": {
		"agy_acp_server.par": "bbb138a7ff32982e231af325e3176b252174f4c59e4fee7159c0e364ad5f9613",
		localharness_external: "4eddc5c77a0bb275372fb548a9011a1acc70828a4a72412f2da0733c90db30fe",
	},
	"1.5.2": {
		"agy_acp_server.par": "4cea3c96875a4bb66a1c136d972b5cfdc5f7c91579ff7b9cbfc158a4358270bc",
		localharness_external: "31ec5f444b8c849ddb14da1c0893a87dddab60f1d5e282b79db36dc41b2521ab",
	},
};
const timeoutMs = 30_000;
const toolName = "pi_probe";
const modelToolName = "mcp_pi-bridge_pi_probe";
const toolResult = "QUALIFICATION_TOOL_RESULT";
const artifactResult = "RETAINED_ARTIFACT_CONTENT\n".repeat(512);
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1cAAAAASUVORK5CYII=";
const textBlock = (text) => ({ type: "text", text });
const imageBlock = { type: "image", mimeType: "image/png", data: png };
const wire = protobuf.parse(`
	syntax = "proto3";
	message InputConfig { string storageDirectory = 1; string bindAddress = 3; }
	message OutputConfig { uint32 port = 1; string apiKey = 2; }
`).root;
const inputType = wire.lookupType("InputConfig");
const outputType = wire.lookupType("OutputConfig");
const hash = (input) => createHash("sha256").update(input).digest("hex");
const nativeBlobs = [
	["steps", "idx", "step_payload", ".gemini_coder.Step"],
	["steps", "idx", "metadata", ".exa.cortex_pb.CortexStepMetadata"],
	["steps", "idx", "error_details", ".exa.cortex_pb.CortexErrorDetails"],
	["steps", "idx", "permissions", ".exa.cortex_pb.TrajectoryPermissions"],
	["steps", "idx", "task_details", ".gemini_coder.TaskDetails"],
	["gen_metadata", "idx", "data", ".exa.cortex_pb.CortexStepGeneratorMetadata"],
	["executor_metadata", "idx", "data", ".exa.cortex_pb.ExecutorMetadata"],
	["trajectory_metadata_blob", "id", "data", ".exa.cortex_pb.CortexTrajectoryMetadata"],
	["parent_references", "idx", "data", ".exa.cortex_pb.CortexTrajectoryReference"],
	["battle_mode_infos", "idx", "data", ".exa.cortex_pb.BattleModeInfo"],
];
const stepSourceFields = [
	".gemini_coder.Step.metadata.source_trajectory_step_info",
	".exa.cortex_pb.CortexStepMetadata.source_trajectory_step_info",
];
const relocatedIdentityFields = new Set([
	...stepSourceFields.flatMap((prefix) => [`${prefix}.trajectory_id`, `${prefix}.cascade_id`]),
	".exa.cortex_pb.CortexTrajectoryMetadata.root_conversation_id",
]);

function prepare() {
	assert.equal(`${process.platform}/${process.arch}`, "darwin/arm64");
	const output = process.env.PI_ANTIGRAVITY_NATIVE_ARTIFACTS;
	assert(path.isAbsolute(output ?? ""), "Set PI_ANTIGRAVITY_NATIVE_ARTIFACTS to an existing absolute output directory");
	const schemaRoot = process.env.PI_ANTIGRAVITY_NATIVE_SCHEMA_DIR ??
		path.join(os.userInfo().homedir, "antigravity-acp-context/runtime/1.5.0");
	// The descriptor export names the runtime version; its executables must match that version's pins.
	const { version, types, schemas } = readDescriptors(schemaRoot);
	const binaries = pinnedBinaries[version];
	assert(binaries, `No pinned executables for Antigravity ACP ${String(version)}`);
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(output), `native-history-${version}-`));
	const bin = fs.realpathSync(process.env.PI_ANTIGRAVITY_NATIVE_BIN_DIR ?? path.join(os.userInfo().homedir, ".local/opt/agy-acp/current"));
	for (const [name, digest] of Object.entries(binaries)) {
		assert.equal(hash(fs.readFileSync(path.join(bin, name))), digest, name);
	}
	const workspace = path.join(directory, "workspace");
	fs.mkdirSync(workspace);
	const syntheticHome = path.join(directory, "home");
	fs.mkdirSync(syntheticHome);
	const profile = `(version 1)(allow default)(deny network*)
		(allow network-outbound (remote ip "localhost:*"))
		(allow network-inbound (local ip "localhost:*"))
		(allow network-bind (local ip "localhost:*"))
		(deny file-read* (subpath ${JSON.stringify(os.userInfo().homedir)}))
		(allow file-read-metadata)
		(allow file-read* ${Object.keys(binaries).map((name) => `(literal ${JSON.stringify(path.join(bin, name))})`).join(" ")})
		(allow file-read* (subpath ${JSON.stringify(directory)}))
		(deny file-write*)
		(allow file-write* (subpath ${JSON.stringify(directory)}))
		(allow file-write* (literal "/dev/null"))`;
	return { version, binaries, directory, bin, workspace, syntheticHome, profile, types, schemas };
}

function census(db, types, id) {
	const hits = db.prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta").all();
	const fields = new Map();
	for (const [table, key, column, type] of nativeBlobs) {
		for (const row of db.prepare(`SELECT ${key} AS row_id, ${column} AS bytes FROM ${table} WHERE ${column} IS NOT NULL`).all()) {
			walkMessage(row.bytes, types, type, (field, bytes) => {
				if (!Buffer.from(bytes).includes(id)) return;
				const location = `${table}.${column}:${field}`;
				const rows = fields.get(location) ?? [];
				rows.push(row.row_id);
				fields.set(location, rows);
			});
		}
	}
	return { trajectoryMeta: hits, descriptorPaths: Object.fromEntries(fields) };
}

class InvalidIdentityError extends Error {}

function watchStderr(child, chunks, pattern, ErrorType = Error) {
	return new Promise((_, reject) => {
		child.stderr.on("data", () => {
			const match = pattern.exec(Buffer.concat(chunks).toString());
			if (match) reject(new ErrorType(match[0]));
		});
	});
}

const cascadeMismatch = /failed to send input to trajectory: cascade ID mismatch[^\r\n]+/u;

async function directTurn(fixture, endpoint, writeEvent, { phase, id, mode, message, initialTrajectory, compactionConfig }) {
	const { directory, bin, profile, workspace, syntheticHome } = fixture;
	const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, path.join(bin, "localharness_external")], {
		cwd: workspace, env: { HOME: syntheticHome, TMPDIR: directory, PATH: "/usr/bin:/bin" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
	const stderr = [];
	child.stderr.on("data", (chunk) => stderr.push(chunk));
	child.stdin.on("error", () => {});
	const signal = AbortSignal.timeout(timeoutMs);
	let socket;
	try {
		const started = new Promise((resolve, reject) => {
			let bytes = Buffer.alloc(0);
			child.stdout.on("data", function readFrame(chunk) {
				bytes = Buffer.concat([bytes, chunk]);
				if (bytes.length < 4 || bytes.length < 4 + bytes.readUInt32LE()) return;
				child.stdout.off("data", readFrame);
				try { resolve(outputType.decode(bytes.subarray(4, 4 + bytes.readUInt32LE()))); }
				catch (error) { reject(error); }
			});
			child.once("error", reject);
			void closed.then((status) => reject(new Error(`Harness closed before startup: ${JSON.stringify(status)}`)));
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
		const config = inputType.encode({ storageDirectory: directory, bindAddress: "127.0.0.1" }).finish();
		const size = Buffer.alloc(4);
		size.writeUInt32LE(config.length);
		child.stdin.write(Buffer.concat([size, config]));
		const { port, apiKey } = await started;
		socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { "x-goog-api-key": apiKey }, handshakeTimeout: timeoutMs });
		socket.on("error", () => {});
		await once(socket, "open", { signal });
		const initFailure = watchStderr(child, stderr, /Failed to create agent: [^\r\n]+/u);
		const initialized = Promise.race([once(socket, "message", { signal }), initFailure]);
		socket.send(JSON.stringify({ config: {
			cascadeId: id, agentBehavior: "AGENT_BEHAVIOR_INTERACTIVE", sessionContinuationMode: mode,
			initialTrajectory,
			compactionConfig,
			appDataDir: directory, workspaces: [{ filesystemWorkspace: { directory: workspace } }], harnessSideTools: {},
			mcpServers: [{ name: "pi-bridge", forceAllToolsEager: true, http: { url: `http://127.0.0.1:${endpoint.port}/mcp?phase=${phase}` } }],
			models: [{ name: "gemini-3.8-flash", types: ["MODEL_TYPE_TEXT"], geminiApiEndpoint: {
				baseUrl: `http://127.0.0.1:${endpoint.port}/model/${phase}`, apiKey: "synthetic-loopback",
			} }],
		} }));
		const init = JSON.parse(String((await initialized)[0]));
		assert.equal(init.initializeConversationResponse?.cascadeId, id, JSON.stringify(init));
		writeEvent("lifecycle", { phase, id, state: "initialized" });
		const completed = new Promise((resolve, reject) => {
			socket.on("message", (data) => {
				try {
					const update = JSON.parse(String(data)).trajectoryStateUpdate;
					if (update?.error) reject(new Error(update.error));
					if (update?.state === "STATE_FULLY_IDLE") resolve();
				} catch (error) { reject(error); }
			});
			socket.once("close", () => reject(new Error("Harness socket closed before idle")));
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
		const idle = phase === "invalid-identity"
			? Promise.race([completed, watchStderr(child, stderr, cascadeMismatch, InvalidIdentityError)])
			: completed;
		socket.send(JSON.stringify({ userInput: { parts: [{ text: message }] } }));
		await idle;
		assert.deepEqual(endpoint.failures, []);
		assert(endpoint.requests.some((request) => request.phase === phase), `${phase} reached idle without inference`);
		writeEvent("lifecycle", { phase, id, state: "idle-after-inference" });
	} finally {
		socket?.terminate();
		child.kill("SIGKILL");
		const status = await closed;
		writeEvent("lifecycle", { phase, id, state: "exited", ...status });
		fs.writeFileSync(path.join(directory, `${phase}.stderr.log`), Buffer.concat(stderr));
	}
}

async function acpTurn(fixture, endpoint, writeEvent, { phase, id, operation, message, duringPrompt, destination }) {
	const { directory, bin, profile, workspace, syntheticHome } = fixture;
	const sandbox = "/usr/bin/sandbox-exec";
	const launch = ["-p", profile, path.join(bin, "agy_acp_server.par")];
	const supervise = phase === "cancel-writer";
	const supervisor = fileURLToPath(new URL("../src/acp/supervisor.mjs", import.meta.url));
	const child = spawn(supervise ? process.execPath : sandbox, supervise ? [supervisor, "--command", sandbox, ...launch] : launch, {
		cwd: workspace, detached: true,
		env: {
			HOME: syntheticHome, GEMINI_HOME: path.join(syntheticHome, ".gemini"), TMPDIR: directory, PATH: "/usr/bin:/bin",
			AGY_ACP_ENABLE_GATEWAY_AUTH: "1",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const stderr = [];
	child.stderr.on("data", (chunk) => stderr.push(chunk));
	const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
	const exited = new Promise((_, reject) => child.once("error", reject));
	const signal = AbortSignal.timeout(timeoutMs);
	const aborted = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	const lost = Promise.race([aborted, exited, closed.then((status) => {
		throw new Error(`ACP fixture process closed: ${JSON.stringify(status)}`);
	})]);
	try {
		const conn = client({ name: "native-history-qualification" })
			.onNotification(methods.client.session.update, ({ params }) => writeEvent("acp-updates", { phase, ...params }))
			.onRequest(methods.client.session.requestPermission, ({ params }) => {
				const { toolCall, options } = params;
				const mcp = toolCall._meta?.mcp;
				const nested = phase === "native-nested" && toolCall.title === "Run invoke_subagent?" &&
					JSON.stringify(toolCall.rawInput) === '{"Subagents":[{"Prompt":"NESTED_CHILD_REQUEST","Role":"Fixture Writer","TypeName":"history_fixture","Workspace":"inherit"}]}';
				assert(nested || (["acp-create", "native-interleaved", "artifact-create", "native-result-media", "prod-parent"].includes(phase) && mcp?.server === "pi-bridge" && mcp?.tool === toolName),
					"An unexpected tool requested permission");
				const allowOnce = options.find((option) => option.kind === "allow_once");
				assert(allowOnce, "The fixture tool must support a one-time permission");
				return { outcome: { outcome: "selected", optionId: allowOnce.optionId } };
			})
			.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
		const request = (method, params) => Promise.race([conn.agent.request(method, params), lost]);
		const initialized = await request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: { auth: { _meta: { gateway: true } } },
		});
		assert(initialized.authMethods.some(({ id }) => id === "gateway"), JSON.stringify(initialized.authMethods));
		await request(methods.agent.authenticate, {
			methodId: "gateway", _meta: { gateway: { baseUrl: `http://127.0.0.1:${endpoint.port}/model/${phase}` } },
		});
		const antigravity = { eagerMcpServers: ["pi-bridge"] };
		if (phase === "artifact-create") antigravity.mcpMaxOutputBytes = 512;
		const params = {
			cwd: destination?.cwd ?? workspace,
			mcpServers: [{ name: "pi-bridge", type: "http", url: `http://127.0.0.1:${endpoint.port}/mcp?phase=${phase}`, headers: [] }],
			_meta: { antigravity },
		};
		const session = await request(operation, id ? { ...params, sessionId: id } : params);
		const sessionId = id ?? session.sessionId;
		assert.match(sessionId, /^[a-f0-9-]{36}$/u);
		if (destination) await confirmDestination(request, session, sessionId, destination, writeEvent);
		writeEvent("lifecycle", { phase, id: sessionId, state: "acp-ready", operation });
		const prompt = request(methods.agent.session.prompt, { sessionId,
			prompt: Array.isArray(message) ? message : [{ type: "text", text: message }] });
		if (duringPrompt) {
			void prompt.catch(() => {});
			await duringPrompt(sessionId, () => conn.agent.notify(methods.agent.session.cancel, { sessionId }));
			return sessionId;
		}
		const result = phase === "acp-invalid-identity"
			? await Promise.race([prompt, watchStderr(child, stderr, cascadeMismatch, InvalidIdentityError)])
			: await prompt;
		assert.equal(result.stopReason, "end_turn");
		assert(endpoint.requests.some((entry) => entry.phase === phase), `${phase} completed without inference`);
		assert.deepEqual(endpoint.failures, []);
		return sessionId;
	} finally {
		await stopFixtureAcp({ child, supervise, closed, writeEvent, phase, id, directory, stderr });
	}
}

async function confirmDestination(request, session, sessionId, destination, writeEvent) {
	let configOptions = session.configOptions;
	for (const [category, value] of [["mode", destination.mode], ["model", destination.model]]) {
		const configId = configOptions.find((option) => option.category === category)?.id;
		assert(configId, `Missing ACP selector: ${category}`);
		const updated = await request(methods.agent.session.setConfigOption, { sessionId, configId, value });
		configOptions = updated.configOptions;
		assert.equal(configOptions.find((option) => option.id === configId)?.currentValue, value);
	}
	writeEvent("lifecycle", { id: sessionId, state: "destination-configured", ...destination });
}

async function stopFixtureAcp({ child, supervise, closed, writeEvent, phase, id, directory, stderr }) {
	const group = supervise && child.pid ? supervisedGroup(child.pid) : child.pid;
	const writers = supervise && group ? processGroup(group) : [];
	if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
		process.kill(-child.pid, supervise ? "SIGTERM" : "SIGKILL");
	}
	const status = await closed;
	const remaining = supervise && group ? processGroup(group) : [];
	if (remaining.length > 0) killFixtureGroup(group);
	writeEvent("lifecycle", { phase, id, state: "acp-exited", ...status, writers, remaining });
	fs.writeFileSync(path.join(directory, `${phase}.stderr.log`), Buffer.concat(stderr));
	if (supervise) {
		assert(writers.some((writer) => writer.command.includes("localharness_external")), "No live native writer observed before termination");
		assert.deepEqual(remaining, []);
	}
}

function killFixtureGroup(group) {
	try { process.kill(-group, "SIGKILL"); }
	catch (error) { if (error.code !== "ESRCH") throw error; }
}

function supervisedGroup(supervisor) {
	const rows = execFileSync("/bin/ps", ["-axo", "ppid=,pgid="], { encoding: "utf8" });
	for (const row of rows.trim().split("\n")) {
		const [parent, group] = row.trim().split(/\s+/u).map(Number);
		if (parent === supervisor) return group;
	}
	return undefined;
}

function processGroup(group) {
	return execFileSync("/bin/ps", ["-axo", "pid=,pgid=,stat=,comm="], { encoding: "utf8" }).split("\n")
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
			return match && Number(match[2]) === group && !match[3].startsWith("Z")
				? [{ pid: Number(match[1]), command: match[4] }] : [];
		});
}
function openDb(directory, id, readOnly) {
	return new DatabaseSync(path.join(directory, `${id}.db`), { readOnly });
}

function relocateFixture(directory, types, parent, child) {
	const db = openDb(directory, child, false);
	const from = Buffer.from(parent);
	const to = Buffer.from(child);
	try {
		db.exec("BEGIN");
		assert.equal(db.prepare("UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ? WHERE trajectory_id = ? AND cascade_id = ?")
			.run(child, child, parent, parent).changes, 1);
		for (const [table, key, column, type] of nativeBlobs) {
			const rows = db.prepare(`SELECT ${key} AS row_id, ${column} AS bytes FROM ${table} WHERE ${column} IS NOT NULL`).all();
			const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`);
			for (const { row_id, bytes } of rows) {
				const relocated = walkMessage(bytes, types, type, (field, value) =>
					relocatedIdentityFields.has(field) && Buffer.from(value).equals(from) ? to : undefined);
				if (relocated !== bytes) update.run(relocated, row_id);
			}
		}
		db.exec("COMMIT");
		assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
	} finally { db.close(); }
}

function exchange(history) {
	const [user, call, result, assistant] = history;
	const fn = call.parts[0].functionCall;
	const returned = result.parts[0].functionResponse;
	assert.equal(user.role, "user");
	assert.equal(call.role, "model");
	assert.equal(assistant.role, "model");
	assert.equal(fn.name, modelToolName);
	assert.equal(returned.name, fn.name);
	assert(fn.id);
	assert.equal(returned.id, fn.id);
	assert(returned.response.output.includes(`${toolResult} ${fn.args.marker}`));
	return { user: user.parts[0].text, argument: fn.args.marker, callId: fn.id, assistant: assistant.parts[0].text };
}

function snapshotRows(directory, id) {
	const db = openDb(directory, id, true);
	try {
		return ["steps", "trajectory_meta", ...new Set(nativeBlobs.slice(5).map(([table]) => table))]
			.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
	} finally { db.close(); }
}

function importedFixture() {
	const kinds = ["done", "error", "cancelled"];
	const calls = kinds.map((kind) => ({ type: "toolCall", id: randomUUID(), name: toolName, arguments: { marker: "IDENTICAL_ARGUMENT" }, kind }));
	const expected = calls.map(({ id, kind }) => ({
		id, text: kind === "cancelled" ? "No result is present in the selected Pi history; this historical call was not executed during reconstruction."
			: `IMPORTED_${kind.toUpperCase()}`, kind,
	}));
	const history = [
		{ role: "user", content: [textBlock("IMPORTED_USER_WITH_IMAGE"), imageBlock] },
		{ role: "user", content: [textBlock("IMPORTED_CONSECUTIVE_USER")] },
		...calls.flatMap(({ kind, ...call }, index) => [
			{ role: "assistant", content: [call] },
			{ role: "toolResult", toolCallId: call.id, toolName, outcome: kind,
				content: kind === "done" ? [textBlock(expected[index].text), imageBlock] : [textBlock(expected[index].text)] },
		]),
		{ role: "assistant", content: [textBlock("IMPORTED_ASSISTANT")] },
	];
	return { history, expected };
}

function assertImportedHistory(contents, prefixLength, expected, live) {
	const entries = contents.slice(prefixLength);
	assert.equal(entries[0].role, "user");
	assert.match(entries[0].parts[0].text, /IMPORTED_USER_WITH_IMAGE/u);
	assert(entries[0].parts.some((part) => part.inlineData?.data === png && part.inlineData.mimeType === "image/png"));
	assert.equal(entries[1].role, "user");
	assert.match(entries[1].parts[0].text, /IMPORTED_CONSECUTIVE_USER/u);
	const parts = entries.flatMap((entry) => entry.parts);
	const calls = parts.flatMap((part) => part.functionCall ? [part.functionCall] : []);
	const responses = parts.flatMap((part) => part.functionResponse ? [part.functionResponse] : []);
	assert.deepEqual(calls.map((call) => call.id), expected.map(({ id }) => id));
	assert.deepEqual(responses.map((result) => result.id), expected.map(({ id }) => id));
	for (const { id, text, kind } of expected) {
		const returned = responses.find((result) => result.id === id);
		assert.equal(returned.name, modelToolName);
		if (kind === "done") {
			assert(returned.response.output.includes(text));
			assert(returned.parts.some((part) => part.inlineData?.data === png && part.inlineData.mimeType === "image/png"));
		} else {
			assert(returned.response.error?.includes(text), `Missing error text: ${text}`);
			assert.equal(returned.response.output, undefined);
		}
	}
	assert(parts.some((part) => part.text === "IMPORTED_ASSISTANT"));
	assert.match(entries.at(-1).parts[0].text, new RegExp(live, "u"));
}

async function probeParallel({ fixture, schema, turn, request, endpoint, writeEvent, save, assertions }) {
	const { directory } = fixture;
	const ids = [randomUUID(), randomUUID()];
	const parallelPrefix = [
		{ role: "user", content: [textBlock("PARALLEL_IMPORT")] },
		{ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: toolName, arguments: { marker: "IDENTICAL_ARGUMENT" } })) },
	];
	const results = ids.map((id, index) => ({
		role: "toolResult", toolName, toolCallId: id, content: [textBlock(`PARALLEL_RESULT_${index}`)], outcome: "done",
	}));
	const after = { role: "assistant", content: [textBlock("AFTER_PARALLEL")] };
	let control;
	for (const [phase, selectedResults] of [["parallel-in-order", results], ["parallel-normalized", results.toReversed()]]) {
		const parallel = randomUUID();
		const parallelHistory = [...parallelPrefix, ...selectedResults, after];
		save(`${phase}-selected-history`, parallelHistory);
		const imported = orderCompletedParallelResults(parallelHistory);
		assert.deepEqual(imported, [...parallelPrefix, ...results, after]);
		assert.deepEqual(parallelHistory.slice(2, -1), selectedResults);
		const parallelDb = openDb(directory, parallel, false);
		try {
			createHistoryDb(parallelDb, schema, fixture.types, parallel, fixture.workspace);
			appendHistory(parallelDb, fixture.types, parallel, imported, { name: toolName, modelName: modelToolName, server: "pi-bridge" });
		} finally { parallelDb.close(); }
		await turn(phase, parallel, "RESUME", "LIVE_AFTER_PARALLEL");
		const parallelParts = request(phase).flatMap((entry) => entry.parts);
		const calls = parallelParts.flatMap((part) => part.functionCall ? [part.functionCall.id] : []);
		const responses = parallelParts.flatMap((part) => part.functionResponse ? [part.functionResponse] : []);
		save(`${phase}-actual`, { parallel, calls, responses });
		assert.deepEqual(calls, ids, `${phase}: selected calls must survive restore`);
		assert.deepEqual(responses.map((result) => result.id), ids, `${phase}: result IDs in call order`);
		for (const [index, id] of ids.entries()) {
			const result = responses.find((result) => result.id === id);
			assert(result.response.output.includes(`PARALLEL_RESULT_${index}`));
		}
		assert.equal(endpoint.tools.length, 2);
		const modelHistory = request(phase).slice(0, -1);
		assert.equal(modelHistory.at(-1).parts[0].text, "AFTER_PARALLEL");
		if (phase === "parallel-in-order") control = modelHistory;
		else assert.deepEqual(modelHistory, control);
		assertions.push(`Q4 parallel subset: ${phase} retains both IDs and distinct results in call order`);
	}
	const steer = { role: "user", content: [textBlock("STEER")] };
	const interleaved = [...parallelPrefix, results[1], steer, results[0], after];
	assert.deepEqual(orderCompletedParallelResults(interleaved), [...parallelPrefix, ...results, steer, after]);
	assert.deepEqual(orderCompletedParallelResults([...parallelPrefix, results[1], steer]), [...parallelPrefix, results[1], steer]);
	assert.deepEqual(orderCompletedParallelResults([...parallelPrefix, results[1]]), [...parallelPrefix, results[1]]);

	const alternatives = await probeInitialTrajectory(fixture, endpoint, writeEvent, request, schema, [...parallelPrefix, ...results.toReversed()]);
	save("initial-trajectory-experiment", alternatives);
	assert.equal(endpoint.tools.length, 2);
}

async function probeInitialTrajectory(fixture, endpoint, writeEvent, request, schema, history) {
	const alternatives = {};
	for (const [encoding, compress] of [
		["raw", (bytes) => bytes], ["gzip", gzipSync], ["zstd", zstdCompressSync],
	]) {
		const id = randomUUID();
		const trajectory = draftInitialTrajectory(fixture, schema, id, history);
		const phase = `initial-trajectory-${encoding}`;
		try {
			await directTurn(fixture, endpoint, writeEvent, {
				phase, id, mode: "CREATE_ONLY", message: "LIVE_AFTER_INITIAL_TRAJECTORY",
				initialTrajectory: Buffer.from(compress(trajectory)).toString("base64"),
			});
			const parts = request(phase).flatMap((entry) => entry.parts);
			alternatives[encoding] = {
				calls: parts.filter((part) => part.functionCall).map((part) => part.functionCall),
				responses: parts.filter((part) => part.functionResponse).map((part) => part.functionResponse),
			};
			break;
		} catch (error) {
			alternatives[encoding] = { error: error.message };
		}
	}
	return alternatives;
}

async function probeSelectedCuts({ fixture, schema, acpDbRoot, acp, request, endpoint, save, assertions }) {
	const user = (text) => ({ role: "user", content: [textBlock(text)] });
	const assistant = (text) => ({ role: "assistant", content: [textBlock(text)] });
	const call = { type: "toolCall", id: randomUUID(), name: toolName, arguments: { marker: "CUT_ARGUMENT" } };
	const result = { role: "toolResult", toolCallId: call.id, toolName, outcome: "done", content: [textBlock("CUT_RESULT")] };
	const closure = {
		...result, outcome: "error",
		content: [textBlock("No result is present in the selected Pi history; this historical call was not executed during reconstruction.")],
	};
	const prompt = user("CUT_USER");
	const called = { role: "assistant", content: [call] };
	const source = [prompt, called, result, assistant("CUT_FINAL"), user("DISCARDED_FUTURE")];
	const cases = [
		["cut-user", source.slice(0, 1), ["CUT_USER"]],
		["cut-call", [...source.slice(0, 2), closure], ["CUT_USER", call.id, closure.content[0].text]],
		["cut-result", source.slice(0, 3), ["CUT_USER", call.id, "CUT_RESULT"]],
		["cut-assistant", source.slice(0, 4), ["CUT_USER", call.id, "CUT_RESULT", "CUT_FINAL"]],
		["compacted", [user("PI_COMPACTION_SUMMARY"), ...source.slice(0, 4)], ["PI_COMPACTION_SUMMARY", "CUT_USER", call.id, "CUT_RESULT", "CUT_FINAL"]],
	];
	const toolCount = endpoint.tools.length;
	for (const [phase, selected, markers] of cases) {
		const contents = await probeImport({ fixture, schema, acpDbRoot, acp, request, save }, phase, selected);
		const serialized = JSON.stringify(contents);
		let previous = -1;
		for (const marker of markers) {
			const index = serialized.indexOf(marker, previous + 1);
			assert(index > previous, `${phase}: missing or out-of-order ${marker}`);
			previous = index;
		}
		for (const marker of ["CUT_RESULT", "CUT_FINAL", "DISCARDED_FUTURE"]) {
			assert.equal(serialized.includes(marker), markers.includes(marker), `${phase}: unexpected ${marker}`);
		}
		const parts = contents.flatMap((entry) => entry.parts);
		if (phase === "cut-call") {
			const returned = parts.find((part) => part.functionResponse)?.functionResponse;
			assert.equal(returned?.id, call.id);
			assert(returned.response.error.includes(closure.content[0].text));
			assert.equal(returned.response.output, undefined);
		}
		assert.equal(endpoint.tools.length, toolCount);
		assertions.push(`Q4 ACP: ${phase} restores the selected projection and excludes the unselected future`);
	}
}

async function probeImport({ fixture, schema, acpDbRoot, acp, request, save }, phase, selected) {
	const id = randomUUID();
	save(`${phase}-selected-history`, selected);
	const db = openDb(acpDbRoot, id, false);
	try {
		createHistoryDb(db, schema, fixture.types, id, fixture.workspace);
		appendHistory(db, fixture.types, id, orderCompletedParallelResults(selected), {
			name: toolName, modelName: modelToolName, server: "pi-bridge",
		});
	} finally { db.close(); }
	await acp(phase, id, methods.agent.session.load, "LIVE_AFTER_SELECTION");
	return request(phase);
}

async function probeInterrupted({ endpoint, save, assertions, ...context }) {
	const before = { role: "user", content: [textBlock("BEFORE_INTERRUPTION")] };
	const interrupted = {
		role: "assistant", outcome: "error", provider: "foreign-fixture",
		content: [{ type: "thinking", thinking: "PARTIAL_THOUGHT" }, textBlock("PARTIAL_ASSISTANT")],
	};
	const after = { role: "user", content: [textBlock("AFTER_INTERRUPTION")] };
	const executions = endpoint.tools.length;
	const contents = await probeImport({ ...context, save }, "interrupted", [before, interrupted, after]);
	const serialized = JSON.stringify(contents);
	assert.equal(endpoint.tools.length, executions);
	save("interrupted-model-history", contents);
	assert(serialized.includes("PARTIAL_ASSISTANT"), "Q4: native ERROR planner step drops the recoverable partial assistant text");
	assert(serialized.includes("[Pi recorded thinking from foreign-fixture]"), "Q4: foreign thinking needs explicit provenance");
	assert(serialized.indexOf("PARTIAL_THOUGHT") < serialized.indexOf("PARTIAL_ASSISTANT") && serialized.includes("PARTIAL_THOUGHT"));
	assert(!contents.flatMap((entry) => entry.parts).some((part) => part.thought));
	assertions.push("Q4 ACP: interrupted planner record retains recoverable content");
}

async function probePartialParallel({ endpoint, save, assertions, ...context }) {
	const calls = Array.from({ length: 2 }, () => ({
		type: "toolCall", id: randomUUID(), name: toolName, arguments: { marker: "PARTIAL_ARGUMENT" },
	}));
	const count = endpoint.tools.length;
	for (const selected of calls.keys()) {
		const phase = ["partial-first", "partial-second"][selected];
		const results = calls.map((call, index) => ({
			role: "toolResult", toolCallId: call.id, toolName,
			outcome: index === selected ? "done" : "error",
			content: [textBlock(index === selected ? "ACTUAL_SELECTED_RESULT"
				: "No result is present in the selected Pi history; this historical call was not executed during reconstruction.")],
		}));
		const contents = await probeImport({ ...context, save }, phase, [
			{ role: "user", content: [textBlock("PARTIAL_BATCH")] },
			{ role: "assistant", content: calls }, ...results,
		]);
		const replies = contents.flatMap((entry) => entry.parts).flatMap((part) => part.functionResponse ? [part.functionResponse] : []);
		assert.deepEqual(replies.map((reply) => reply.id), calls.map((call) => call.id));
		assert.equal(replies[selected].response.output, "ACTUAL_SELECTED_RESULT");
		const missing = replies[1 - selected].response;
		assert.match(missing.error, /No result is present in the selected Pi history/u);
		assert.equal(missing.output, undefined);
		assert.equal(endpoint.tools.length, count);
		assertions.push(`Q4 ACP: ${phase} preserves the selected result and marks the other call incomplete without executing it`);
	}
}

async function probeBlockOrder({ endpoint, save, assertions, ...context }) {
	const call = { type: "toolCall", id: randomUUID(), name: toolName, arguments: { marker: "INTERLEAVED_ARGUMENT" } };
	const result = { role: "toolResult", toolCallId: call.id, toolName, outcome: "done", content: [textBlock("INTERLEAVED_RESULT")] };
	const selected = [
		{ role: "user", content: [textBlock("INTERLEAVED_USER")] },
		{ role: "assistant", provider: "foreign-fixture", content: [
			textBlock("TEXT_BEFORE_CALL"), call, { type: "thinking", thinking: "THOUGHT_AFTER_CALL" }, textBlock("TEXT_AFTER_CALL"),
		] },
		result,
	];
	const count = endpoint.tools.length;
	const contents = await probeImport({ ...context, save }, "interleaved", selected);
	const parts = contents.flatMap((entry) => entry.parts);
	save("interleaved-observed-order", { parts });
	assert.match(parts[0].text, /INTERLEAVED_USER/u);
	assert.equal(parts[1].text, "TEXT_BEFORE_CALL\n[Pi recorded thinking from foreign-fixture]\nTHOUGHT_AFTER_CALL\nTEXT_AFTER_CALL");
	assert.deepEqual(parts[2].functionCall, { id: call.id, name: modelToolName, args: call.arguments });
	assert.deepEqual(parts[3].functionResponse, { id: call.id, name: modelToolName, response: { output: "INTERLEAVED_RESULT" } });
	assert.match(parts[4].text, /LIVE_AFTER_SELECTION/u);
	assert.equal(endpoint.tools.length, count);
	assertions.push("Q4 ACP: an imported interleaved assistant uses native text-before-calls order and preserves its content and paired result");
}

async function probeNativeInterleaving({ acp, request, endpoint, save }) {
	const count = endpoint.tools.length;
	const id = await acp("native-interleaved", undefined, methods.agent.session.new, "NATIVE_INTERLEAVED_USER");
	assert.equal(endpoint.tools.length, count + 1);
	await acp("native-interleaved-reopen", id, methods.agent.session.resume, "REOPEN_NATIVE_INTERLEAVING");
	assert.equal(endpoint.tools.length, count + 1);
	const histories = endpoint.requests.filter(({ phase }) => phase === "native-interleaved");
	save("native-interleaving", { id, sameTurn: histories.at(-1).contents, afterRestart: request("native-interleaved-reopen") });
}

async function probeWriter({ fixture, endpoint, writeEvent, acpDbRoot, acp, request, save, assertions }, parent) {
	const child = randomUUID();
	const source = snapshotRows(acpDbRoot, parent);
	const count = endpoint.tools.length;
	try {
		await acpTurn(fixture, endpoint, writeEvent, {
			phase: "cancel-writer", id: parent, operation: methods.agent.session.resume, message: "ABANDONED_INPUT",
			duringPrompt: async (_id, cancel) => {
				const signal = AbortSignal.timeout(timeoutMs);
				await Promise.race([endpoint.held.promise, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
				const db = openDb(acpDbRoot, parent, true);
				try { await backup(db, path.join(acpDbRoot, `${child}.db`)); }
				finally { db.close(); }
				const rows = snapshotRows(acpDbRoot, child);
				assert.deepEqual(rows[0].slice(0, source[0].length), source[0], "WAL snapshot must retain the completed steps");
				save("live-writer-snapshot", { parent, child, completedRows: source[0].length, capturedRows: rows[0].length });
				await cancel();
			},
		});
	} finally {
		endpoint.release.resolve();
	}
	await acp("writer-reopen", parent, methods.agent.session.resume, "WRITER_REOPEN");
	assert.match(JSON.stringify(request("writer-reopen")), /WRITER_REOPEN/u);
	assert.equal(endpoint.tools.length, count);
	assertions.push("Q4 ACP: SQLite backup captured a stable completed prefix during a blocked inference; the fixture process group stopped after cancellation and the source reopened");
}

async function probeArtifact({ fixture, acpDbRoot, acp, request, save, endpoint, assertions }) {
	const runs = endpoint.tools.length;
	const parent = await acp("artifact-create", undefined, methods.agent.session.new, "MAKE_SYNTHETIC_ARTIFACT");
	assert.equal(endpoint.tools.length, runs + 1);
	const appData = path.dirname(acpDbRoot);
	const parentBrain = path.join(appData, "brain", parent);
	const parentDb = openDb(acpDbRoot, parent, true);
	const refs = new Set();
	const child = randomUUID();
	try {
		for (const { step_payload } of parentDb.prepare("SELECT step_payload FROM steps ORDER BY idx").all()) {
			walkMessage(step_payload, fixture.types, ".gemini_coder.Step", (field, value) => {
				if (field === ".gemini_coder.Step.mcp_tool.result_uri") refs.add(Buffer.from(value).toString());
			});
		}
		await backup(parentDb, path.join(acpDbRoot, `${child}.db`));
	} finally { parentDb.close(); }
	save("artifact-references", { parent, child, refs: [...refs], brain: fs.readdirSync(parentBrain, { recursive: true }).sort() });
	assert.equal(refs.size, 1, "Expected one native file-backed result");
	const [uri] = refs;
	const sourcePath = fileURLToPath(uri);
	const relative = path.relative(parentBrain, fs.realpathSync(sourcePath));
	assert(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "Fixture artifact must be inside its source brain");
	const childBrain = path.join(appData, "brain", child);
	const childPath = path.join(childBrain, relative);
	fs.mkdirSync(path.dirname(childPath), { recursive: true });
	const sourceBytes = fs.readFileSync(sourcePath);
	fs.copyFileSync(sourcePath, childPath, fs.constants.COPYFILE_EXCL);
	assert(sourceBytes.includes("RETAINED_ARTIFACT_CONTENT"));
	const childUri = pathToFileURL(childPath).href;
	rewriteArtifactUri(acpDbRoot, fixture.types, child, uri, childUri);
	relocateFixture(acpDbRoot, fixture.types, parent, child);
	fs.writeFileSync(sourcePath, "PARENT_MUTATED");
	fs.writeFileSync(path.join(parentBrain, "future-only.txt"), "EXCLUDED");
	await acp("artifact-child", child, methods.agent.session.resume, "CONTINUE_WITH_ARTIFACT");
	const contents = JSON.stringify(request("artifact-child"));
	assert(contents.includes(childUri) || contents.includes(childPath), "Outgoing history should reference the child artifact");
	assert(!contents.includes(sourcePath));
	assert.deepEqual(fs.readFileSync(childPath), sourceBytes);
	assert(!fs.existsSync(path.join(childBrain, "future-only.txt")));
	assert.equal(endpoint.tools.length, runs + 1);
	save("artifact-manifest", { childPath, sha256: hash(sourceBytes), parentMutated: true });
	assertions.push("Q4 ACP: a file-backed MCP result resolves to verified child-owned bytes, independent of parent changes");
}

function rewriteArtifactUri(directory, types, id, from, to) {
	const db = openDb(directory, id, false);
	try {
		const update = db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?");
		for (const { idx, step_payload } of db.prepare("SELECT idx, step_payload FROM steps").all()) {
			const rewritten = walkMessage(step_payload, types, ".gemini_coder.Step", (field, bytes) =>
				field === ".gemini_coder.Step.mcp_tool.result_uri" && Buffer.from(bytes).toString() === from ? Buffer.from(to) : undefined);
			if (rewritten !== step_payload) update.run(rewritten, idx);
		}
	} finally { db.close(); }
}

async function main() {
	const fixture = prepare();
	const { directory } = fixture;
	console.log("Evidence:", directory);
	const save = (name, value) => fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify(value, null, 2) + "\n");
	const writeEvent = (name, value) => fs.appendFileSync(path.join(directory, `${name}.jsonl`), JSON.stringify(value) + "\n");
	const endpoint = await serve(writeEvent, { toolName, modelToolName, toolResult, artifactResult, imageBlock });
	const parent = randomUUID();
	const child = randomUUID();
	const freshImport = randomUUID();
	const prefixImport = randomUUID();
	const assertions = [];
	const turn = (phase, id, mode, message, compactionConfig) => directTurn(fixture, endpoint, writeEvent,
		{ phase, id, mode, message, compactionConfig });
	const request = (phase) => endpoint.requests.find((entry) => entry.phase === phase).contents;
	save("manifest", { version: fixture.version, binDirectory: fixture.bin, binaries: fixture.binaries, schemas: fixture.schemas, node: process.version, platform: process.platform, arch: process.arch, parent, child, freshImport, prefixImport });
	save("expected-history", { prefix: `SELECTED_PREFIX ${parent}`, toolArgument: parent, toolResult, assistant: "REPLY_CREATE" });
	try {
		await turn("create", parent, "CREATE_ONLY", `SELECTED_PREFIX ${parent}`);
		assert.equal(endpoint.tools.length, 1);
		let schema;
		const db = new DatabaseSync(path.join(directory, `${parent}.db`), { readOnly: true });
		try {
			const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
			save("sqlite-schema", tables);
			schema = tables.map((table) => table.sql + ";").join("\n");
			assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
			save("identity-census", census(db, fixture.types, parent));
			await backup(db, path.join(directory, "selected-checkpoint.db"));
			await backup(db, path.join(directory, `${child}.db`));
		} finally { db.close(); }
		assertions.push("Q0: exact pinned binaries in a synthetic home with sandboxed loopback inference");
		await turn("resume-parent", parent, "RESUME", "PARENT_ONLY");
		const parentHistory = request("resume-parent");
		const prefix = exchange(parentHistory);
		assert(prefix.user.includes(`SELECTED_PREFIX ${parent}`));
		assert.equal(prefix.argument, parent);
		assert.equal(prefix.assistant, "REPLY_CREATE");
		assert.equal(parentHistory.length, 5);
		assert.match(parentHistory[4].parts[0].text, /PARENT_ONLY/u);
		assert.equal(endpoint.tools.length, 1);
		assertions.push("Q1 direct harness: same-ID restart preserves the completed tool exchange without replay");

		const sourceRows = snapshotRows(directory, parent);
		relocateFixture(directory, fixture.types, parent, child);
		await turn("child", child, "RESUME", "CHILD_ONLY");
		const childHistory = request("child");
		assert.deepEqual(exchange(childHistory), prefix);
		assert.equal(childHistory.length, 5);
		assert.match(childHistory[4].parts[0].text, /CHILD_ONLY/u);
		assert(!JSON.stringify(childHistory).includes("PARENT_ONLY"));
		assert.deepEqual(snapshotRows(directory, parent), sourceRows);
		await turn("reopen-child", child, "RESUME", "REOPEN_CHILD");
		await turn("reopen-parent", parent, "RESUME", "REOPEN_PARENT");
		for (const [phase, own, other] of [["reopen-child", "CHILD_ONLY", "PARENT_ONLY"], ["reopen-parent", "PARENT_ONLY", "CHILD_ONLY"]]) {
			const history = request(phase);
			assert.deepEqual(exchange(history), prefix);
			assert.equal(history.length, 7);
			assert(JSON.stringify(history).includes(own));
			assert(!JSON.stringify(history).includes(other));
		}
		assert.equal(endpoint.tools.length, 1);
		assertions.push("Q2 direct harness: the typed checkpoint clone and the parent diverge, survive restart and retain exact call/result identity");

		const { history, expected } = importedFixture();
		save("selected-pi-history", history);
		save("expected-import", expected);
		await backupCheckpoint(directory, directory, prefixImport);
		relocateFixture(directory, fixture.types, parent, prefixImport);
		for (const [id, phase, prefixLength] of [[freshImport, "import-fresh", 0], [prefixImport, "import-prefix", 4]]) {
			const db = openDb(directory, id, false);
			try {
				if (id === freshImport) createHistoryDb(db, schema, fixture.types, id, fixture.workspace);
				appendHistory(db, fixture.types, id, history, { name: toolName, modelName: modelToolName, server: "pi-bridge" });
				assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
			} finally { db.close(); }
			await turn(phase, id, "RESUME", "LIVE_AFTER_IMPORT");
			if (prefixLength) assert.deepEqual(exchange(request(phase)), prefix);
			assertImportedHistory(request(phase), prefixLength, expected, "LIVE_AFTER_IMPORT");
			await turn(`${phase}-reopen`, id, "RESUME", "REOPEN_AFTER_IMPORT");
			assertImportedHistory(request(`${phase}-reopen`), prefixLength, expected, "REOPEN_AFTER_IMPORT");
			assert.equal(endpoint.tools.length, 1);
		}
		assertions.push("Q3 direct harness: structured synthetic history can be imported with or without a native prefix");
		const acpDbRoot = path.join(fixture.syntheticHome, ".gemini/antigravity-acp/conversations");
		fs.mkdirSync(acpDbRoot, { recursive: true });
		const acp = (phase, id, operation, message, destination) => acpTurn(fixture, endpoint, writeEvent, { phase, id, operation, message, destination });
		const acpParent = await acp("acp-create", undefined, methods.agent.session.new, `SELECTED_PREFIX ${parent}`);
		const acpChild = randomUUID();
		const acpPrefixImport = randomUUID();
		const acpCheckpoint = openDb(acpDbRoot, acpParent, true);
		try {
			await backup(acpCheckpoint, path.join(acpDbRoot, `${acpChild}.db`));
			await backup(acpCheckpoint, path.join(acpDbRoot, `${acpPrefixImport}.db`));
		}
		finally { acpCheckpoint.close(); }
		relocateFixture(acpDbRoot, fixture.types, acpParent, acpChild);
		await acp("acp-parent", acpParent, methods.agent.session.resume, "PARENT_ONLY");
		const acpPrefix = exchange(request("acp-parent"));
		verifyNativeCall({ directory: acpDbRoot, types: fixture.types, execution: endpoint.tools.at(-1), contents: request("acp-parent"), save });
		assert.equal(acpPrefix.assistant, "REPLY_ACP-CREATE");
		const acpSource = snapshotRows(acpDbRoot, acpParent);
		await acp("acp-child", acpChild, methods.agent.session.load, "CHILD_ONLY");
		assert.deepEqual(exchange(request("acp-child")), acpPrefix);
		assert(!JSON.stringify(request("acp-child")).includes("PARENT_ONLY"));
		assert.deepEqual(snapshotRows(acpDbRoot, acpParent), acpSource);
		await acp("acp-reopen-child", acpChild, methods.agent.session.resume, "REOPEN_CHILD");
		await acp("acp-reopen-parent", acpParent, methods.agent.session.resume, "REOPEN_PARENT");
		for (const [phase, own, other] of [["acp-reopen-child", "CHILD_ONLY", "PARENT_ONLY"], ["acp-reopen-parent", "PARENT_ONLY", "CHILD_ONLY"]]) {
			assert.deepEqual(exchange(request(phase)), acpPrefix);
			assert.equal(request(phase).length, 7);
			assert(JSON.stringify(request(phase)).includes(own));
			assert(!JSON.stringify(request(phase)).includes(other));
		}
		assert.deepEqual(endpoint.tools.map(({ phase }) => phase), ["create", "acp-create"]);
		assertions.push("Q2 ACP: the adapter loads a cloned ACP-produced checkpoint without copying the parent sidecar; both branches survive restart");

		const acpId = randomUUID();
		const acpDb = openDb(acpDbRoot, acpId, false);
		try {
			createHistoryDb(acpDb, schema, fixture.types, acpId, fixture.workspace);
			appendHistory(acpDb, fixture.types, acpId, history, { name: toolName, modelName: modelToolName, server: "pi-bridge" });
		} finally { acpDb.close(); }
		for (const [phase, operation] of [["acp-load", methods.agent.session.load], ["acp-resume", methods.agent.session.resume]]) {
			await acp(phase, acpId, operation, "ACP_AFTER_IMPORT");
			assertImportedHistory(request(phase), 0, expected, "ACP_AFTER_IMPORT");
			assert.equal(endpoint.tools.length, 2);
		}
		assertions.push("Q3 ACP: session/load and session/resume accept the structured import and do not dispatch historical calls");
		relocateFixture(acpDbRoot, fixture.types, acpParent, acpPrefixImport);
		const prefixDb = openDb(acpDbRoot, acpPrefixImport, false);
		try {
			appendHistory(prefixDb, fixture.types, acpPrefixImport, history, { name: toolName, modelName: modelToolName, server: "pi-bridge" });
		} finally { prefixDb.close(); }
		for (const [phase, operation] of [["acp-prefix-load", methods.agent.session.load], ["acp-prefix-resume", methods.agent.session.resume]]) {
			await acp(phase, acpPrefixImport, operation, "LIVE_AFTER_PREFIX_IMPORT");
			assert.deepEqual(exchange(request(phase)), acpPrefix);
			assertImportedHistory(request(phase), 4, expected, "LIVE_AFTER_PREFIX_IMPORT");
			assert.equal(endpoint.tools.length, 2);
		}
		assertions.push("Q3 ACP: load and resume preserve an ACP-produced prefix and its imported structured remainder");
		const invalid = randomUUID();
		await backupCheckpoint(directory, directory, invalid);
		await assert.rejects(() => turn("invalid-identity", invalid, "RESUME", "INVALID_CHILD_INPUT"), (error) => {
			assert(error instanceof InvalidIdentityError);
			assert(error.message.includes(`executor: ${parent}, input: ${invalid}`));
			save("invalid-identity", { parent, invalid, diagnostic: error.message });
			return true;
		});
		assert(!endpoint.requests.some(({ phase }) => phase === "invalid-identity"));
		assertions.push("Q5 direct harness: a filename-only clone initializes, then emits cascade ID mismatch before any inference");
		const acpInvalid = randomUUID();
		const acpSourceDb = openDb(acpDbRoot, acpParent, true);
		try { await backup(acpSourceDb, path.join(acpDbRoot, `${acpInvalid}.db`)); }
		finally { acpSourceDb.close(); }
		await assert.rejects(() => acp("acp-invalid-identity", acpInvalid, methods.agent.session.resume, "INVALID_ACP_INPUT"), (error) => {
			assert(error instanceof InvalidIdentityError);
			assert(error.message.includes(`executor: ${acpParent}, input: ${acpInvalid}`));
			save("acp-invalid-identity", { parent: acpParent, invalid: acpInvalid, diagnostic: error.message });
			return true;
		});
		assert(!endpoint.requests.some(({ phase }) => phase === "acp-invalid-identity"));
		assertions.push("Q5 ACP: session/resume initializes the filename-only clone, then the adapter forwards the mismatch diagnostic before inference");

		await probeParallel({ fixture, schema, turn, request, endpoint, writeEvent, save, assertions });
		const options = { fixture, schema, acpDbRoot, acp, request, endpoint, writeEvent, save, assertions };
		await probeSelectedCuts(options);
		await probeInterrupted(options);
		await probePartialParallel(options);
		await probeWriter(options, acpParent);
		await probeLaterCut({ directory, parent, turn, request, save, assertions,
			relocate: (id) => relocateFixture(directory, fixture.types, parent, id), toolExecutions: () => endpoint.tools.length });
		await probeNativeInterleaving(options);
		await probeBlockOrder(options);
		await probeArtifact(options);
		await probeSteeredBatch({ directory, schema, types: fixture.types, turn, request, save, assertions,
			tool: { name: toolName, modelName: modelToolName, server: "pi-bridge" }, toolExecutions: () => endpoint.tools.length });
		await probeCompaction({ directory, turn, request, save, assertions, relocate: (from, to) => relocateFixture(directory, fixture.types, from, to) });
		await probeSignatureSanitization({ directory: acpDbRoot, schema, types: fixture.types, acp, request, save, assertions });
		await probeNested({ ...options, relocate: (from, to) => relocateFixture(acpDbRoot, fixture.types, from, to) });
		await probeNativeParallel({ fixture, endpoint, turn, save, assertions, modelToolName });
		await probeUserMediaOrder({ ...options, imageBlock, probeImport });
		await probeInvalidCut({ ...options, probeImport });
		await probeResultMediaOrder({ ...options, imageBlock, probeImport });
		const cwd = path.join(directory, "destination-workspace");
		fs.mkdirSync(cwd);
		await acp("configured-destination", acpPrefixImport, methods.agent.session.resume, "LIVE_AFTER_DESTINATION_CONFIG",
			{ cwd, mode: "auto_edit", model: "gemini-3.8-flash" });
		const sidecar = JSON.parse(fs.readFileSync(path.join(acpDbRoot, `${acpPrefixImport}.meta`)));
		assert.equal(sidecar.cwd, cwd);
		assert.equal(sidecar.mode_id, "auto_edit");
		assert.deepEqual(exchange(request("configured-destination")), acpPrefix);
		assertImportedHistory(request("configured-destination"), 4, expected, "LIVE_AFTER_DESTINATION_CONFIG");
		assertions.push("Q4 ACP: configured destination accepts current cwd, model and permission mode before inference and retains prefix plus imported history");
		await probeOrphanResult({ ...options, imageBlock });
		const productionModule = process.env.PI_ANTIGRAVITY_NATIVE_PRODUCTION_MODULE;
		assert(productionModule, "Run the suite with npm run test:native-history so the production modules are bundled");
		await probeProductionPath({ ...options, production: await import(pathToFileURL(productionModule).href), imageBlock, toolName });
		save("assertions", { outcome: "passed", assertions });
	} catch (error) {
		save("assertions", { outcome: "failed", assertions, error: error.message });
		throw error;
	} finally {
		endpoint.server.closeAllConnections();
		await new Promise((resolve) => endpoint.server.close(resolve));
	}
}

async function backupCheckpoint(sourceDir, destinationDir, destinationId) {
	const checkpoint = new DatabaseSync(path.join(sourceDir, "selected-checkpoint.db"), { readOnly: true });
	try { await backup(checkpoint, path.join(destinationDir, `${destinationId}.db`)); }
	finally { checkpoint.close(); }
}

function draftInitialTrajectory(fixture, schema, id, history) {
	const db = new DatabaseSync(":memory:");
	try {
		createHistoryDb(db, schema, fixture.types, id, fixture.workspace);
		appendHistory(db, fixture.types, id, history, { name: toolName, modelName: modelToolName, server: "pi-bridge" });
		const steps = db.prepare("SELECT step_payload FROM steps ORDER BY idx").all().map((row) => row.step_payload);
		const metadata = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get().data;
		return encodeMessage(fixture.types, ".gemini_coder.Trajectory", {
			trajectory_id: id, cascade_id: id, trajectory_type: 4, metadata, steps,
		});
	} finally { db.close(); }
}

await main();
