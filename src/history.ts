import type {
	AssistantMessage,
	Context,
	ImageContent,
	JsonValue,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";

import { MISSING_RESULT_TEXT, needsResultAttachment } from "./acp/native-contract.js";
import type { ImportCall, ImportMedia, ImportRecord } from "./acp/native-history.js";
import { validateMedia, type AntigravityUserMessage } from "./media.js";
import { PERMISSION_TOOL_NAME } from "./constants.js";
import { mcpToolName } from "./mcp/bridge.js";
import { currentSystemInstructions } from "./stream/context.js";
import type { NativeToolsMode } from "./config.js";

/** A model-visible conversation message; system messages carry instructions and are tracked separately. */
export type ConversationMessage = AntigravityUserMessage | AssistantMessage | ToolResultMessage;

/** How a request extends the selected history. */
export type RequestInput =
	/** Ends with a run of new user messages, sent together as one live prompt. */
	| { kind: "prompt"; prior: ConversationMessage[]; live: AntigravityUserMessage[] }
	/** Ends with assistant or tool-result history and needs a bridge-authored continuation input. */
	| { kind: "continue"; prior: ConversationMessage[] };

const CLAIM_VERSION = "pi-antigravity-history-v1";
export const EMPTY_HISTORY_DIGEST = createHash("sha256").update(CLAIM_VERSION).digest("hex");

export function conversationMessages(context: Context): ConversationMessage[] {
	return context.messages.filter((message): message is ConversationMessage => {
		if (message.role === "user") validateMedia(message);
		return message.role !== "system";
	});
}

export function instructionsDigest(context: Context, nativeTools: NativeToolsMode): string {
	return createHash("sha256").update(nativeTools).update("\n").update(currentSystemInstructions(context)).digest("hex");
}

export function partitionRequest(messages: readonly ConversationMessage[]): RequestInput {
	const live: AntigravityUserMessage[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "user") break;
		live.unshift(message);
	}
	if (live.length > 0) return { kind: "prompt", prior: messages.slice(0, messages.length - live.length), live };
	return { kind: "continue", prior: [...messages] };
}

/**
 * Chained digests of history prefixes: `digest(n)` identifies the first `n`
 * messages. The fingerprint ignores timestamps, usage, signatures and assistant
 * thinking text, which display extensions rewrite on every request; it covers
 * roles, order, user and assistant text, media, tool calls and results.
 */
export class HistoryClaims {
	private readonly digests = [EMPTY_HISTORY_DIGEST];

	constructor(private readonly messages: readonly ConversationMessage[]) {}

	get length(): number {
		return this.messages.length;
	}

	digest(count: number): string {
		if (!Number.isSafeInteger(count) || count < 0 || count > this.messages.length) {
			throw new RangeError(`History prefix ${count} is outside 0..${this.messages.length}`);
		}
		while (this.digests.length <= count) {
			const index = this.digests.length - 1;
			this.digests.push(extendDigest(this.digests[index]!, this.messages[index]!));
		}
		return this.digests[count]!;
	}
}

export function extendDigest(digest: string, message: ConversationMessage): string {
	return createHash("sha256").update(digest).update("\n").update(messageClaim(message)).digest("hex");
}

/** The JSON-shaped projection of a message that its claim digests. */
type ClaimValue = JsonValue | readonly ClaimValue[] | { readonly [key: string]: ClaimValue | undefined };

export function messageClaim(message: ConversationMessage): string {
	return createHash("sha256").update(canonicalJson(claimValue(message))).digest("hex");
}

function claimValue(message: ConversationMessage): ClaimValue {
	switch (message.role) {
		case "user":
			return {
				role: "user", content: Array.isArray(message.content) ? message.content.map(contentClaim) : message.content,
				media: message.antigravityMedia,
			};
		case "assistant":
			return {
				role: "assistant",
				provider: message.provider,
				model: message.model,
				content: message.content.flatMap((block): ClaimValue[] => {
					if (block.type === "text") return [{ type: "text", text: block.text }];
					if (block.type === "toolCall") return [{ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments }];
					return [];
				}),
			};
		case "toolResult":
			return {
				role: "toolResult",
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: message.content.map(contentClaim),
				isError: message.isError,
				// Rebuild from before an oversized result if a previous import stored its text inline.
				textAttachment: needsResultAttachment(resultText(message), message.isError) ? true : undefined,
			};
	}
}

function contentClaim(block: TextContent | ImageContent): ClaimValue {
	return block.type === "text" ? { type: "text", text: block.text } : { type: "image", mimeType: block.mimeType, data: block.data };
}

function canonicalJson(value: ClaimValue): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value instanceof Object) {
		return `{${Object.entries(value)
			.flatMap(([key, child]): Array<[string, ClaimValue]> => child === undefined ? [] : [[key, child]])
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

/**
 * Converts selected Pi history into native import records. Applies the
 * approved import-only normalizations: a completed tool batch lists its results
 * in call order, followed by any user messages Pi recorded inside the batch.
 * Calls without a selected result get an explicit missing-result error, and a
 * result without a selected call becomes an attributed inert note.
 */
export function importRecords(conversation: readonly ConversationMessage[]): ImportRecord[] {
	const records: ImportRecord[] = [];
	for (let index = 0; index < conversation.length; index++) {
		const message = conversation[index]!;
		if (message.role === "user") {
			records.push(userRecord(message));
		} else if (message.role === "toolResult") {
			records.push(orphanNote(message));
		} else {
			const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
			const bridged = calls.filter((call) => call.name !== PERMISSION_TOOL_NAME);
			records.push(assistantRecord(message, bridged.map(importCall)));
			if (calls.length === 0) continue;
			let end = index + 1;
			while (end < conversation.length && conversation[end]!.role !== "assistant") end++;
			records.push(...batchRecords(calls, conversation.slice(index + 1, end)));
			index = end - 1;
		}
	}
	return records;
}

function batchRecords(calls: readonly ToolCall[], following: readonly ConversationMessage[]): ImportRecord[] {
	const pending = new Map<string, ToolResultMessage>();
	const later: ImportRecord[] = [];
	const ids = new Set(calls.map((call) => call.id));
	for (const message of following) {
		if (message.role === "toolResult" && ids.has(message.toolCallId) && !pending.has(message.toolCallId)) {
			pending.set(message.toolCallId, message);
		} else if (message.role === "toolResult") {
			later.push(orphanNote(message));
		} else if (message.role === "user") {
			later.push(userRecord(message));
		}
	}
	const results: ImportRecord[] = [];
	for (const call of calls) {
		const result = pending.get(call.id);
		if (call.name === PERMISSION_TOOL_NAME) {
			if (result) results.push({ kind: "note", text: `[Pi recorded an Antigravity permission decision]\n${resultText(result)}`, images: [] });
			continue;
		}
		results.push(result
			? { kind: "result", call: importCall(call), text: resultText(result), images: images(result.content), failed: result.isError }
			: { kind: "result", call: importCall(call), text: MISSING_RESULT_TEXT, images: [], failed: true });
	}
	return [...results, ...later];
}

function userRecord(message: AntigravityUserMessage): ImportRecord {
	const media: ImportMedia[] = [];
	if (message.antigravityMedia) {
		const { mimeType, data } = message.antigravityMedia;
		media.push({ mimeType, data });
	}
	if (!Array.isArray(message.content)) return { kind: "user", texts: [message.content], media };
	const texts = message.content.flatMap((block) => block.type === "text" ? [block.text] : []);
	return { kind: "user", texts, media: [...media, ...images(message.content)] };
}

function assistantRecord(message: AssistantMessage, calls: ImportCall[]): ImportRecord {
	const text = message.content.flatMap((block) => {
		if (block.type === "text") return block.text ? [block.text] : [];
		if (block.type === "thinking") {
			return block.thinking && !block.redacted ? [`[Pi recorded thinking from ${message.provider}]\n${block.thinking}`] : [];
		}
		return [];
	}).join("\n");
	return { kind: "assistant", text, calls, failed: message.stopReason === "error" || message.stopReason === "aborted" };
}

function orphanNote(message: ToolResultMessage): ImportRecord {
	return {
		kind: "note",
		text: `[Pi historical result from ${message.toolName}, call ${message.toolCallId}; no call in the selected history]\n${resultText(message)}`,
		images: images(message.content),
	};
}

function importCall(call: ToolCall): ImportCall {
	return { id: call.id, mcpName: mcpToolName(call.name), argumentsJson: JSON.stringify(call.arguments) };
}

function resultText(message: ToolResultMessage): string {
	return message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
}

function images(content: readonly (TextContent | ImageContent)[]): ImportMedia[] {
	return content.flatMap((block) => block.type === "image" ? [{ mimeType: block.mimeType, data: block.data }] : []);
}
