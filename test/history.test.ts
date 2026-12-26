import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";

import { MISSING_RESULT_TEXT } from "../src/acp/native-contract.js";
import { PERMISSION_TOOL_NAME } from "../src/constants.js";
import { HistoryClaims, importRecords, partitionRequest, type ConversationMessage } from "../src/history.js";
import { validateContinuation, type TurnLedger } from "../src/history-sync.js";

const IMAGE = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
const user = (content: UserMessage["content"], timestamp = 1): UserMessage => ({ role: "user", content, timestamp });
function assistant(content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant", content, api: "antigravity-acp", provider: "antigravity-acp", model: "gemini-3.8-flash",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse", timestamp: 2, ...overrides,
	};
}
function result(id: string, text: string, name = "read", overrides: Partial<ToolResultMessage> = {}): ToolResultMessage {
	return { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: 3, ...overrides };
}
const call = (id: string, name = "read") => ({ type: "toolCall" as const, id, name, arguments: { path: "same.ts" } });
const imported = (id: string, name = "read") => ({ id, mcpName: `pi_${name}`, argumentsJson: JSON.stringify({ path: "same.ts" }) });

describe("history claims", () => {
	const base: ConversationMessage[] = [
		user("question"),
		assistant([{ type: "thinking", thinking: "plan" }, { type: "text", text: "answer" }, call("c1")]),
		result("c1", "contents"),
	];

	it("ignores timestamps, usage and thinking text that display extensions rewrite", () => {
		const relabelled: ConversationMessage[] = [
			user("question", 99),
			// model-aware-compaction raises a reply's totalTokens past the context window to force compaction.
			assistant([{ type: "thinking", thinking: "**Planning** plan" }, { type: "text", text: "answer" }, call("c1")], {
				timestamp: 50,
				usage: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0, totalTokens: 1_048_577, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			}),
			result("c1", "contents", "read", { timestamp: 51 }),
		];
		expect(new HistoryClaims(relabelled).digest(3)).toBe(new HistoryClaims(base).digest(3));
	});

	it.each([
		["user text", 0, user("other question")],
		["assistant text", 1, assistant([{ type: "text", text: "different" }, call("c1")])],
		["tool arguments", 1, assistant([{ type: "text", text: "answer" }, { ...call("c1"), arguments: { path: "other.ts" } }])],
		["result body", 2, result("c1", "changed")],
		["result error flag", 2, result("c1", "contents", "read", { isError: true })],
		["result image", 2, result("c1", "contents", "read", { content: [{ type: "text", text: "contents" }, IMAGE] })],
		["assistant provider", 1, assistant([{ type: "text", text: "answer" }, call("c1")], { provider: "anthropic" })],
	] as const)("changes when the %s changes, even at the same length", (_label, index, replacement) => {
		const edited = [...base];
		edited[index] = replacement;
		expect(new HistoryClaims(edited).digest(3)).not.toBe(new HistoryClaims(base).digest(3));
		expect(new HistoryClaims(edited).digest(index)).toBe(new HistoryClaims(base).digest(index));
	});
});

describe("request partitioning", () => {
	it("sends a trailing run of user messages as one live prompt", () => {
		const messages = [user("a"), assistant([{ type: "text", text: "b" }]), user("c"), user("d")];
		expect(partitionRequest(messages)).toEqual({ kind: "prompt", prior: messages.slice(0, 2), live: messages.slice(2) });
	});

	it("continues history that ends with tool results", () => {
		const messages = [user("a"), assistant([call("c1")]), result("c1", "r")];
		expect(partitionRequest(messages)).toEqual({ kind: "continue", prior: messages });
	});
});

describe("structured import", () => {
	it("attaches oversized user text in full beside its image", () => {
		const text = "π".repeat(100_000) + "TAIL";
		const message = user([{ type: "text", text }, IMAGE]);
		expect(importRecords([message])).toMatchObject([{ kind: "user", media: [
			{ mimeType: "text/plain", data: Buffer.from(text).toString("base64") },
			{ mimeType: IMAGE.mimeType, data: IMAGE.data },
		] }]);
	});
	it("keeps assistant text and attributed thinking ahead of its calls, in order", () => {
		const records = importRecords([assistant([
			{ type: "text", text: "before" }, call("c1"), { type: "thinking", thinking: "after call" }, { type: "text", text: "after" },
		], { provider: "anthropic" }), result("c1", "r")]);
		expect(records[0]).toEqual({
			kind: "assistant", text: "before\n[Pi recorded thinking from anthropic]\nafter call\nafter", calls: [imported("c1")], failed: false,
		});
	});

	it("lists a completed parallel batch's results in call order and moves user steering after them", () => {
		const records = importRecords([
			user("go"),
			assistant([call("c1"), call("c2")]),
			result("c2", "second"),
			user("steer"),
			result("c1", "first"),
			assistant([{ type: "text", text: "done" }], { stopReason: "stop" }),
		]);
		expect(records).toEqual([
			{ kind: "user", texts: ["go"], media: [] },
			{ kind: "assistant", text: "", calls: [imported("c1"), imported("c2")], failed: false },
			{ kind: "result", call: imported("c1"), text: "first", images: [], failed: false },
			{ kind: "result", call: imported("c2"), text: "second", images: [], failed: false },
			{ kind: "user", texts: ["steer"], media: [] },
			{ kind: "assistant", text: "done", calls: [], failed: false },
		]);
	});

	it("closes calls without a selected result with an explicit, non-successful missing-result error", () => {
		const records = importRecords([user("go"), assistant([call("c1"), call("c2")]), result("c2", "kept")]);
		expect(records.slice(2)).toEqual([
			{ kind: "result", call: imported("c1"), text: MISSING_RESULT_TEXT, images: [], failed: true },
			{ kind: "result", call: imported("c2"), text: "kept", images: [], failed: false },
		]);
	});

	it("keeps a result whose call is not selected as an inert attributed note with its images", () => {
		expect(importRecords([result("orphan", "body", "read", { content: [{ type: "text", text: "body" }, IMAGE] })])).toEqual([{
			kind: "note",
			text: "[Pi historical result from read, call orphan; no call in the selected history]\nbody",
			images: [{ mimeType: IMAGE.mimeType, data: IMAGE.data }],
		}]);
	});

	it("records a permission decision as a note rather than a callable tool", () => {
		const records = importRecords([
			assistant([call("perm", PERMISSION_TOOL_NAME)]),
			result("perm", "Permission denied.", PERMISSION_TOOL_NAME),
		]);
		expect(records).toEqual([
			{ kind: "assistant", text: "", calls: [], failed: false },
			{ kind: "note", text: "[Pi recorded an Antigravity permission decision]\nPermission denied.", images: [] },
		]);
	});

	it("keeps a failed reply's recoverable content and marks it failed", () => {
		expect(importRecords([assistant([{ type: "text", text: "partial" }], { stopReason: "aborted" })]))
			.toEqual([{ kind: "assistant", text: "partial", calls: [], failed: true }]);
	});

	it("keeps user text and image bytes in one record", () => {
		expect(importRecords([user([{ type: "text", text: "a" }, IMAGE, { type: "text", text: "b" }])]))
			.toEqual([{ kind: "user", texts: ["a", "b"], media: [{ mimeType: IMAGE.mimeType, data: IMAGE.data }] }]);
	});
});

describe("continuation admission", () => {
	const prompt = [user("use tool")];
	const slice = assistant([call("c1")]);
	const ledger: TurnLedger = { count: 1, digest: new HistoryClaims(prompt).digest(1), slice, instructions: "i" };
	const pending = new Map([["c1", "read"]]);

	it("delivers results only for the exact history and slice the prompt received", () => {
		const verdict = validateContinuation(ledger, [...prompt, slice, result("c1", "r")], pending);
		expect(verdict).toMatchObject({ kind: "deliver", count: 3, steering: [] });
	});

	it("delivers user messages Pi queued after the results as steering", () => {
		const verdict = validateContinuation(ledger, [...prompt, slice, result("c1", "r"), user("steer"), user("more")], pending);
		expect(verdict).toMatchObject({ kind: "deliver", count: 5, steering: [{ content: "steer" }, { content: "more" }] });
	});

	it.each([
		["the prefix changed", [user("other"), slice, result("c1", "r")]],
		["the slice changed", [...prompt, assistant([{ type: "text", text: "x" }, call("c1")]), result("c1", "r")]],
		["a user message arrived between the results", [...prompt, assistant([call("c1"), call("c2")]), result("c1", "r"), user("steer"), result("c2", "r")]],
		["a result is missing", [...prompt, slice]],
		["the result names another tool", [...prompt, slice, result("c1", "r", "write")]],
		["an extra result arrived", [...prompt, slice, result("c1", "r"), result("c9", "r")]],
	] as const)("rejects the callback when %s", (_label, messages) => {
		expect(validateContinuation(ledger, messages, pending).kind).toBe("reject");
	});

	it("rejects steering when only a permission decision could carry it", () => {
		const permissionSlice = assistant([call("p1", PERMISSION_TOOL_NAME)]);
		const permissionLedger: TurnLedger = { ...ledger, slice: permissionSlice };
		const messages = [...prompt, permissionSlice, result("p1", "Allowed.", PERMISSION_TOOL_NAME), user("steer")];
		expect(validateContinuation(permissionLedger, messages, new Map([["p1", PERMISSION_TOOL_NAME]])).kind).toBe("reject");
	});
});
