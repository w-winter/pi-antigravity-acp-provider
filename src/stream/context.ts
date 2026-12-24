import type { ContentBlock, InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import { getCurrentSystemPrompt, type Context } from "@earendil-works/pi-ai";

import { AntigravityAcpError } from "../acp/errors.js";
import { mediaBlock, type AntigravityUserMessage } from "../media.js";

const MAX_INSTRUCTION_BYTES = 256 * 1024;
const REQUEST_HEADING = "# Current Pi user request";
const REQUEST_BOUNDARY = "\n\n---\n\n";
const MESSAGE_SEPARATOR = "\n\n";
/** Bridge-authored input when the selected history ends without a new user message. */
export const CONTINUE_INPUT = "Continue from the selected Pi history.";
/**
 * agy runs `/plan` when it is matched per text block at the start or after (Python) whitespace, and `/logout`
 * and `/usage` only on the joined, stripped text of all text blocks. U+200B before the slash stops it.
 * agy 1.4.3 strips U+200B, leading or mid-line, after slash parsing and before the model and the transcript,
 * so the marker never reaches the model or its tool arguments; mid-line `/usage` and `/logout` are not
 * intercepted, but marking them is harmless.
 */
const SLASH_COMMAND = /(^|[\s\x1c-\x1f\x85])\/(?=(?:plan|usage|logout)(?:[\s\x1c-\x1f\x85]|$))/giu;
const LEADING_SPACE = /^[\s\x1c-\x1f\x85]*/u;

export function neutralizeSlashCommands(text: string): string {
	return text.replace(SLASH_COMMAND, "$1\u200B/");
}

/** Marks a slash that starts the user's joined text, even when split across blocks. */
function neutralizeLeadingSlash(blocks: ContentBlock[]): void {
	for (const block of blocks) {
		if (block.type !== "text") continue;
		const start = LEADING_SPACE.exec(block.text)![0].length;
		if (start === block.text.length) continue;
		if (block.text[start] === "/") block.text = `${block.text.slice(0, start)}\u200B${block.text.slice(start)}`;
		return;
	}
}

/** Instructions are never silently truncated or counted as consumed by a tool continuation. */
export function currentSystemInstructions(context: Context): string {
	const prompt = getCurrentSystemPrompt(context.messages) || context.systemPrompt || "";
	if (Buffer.byteLength(prompt, "utf8") > MAX_INSTRUCTION_BYTES) {
		throw new AntigravityAcpError("invalid_input", `Pi system instructions exceed ${MAX_INSTRUCTION_BYTES} bytes; reduce them rather than truncating instructions`);
	}
	return prompt;
}

/**
 * The single ACP prompt that extends native history which already holds the
 * selected prior conversation. `instructions` is included only when that
 * history has not received the current Pi instructions. A run of several new
 * user messages is sent as one prompt in order.
 */
export function buildLivePrompt(live: readonly AntigravityUserMessage[], instructions: string | undefined): ContentBlock[] {
	const prompt: ContentBlock[] = [];
	if (instructions) {
		prompt.push(contextResource("context", `# Pi session instructions\n\n${instructions}`));
		// agy flattens a resource and the following text into one string, so the request needs a visible boundary.
		prompt.push({ type: "text", text: `${REQUEST_BOUNDARY}${REQUEST_HEADING}` });
	}
	const request: ContentBlock[] = [];
	live.forEach((message, index) => {
		if (index > 0) request.push({ type: "text", text: MESSAGE_SEPARATOR });
		if (message.antigravityMedia) request.push(mediaBlock(message.antigravityMedia));
		if (!Array.isArray(message.content)) {
			if (message.content.length > 0) request.push({ type: "text", text: neutralizeSlashCommands(message.content) });
			return;
		}
		for (const block of message.content) {
			if (block.type === "text") request.push({ type: "text", text: neutralizeSlashCommands(block.text) });
			else request.push({ type: "image", data: block.data, mimeType: block.mimeType });
		}
	});
	neutralizeLeadingSlash(request);
	if (request.length === 0) throw new AntigravityAcpError("invalid_input", "User message has no supported content");
	prompt.push(...request);
	return prompt;
}

/** Bridge input that starts a new turn after history ending in an assistant reply or tool results. */
export function buildContinuePrompt(instructions: string | undefined): ContentBlock[] {
	const prompt: ContentBlock[] = [];
	if (instructions) prompt.push(contextResource("context", `# Pi session instructions\n\n${instructions}`));
	prompt.push({ type: "text", text: `${instructions ? REQUEST_BOUNDARY : ""}${CONTINUE_INPUT}` });
	return prompt;
}

function contextResource(kind: string, text: string): ContentBlock {
	return { type: "resource", resource: {
		uri: `urn:pi:antigravity-acp:${kind}/${crypto.randomUUID()}`,
		mimeType: "text/markdown", text,
	} };
}

/** Text resources can be sent as text. Binary input needs the advertised ACP capability. */
export function adaptPromptToCapabilities(prompt: ContentBlock[], initialize: InitializeResponse): ContentBlock[] {
	const capabilities = initialize.agentCapabilities?.promptCapabilities;
	const output: ContentBlock[] = [];
	for (const block of prompt) {
		if (block.type === "image" && capabilities?.image !== true) {
			throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise image input");
		}
		if (block.type === "audio" && capabilities?.audio !== true) {
			throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise audio input");
		}
		if (block.type === "resource" && capabilities?.embeddedContext !== true) {
			const resource = block.resource;
			if ("blob" in resource) throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise embedded video input");
			output.push({ type: "text", text: resource.text });
			continue;
		}
		output.push(block);
	}
	return output;
}
