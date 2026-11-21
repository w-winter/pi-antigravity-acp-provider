import assert from "node:assert/strict";
import { encodeMessage } from "./native-history-wire.mjs";

// Observed 1.5.0 fixture values. This encoder is limited to these synthetic record families.
const stepType = { user_input: 14, planner_response: 15, mcp_tool: 38 };
const status = { done: 3, error: 7 };
const source = { model: 2, user: 4 };

export function orderCompletedParallelResults(history) {
	const ordered = [];
	for (let index = 0; index < history.length; index++) {
		const message = history[index];
		ordered.push(message);
		if (message.role !== "assistant") continue;
		const ids = message.content.filter((block) => block.type === "toolCall").map((block) => block.id);
		if (ids.length === 0) continue;
		const batch = completedBatch(history, index + 1, ids);
		if (!batch) continue;
		ordered.push(...batch.messages);
		index = batch.end - 1;
	}
	return ordered;
}

function completedBatch(history, start, ids) {
	const pending = new Set(ids);
	if (pending.size !== ids.length) return undefined;
	const results = new Map();
	const steering = [];
	let end = start;
	for (; end < history.length && pending.size > 0; end++) {
		const next = history[end];
		if (next.role === "user") steering.push(next);
		else if (next.role === "toolResult" && pending.delete(next.toolCallId)) results.set(next.toolCallId, next);
		else break;
	}
	if (pending.size > 0) return undefined;
	return { messages: [...ids.map((id) => results.get(id)), ...steering], end };
}

export function createHistoryDb(db, schema, types, id, cwd) {
	db.exec(schema);
	db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 4, 0)").run(id, id);
	db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
		encodeMessage(types, ".exa.cortex_pb.CortexTrajectoryMetadata", {
			root_conversation_id: id,
			workspace_uris: [new URL(`file://${cwd}/`).href],
		}),
	);
}

export function appendHistory(db, types, id, history, tool) {
	let index = db.prepare("SELECT coalesce(max(idx) + 1, 0) AS next FROM steps").get().next;
	const insert = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, ?, ?, ?)");
	const calls = new Map();
	const encode = (type, fields) => encodeMessage(types, type, fields);
	function step(kind, payload, metadata, completion = status.done, error) {
		const fullMetadata = { ...metadata, source_trajectory_step_info: { trajectory_id: id, cascade_id: id, step_index: index } };
		const record = { type: stepType[kind], status: completion, metadata: fullMetadata, [kind]: payload };
		if (error) record.error = error;
		insert.run(index++, record.type, record.status,
			encode(".exa.cortex_pb.CortexStepMetadata", fullMetadata),
			error ? encode(".exa.cortex_pb.CortexErrorDetails", error) : null,
			encode(".gemini_coder.Step", record));
	}
	function media(block) {
		return { inline_data: Buffer.from(block.data, "base64"), mime_type: block.mimeType };
	}
	db.exec("BEGIN");
	for (const message of history) {
		switch (message.role) {
			case "user": {
				const text = message.content.filter((block) => block.type === "text").map((block) => block.text);
				const images = message.content.filter((block) => block.type === "image").map(media);
				step("user_input", { user_response: text.join("\n"), items: text.map((text) => ({ text })), media: images }, { source: source.user });
				break;
			}
			case "assistant": {
				writeAssistant(message, tool, calls, step);
				break;
			}
			case "toolResult": {
				const call = calls.get(message.toolCallId);
				assert(call);
				assert.equal(message.toolName, tool.name);
				const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
				const images = message.content.filter((block) => block.type === "image").map(media);
				step("mcp_tool", {
					server_name: tool.server, tool_call: { ...call, name: tool.name }, result_string: text, media: images,
				}, { source: source.model, tool_call: call }, message.outcome === "done" ? status.done : status.error,
				message.outcome === "done" ? undefined : {
					model_error_message: text, user_error_message: text, short_error: text, full_error: text,
				});
				break;
			}
			default: assert.fail(`Unexpected fixture role: ${message.role}`);
		}
	}
	db.exec("COMMIT");
}

function writeAssistant(message, tool, calls, step) {
	const completion = message.outcome === "error" ? status.error : status.done;
	const text = [];
	const batch = [];
	for (const block of message.content) {
		if (block.type === "toolCall") {
			assert.equal(block.name, tool.name);
			const call = { id: block.id, name: tool.modelName, arguments_json: JSON.stringify(block.arguments), original_name: tool.modelName };
			calls.set(block.id, call);
			batch.push(call);
		} else {
			if (block.type === "text") text.push(block.text);
			else {
				assert.equal(block.type, "thinking");
				text.push(`[Pi recorded thinking from ${message.provider}]\n${block.thinking}`);
			}
		}
	}
	if (text.length === 0 && batch.length === 0) return;
	const response = text.join("\n");
	step("planner_response", { response, modified_response: response, tool_calls: batch }, { source: source.model }, completion);
}
