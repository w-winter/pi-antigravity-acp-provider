import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { z } from "zod";

import { AntigravityAcpError } from "./acp/errors.js";
import { PROVIDER_ID } from "./models.js";

export const ATTACH_MEDIA = "attach_media";
const MEDIA_MESSAGE = "antigravity-acp:media";
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // agy acp's inline media limit
const CLIP_TYPES = {
	wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg",
	mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
} as const;
const MIME_TYPES = { ...CLIP_TYPES, pdf: "application/pdf" } as const;
const PROBE = z.object({
	streams: z.array(z.object({ codec_type: z.string() })),
	format: z.object({ duration: z.coerce.number().positive() }),
});
const DATA = z.string().min(1).max(4 * Math.ceil(MAX_MEDIA_BYTES / 3));
const PAGE_COUNT = z.number().int().positive();
const MEDIA = z.discriminatedUnion("mimeType", [
	z.object({ mimeType: z.enum(Object.values(CLIP_TYPES)), data: DATA, seconds: z.number().positive() }),
	z.object({ mimeType: z.literal(MIME_TYPES.pdf), data: DATA, pages: PAGE_COUNT }),
]);
export type MediaAttachment = z.infer<typeof MEDIA>;

/** Only Antigravity's request carries the bytes saved with this Pi custom message. */
export type AntigravityUserMessage = UserMessage & { antigravityMedia?: MediaAttachment };

export function validateMedia(message: UserMessage): void {
	if ("antigravityMedia" in message && !MEDIA.safeParse(message.antigravityMedia).success) {
		throw new AntigravityAcpError("invalid_input", "Invalid Antigravity media attachment. Attach the original file again.");
	}
}

export function mediaBlock(media: MediaAttachment): ContentBlock {
	const { mimeType, data } = media;
	if (mimeType.startsWith("audio/")) return { type: "audio", mimeType, data };
	const kind = mimeType === MIME_TYPES.pdf ? "pdf" : "video";
	return { type: "resource", resource: { uri: `urn:pi:antigravity-acp:${kind}/${crypto.randomUUID()}`, mimeType, blob: data } };
}

async function pdfPages(pi: ExtensionAPI, file: string, signal?: AbortSignal): Promise<number> {
	const result = await pi.exec("qpdf", ["--show-npages", file], signal ? { signal } : undefined);
	const pages = PAGE_COUNT.safeParse(Number(result.stdout.trim()));
	if (result.code !== 0 || !pages.success) throw new Error("Cannot inspect PDF. Check that it opens without a password and qpdf is on PATH.");
	return pages.data;
}

async function probeDuration(pi: ExtensionAPI, file: string, mimeType: string, signal?: AbortSignal): Promise<number> {
	const result = await pi.exec("ffprobe", [
		"-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "wav,mp3,mov,aac,flac,ogg,matroska",
		"-show_entries", "stream=codec_type:format=duration", "-of", "json", "-i", file,
	], signal ? { signal } : undefined);
	if (result.code !== 0) throw new Error("Cannot inspect media. Check the file and that ffprobe is on PATH.");
	const probe = PROBE.safeParse(JSON.parse(result.stdout));
	const kind = mimeType.split("/")[0];
	if (!probe.success || !probe.data.streams.some(stream => stream.codec_type === kind)) {
		throw new Error("Expected a playable " + kind + " file with a known duration.");
	}
	return probe.data.format.duration;
}

export async function attachMedia(
	pi: ExtensionAPI, ctx: ExtensionContext, input: string, source: "command" | "tool", signal?: AbortSignal,
): Promise<string> {
	if (ctx.model?.provider !== PROVIDER_ID) throw new Error("Select an Antigravity ACP model before attaching media.");
	const ext = path.extname(input).slice(1).toLowerCase();
	const mimeType = Object.entries(MIME_TYPES).find(([suffix]) => suffix === ext)?.[1];
	if (!mimeType) throw new Error(`Expected a local media file: ${Object.keys(MIME_TYPES).join(", ")}.`);
	const file = await realpath(input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : path.resolve(ctx.cwd, input));
	if (source === "tool" && (!ctx.hasUI || !await ctx.ui.confirm("Attach media to Antigravity?",
		`Send ${file} to Antigravity and save a copy in this Pi session?`, signal ? { signal } : undefined))) {
		throw new Error("Media attachment denied. You can attach it with /antigravity-acp attach <path>.");
	}
	signal?.throwIfAborted();
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || !stat.size || stat.size > MAX_MEDIA_BYTES) throw new Error("Select a nonempty media file up to 20 MiB.");
		const metadata = mimeType === MIME_TYPES.pdf
			? { mimeType, pages: await pdfPages(pi, file, signal) }
			: { mimeType, seconds: await probeDuration(pi, file, mimeType, signal) };
		signal?.throwIfAborted();
		const bytes = Buffer.alloc(stat.size);
		const { bytesRead } = await handle.read(bytes);
		if (bytesRead !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) throw new Error("Media changed during attachment. Try again.");
		signal?.throwIfAborted();
		const content = `Antigravity attachment: ${path.basename(file)} (${mimeType})`;
		const details: MediaAttachment = { ...metadata, data: bytes.toString("base64") };
		// agy omits audio in MCP results. Pi queues this message after the tool result for native ACP steering.
		pi.sendMessage({ customType: MEDIA_MESSAGE, content, display: true, details });
		return content;
	} finally {
		await handle.close();
	}
}

export function registerMedia(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ATTACH_MEDIA,
		label: "Attach media",
		description: "Ask the user to attach a local PDF, audio or video file to this Antigravity turn. Use only for files the user wants analyzed.",
		parameters: Type.Object({ path: Type.String({ minLength: 1 }) }),
		exposure: "model-only",
		defaultActive: false,
		executionMode: "sequential",
		async execute(_id, args, signal, _onUpdate, ctx) {
			const text = await attachMedia(pi, ctx, args.path, "tool", signal);
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.on("context_with_system", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID) return;
		for (const [index, message] of event.messages.entries()) {
			if (message.role !== "custom" || message.customType !== MEDIA_MESSAGE) continue;
			const user = { role: "user" as const, content: message.content, timestamp: message.timestamp, antigravityMedia: message.details };
			event.messages[index] = user;
		}
	});
}
