import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";

/**
 * Runs the provider's production importer and native store (bundled from src/)
 * against the qualified runtime through ACP, so the shipped encoder and copy
 * path are the ones that qualify, not only this suite's fixture encoder.
 */
export async function probeProductionPath({ production, fixture, acpDbRoot, acp, request, endpoint, save, assertions, imageBlock, toolName }) {
	const { NativeHistoryStore, importRecords, MISSING_RESULT_TEXT, PERMISSION_TOOL_NAME } = production;
	const store = new NativeHistoryStore(path.dirname(acpDbRoot));
	const executions = () => endpoint.tools.length;
	const text = (value) => ({ type: "text", text: value });
	const call = (id) => ({ type: "toolCall", id, name: toolName, arguments: { marker: "IDENTICAL" } });
	const assistant = (content, provider = "antigravity-acp", stopReason = "toolUse") => ({
		role: "assistant", content, api: "antigravity-acp", provider, model: "gemini-3.8-flash", stopReason, timestamp: 2,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	const result = (id, body, extra = []) => ({ role: "toolResult", toolCallId: id, toolName, content: [text(body), ...extra], isError: false, timestamp: 3 });
	const user = (content) => ({ role: "user", content, timestamp: 1 });

	const selected = [
		user([text("PROD_USER"), imageBlock]),
		assistant([text("PROD_TEXT_BEFORE"), call("prod-1"), call("prod-2"), { type: "thinking", thinking: "PROD_THOUGHT" }], "foreign-fixture"),
		result("prod-2", "PROD_RESULT_2"),
		user("PROD_STEER"),
		result("prod-1", "PROD_RESULT_1", [imageBlock]),
		assistant([call("prod-missing")]),
		assistant([{ ...call("permission-1"), name: PERMISSION_TOOL_NAME }]),
		{ role: "toolResult", toolCallId: "permission-1", toolName: PERMISSION_TOOL_NAME, content: [text("Permission denied.")], isError: false, timestamp: 4 },
		assistant([text("PROD_FINAL")], "antigravity-acp", "stop"),
		result("prod-orphan", "PROD_ORPHAN"),
	];
	const before = executions();
	const imported = randomUUID();
	await store.materialize({ destinationId: imported, cwd: fixture.workspace, prefix: undefined, records: importRecords(selected) });
	await acp("prod-import", imported, "session/load", "PROD_LIVE");
	const parts = request("prod-import").flatMap((entry) => entry.parts);
	save("production-import", { selected, parts });
	const order = parts.flatMap((part) => {
		if (part.functionCall) return [`call:${part.functionCall.id}`];
		if (part.functionResponse) return [`result:${part.functionResponse.id}`];
		if (part.inlineData) return ["image"];
		const marker = part.text?.match(/PROD_[A-Z_0-9]+|Permission denied|LIVE/gu);
		return marker ?? [];
	});
	assert.deepEqual(order, [
		"PROD_USER", "image",
		"PROD_TEXT_BEFORE", "PROD_THOUGHT", "call:prod-1", "call:prod-2",
		"result:prod-1", "result:prod-2",
		"PROD_STEER",
		"call:prod-missing", "result:prod-missing",
		"Permission denied",
		"PROD_FINAL",
		"PROD_ORPHAN",
		"PROD_LIVE",
	]);
	const responses = new Map(parts.flatMap((part) => part.functionResponse ? [[part.functionResponse.id, part.functionResponse]] : []));
	assert.equal(responses.get("prod-1").response.output, "PROD_RESULT_1");
	assert(responses.get("prod-1").parts.some((part) => part.inlineData?.data === imageBlock.data));
	assert.equal(responses.get("prod-2").response.output, "PROD_RESULT_2");
	assert(responses.get("prod-missing").response.error.includes(MISSING_RESULT_TEXT));
	assert(parts.some((part) => part.text?.includes("[Pi recorded thinking from foreign-fixture]")));
	assert.equal(executions(), before);
	assertions.push("Production importer: ACP restores ordered calls, call-ordered results with images, steering, missing-result closure, permission and orphan notes, without execution");

	const parent = await acp("prod-parent", undefined, "session/new", "PROD_PARENT_PREFIX");
	const boundary = store.counts(parent);
	await acp("prod-parent-next", parent, "session/resume", "PROD_PARENT_ONLY");
	const inspection = await store.inspectSource(parent);
	assert(boundary.steps <= inspection.copyLimit && boundary.steps < inspection.boundary.steps);
	const child = randomUUID();
	await store.materialize({ destinationId: child, cwd: fixture.workspace, prefix: { sourceId: parent, boundary },
		records: importRecords([user("PROD_CHILD_IMPORTED")]) });
	const parentExecutions = executions();
	await acp("prod-child", child, "session/resume", "PROD_CHILD_LIVE");
	const childHistory = JSON.stringify(request("prod-child"));
	for (const marker of ["PROD_PARENT_PREFIX", "functionCall", "functionResponse", "PROD_CHILD_IMPORTED", "PROD_CHILD_LIVE"]) {
		assert(childHistory.includes(marker), `Production copy is missing ${marker}`);
	}
	assert(!childHistory.includes("PROD_PARENT_ONLY"));
	assert.equal(executions(), parentExecutions);
	save("production-copy", { parent, child, boundary });
	assertions.push("Production native store: ACP resumes a copied ACP-produced prefix plus an imported tail, excluding the parent's later turn, without replay");
}
