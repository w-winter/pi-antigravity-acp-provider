import { AntigravityAcpError } from "../acp/errors.js";
import type { ContextMeasurement } from "../acp/session-store.js";
import { importedAssistantText, type ConversationMessage } from "../history.js";
import type { Binding } from "../turn.js";

// Fresh sessions used about 12,100 tokens on Helium and 16,100 on Sonnet and Opus before Pi tools.
const GEMINI_BASE_TOKENS = 13_000;
const CLAUDE_BASE_TOKENS = 17_000;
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
	binding: Pick<Binding, "modelId" | "bridge">,
): void {
	const startup = binding.modelId.startsWith("claude-") ? CLAUDE_BASE_TOKENS : GEMINI_BASE_TOKENS;
	const base = measured?.tokens ?? startup + bytesToTokens(binding.bridge?.declarationBytes ?? 0);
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
	for (const message of messages) {
		if (message.role === "assistant") {
			bytes += byteLength(importedAssistantText(message));
			for (const block of message.content) {
				if (block.type === "toolCall") bytes += byteLength(block.name) + byteLength(JSON.stringify(block.arguments));
			}
			continue;
		}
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
	return bytesToTokens(bytes) + images * IMAGE_TOKENS + mediaTokens;
}

function bytesToTokens(bytes: number): number {
	return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}
