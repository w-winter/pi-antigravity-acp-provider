import type { ContentBlock, InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import { getCurrentSystemMessage, getSystemMessageText, type Context } from "@earendil-works/pi-ai";

import { AntigravityAcpError } from "../acp/errors.js";
import { MAX_USER_TEXT_BYTES } from "../acp/native-contract.js";
import { mediaBlock, type AntigravityUserMessage } from "../media.js";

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

/** agy flattens text resources into the same user message as the following text blocks. */
function promptTextBytes(blocks: readonly ContentBlock[]): number {
	let bytes = 0;
	for (const block of blocks) {
		if (block.type === "text") bytes += Buffer.byteLength(block.text);
		if (block.type === "resource" && "text" in block.resource) {
			bytes += Buffer.byteLength(`Content of ${block.resource.uri}:\n${block.resource.text}\n`);
		}
	}
	return bytes;
}

/** Oversized requests enter native history before the live continuation so agy sees the whole message. */
export function needsPromptImport(live: readonly AntigravityUserMessage[], instructions?: string): boolean {
	return live.length > 0 && promptTextBytes(buildLivePrompt(live, instructions)) > MAX_USER_TEXT_BYTES;
}

/** Instructions must fit even when all user content is imported separately. */
export function currentSystemInstructions(context: Context): string {
	const head = getCurrentSystemMessage(context.messages);
	if (head?.sections) {
		// Pi re-adds these sections at the end after a provider switch. Restore Pi's build order before hashing and sending.
		head.sections = { preamble: null, tools: null, rules: null, docs: null, ...head.sections };
	}
	const prompt = (head && getSystemMessageText(head)) || context.systemPrompt || "";
	if (promptTextBytes(buildContinuePrompt(prompt)) > MAX_USER_TEXT_BYTES) {
		throw new AntigravityAcpError("invalid_input", "Pi system instructions exceed Antigravity's single-message limit. Shorten the instructions and retry.");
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
			if ("blob" in resource) throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise embedded video or PDF input");
			output.push({ type: "text", text: resource.text });
			continue;
		}
		output.push(block);
	}
	return output;
}
