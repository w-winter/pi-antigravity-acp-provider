import { AntigravityAcpError } from "../acp/errors.js";
import { declaredPiTool } from "../acp/native-tools.js";
import type { ContextMeasurement } from "../acp/session-store.js";
import { importedAssistantText, type ConversationMessage } from "../history.js";
import type { Binding } from "../turn.js";

// agy's first-request estimate includes about 17k for the standard agent, even when Gemini reports only 12k.
const AGENT_TOKENS = 17_000;
// Native message token estimates include the role, USER_REQUEST tags and tool-call formatting.
const MESSAGE_TOKENS = 5;
const USER_TAG_TOKENS = 11;
const TOOL_CALL_TOKENS = 52;
/**
 * Antigravity estimated imported prose at about one token per three bytes, 1.6 times the model's own count.
 * Code tokenizes at close to this rate, so it bounds content the model has not yet measured.
 */
const BYTES_PER_TOKEN = 3;
/** Pi's own allowance for one image. */
const IMAGE_TOKENS = 1_200;
// Gemini's published estimates, using the high-resolution video rate including audio.
const AUDIO_TOKENS_PER_SECOND = 32;
const VIDEO_TOKENS_PER_SECOND = 300;

/**
 * Fails before Antigravity receives a request whose conversation would exceed `contextWindow`. Antigravity
 * replaces the history of a conversation that grows past its limit with its own summary; this error reads
 * as a context overflow instead, so Pi compacts and retries first.
 *
 * `measured` covers the first `measured.count` messages of `conversation`, the history Antigravity will hold
 * once the request is delivered. Later messages and `instructions` sent with the request are estimated, as is
 * Antigravity's own prompt when nothing has been measured.
 */
export function assertContextFits(
	contextWindow: number,
	measured: ContextMeasurement | null,
	conversation: readonly ConversationMessage[],
	instructions: string | undefined,
	binding: Pick<Binding, "bridge">,
): void {
	const base = measured?.tokens ?? AGENT_TOKENS + bytesToTokens(binding.bridge?.declarationBytes ?? 0);
	const added = estimateTokens(conversation.slice(measured?.count ?? 0)) + bytesToTokens(byteLength(instructions ?? ""));
	const projected = base + added;
	if (projected <= contextWindow) return;
	throw new AntigravityAcpError(
		"context_overflow",
		`This request would bring the Antigravity conversation to about ${projected} tokens, which exceeds the context window of ${contextWindow} tokens`,
	);
}

function estimateTokens(messages: readonly ConversationMessage[]): number {
	let bytes = 0;
	let images = 0;
	let mediaTokens = 0;
	let framing = messages.length * MESSAGE_TOKENS;
	for (const message of messages) {
		if (message.role === "assistant") {
			bytes += byteLength(importedAssistantText(message));
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				framing += TOOL_CALL_TOKENS;
				bytes += byteLength(declaredPiTool(block.name)) + byteLength(JSON.stringify(block.arguments));
			}
			continue;
		}
		if (message.role === "user") framing += USER_TAG_TOKENS;
		if (message.role === "user" && message.antigravityMedia) {
			const media = message.antigravityMedia;
			if (media.mimeType === "application/pdf") images += media.pages;
			else mediaTokens += Math.ceil(media.seconds * (media.mimeType.startsWith("audio/") ? AUDIO_TOKENS_PER_SECOND : VIDEO_TOKENS_PER_SECOND));
		}
		if (!Array.isArray(message.content)) {
			bytes += byteLength(message.content);
			continue;
		}
		for (const block of message.content) {
			if (block.type === "text") bytes += byteLength(block.text);
			else if (block.type === "image") images += 1;
		}
	}
	return bytesToTokens(bytes) + framing + images * IMAGE_TOKENS + mediaTokens;
}

function bytesToTokens(bytes: number): number {
	return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}
