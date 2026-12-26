import { convertToLlm, SessionManager, type ExtensionCommandContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { registerAntigravityAcp } from "../extensions/index.js";
import { HistoryClaims, conversationMessages, importRecords, partitionRequest } from "../src/history.js";
import { FALLBACK_MODELS } from "../src/models.js";
import { adaptPromptToCapabilities, buildLivePrompt } from "../src/stream/context.js";
import { assertContextFits } from "../src/stream/context-budget.js";
import { createFakeContext, createFakeExtensionApi } from "./helpers/fake-extension-api.js";
import { testHistory } from "./helpers/native-history.js";

function setup() {
	const history = testHistory();
	const pi = createFakeExtensionApi(new Map());
	const manager = SessionManager.inMemory(history.root);
	const ctx = {
		...createFakeContext({ sessionId: manager.getSessionId(), cwd: history.root }),
		model: FALLBACK_MODELS[0]!, signal: undefined,
		ui: { notify: vi.fn(), select: vi.fn(), confirm: vi.fn(async () => true) },
	};
	const fixture: Pick<ExtensionToolContext, "cwd" | "hasUI" | "model" | "signal"> & {
		ui: Pick<ExtensionToolContext["ui"], "notify" | "confirm">;
	} = ctx;
	// SAFETY: Both registered attachment handlers use just the context fields in the typed fixture.
	const host = fixture as ExtensionCommandContext & ExtensionToolContext;
	const file = (name: string) => path.join(history.root, name);
	// The CLI reads media metadata. File bytes below are opaque test markers.
	pi.api.exec = vi.fn(async (command: string, args: string[]) => {
		if (command === "qpdf") {
			const valid = args.at(-1)?.endsWith("brief.pdf");
			return { code: valid ? 0 : 2, stdout: valid ? "10\n" : "", stderr: "", killed: false, truncated: false };
		}
		const video = path.basename(args.at(-1)!) === "test video.mp4";
		const probe = { streams: [{ codec_type: video ? "video" : "audio" }], format: { duration: "60", format_name: video ? "mov,mp4,m4a,3gp,3g2,mj2" : "wav" } };
		return { code: 0, stdout: JSON.stringify(probe), stderr: "", killed: false, truncated: false };
	});
	pi.api.sendMessage = (message) => { manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); };
	registerAntigravityAcp(pi.api, undefined, history);
	const attach = (name: string) => pi.commands.get("antigravity-acp")!.handler("attach " + name, host);
	const request = (path = "a.wav") => pi.tools.get("attach_media")!.execute("call", { path }, undefined, undefined, host);
	async function projected(provider = "antigravity-acp") {
		const messages = manager.buildSessionProjection().messages;
		await pi.emit("context_with_system", { messages }, { ...ctx, model: { provider } });
		return conversationMessages({ messages: convertToLlm(messages) });
	}
	onTestFinished(async () => {
		await pi.emit("session_shutdown", { reason: "quit" }, ctx);
		fs.rmSync(history.root, { recursive: true, force: true });
	});
	return { pi, ctx, manager, file, attach, projected, request };
}

describe("Antigravity attachments", () => {
	it("sends a confirmed PDF, budgets its pages and replays its saved bytes only for Antigravity", async () => {
		const { ctx, file, projected, request, attach, manager } = setup();
		fs.writeFileSync(file("bad.pdf"), "not a PDF");
		await attach("bad.pdf");
		expect(manager.getEntries()).toEqual([]);
		fs.writeFileSync(file("brief.pdf"), "original PDF");
		const result = await request("brief.pdf");
		expect(ctx.ui.confirm).toHaveBeenCalledOnce();
		fs.writeFileSync(file("brief.pdf"), "changed");
		const data = Buffer.from("original PDF").toString("base64");
		expect(JSON.stringify(result)).not.toContain(data);
		const messages = await projected();
		const input = partitionRequest(messages);
		if (input.kind !== "prompt") throw new Error("Missing attachment");
		expect(buildLivePrompt(input.live, undefined)).toMatchObject([
			{ type: "resource", resource: { mimeType: "application/pdf", blob: data } },
			{ type: "text" },
		]);
		expect(importRecords(messages)).toMatchObject([{ kind: "user", media: [{ mimeType: "application/pdf", data }] }]);
		expect(() => assertContextFits(20_000, null, messages, undefined, { modelId: "gemini-helium", bridge: undefined })).toThrow(/context window/u);
		expect(JSON.stringify(await projected("pi-claude"))).not.toContain(data);
	});

	it("sends native audio and video in order and replays the original bytes after the file changes", async () => {
		const { file, attach, projected, manager } = setup();
		fs.writeFileSync(file("a.wav"), "audio bytes");
		fs.writeFileSync(file("test video.mp4"), "video bytes");
		await attach("a.wav");
		await attach("test video.mp4");
		fs.writeFileSync(file("a.wav"), "edited");
		manager.appendMessage({ role: "user", content: "Compare them", timestamp: 1 });
		const messages = await projected();
		const input = partitionRequest(messages);
		if (input.kind !== "prompt") throw new Error("Expected live user input");
		const prompt = buildLivePrompt(input.live, undefined);
		const audio = Buffer.from("audio bytes").toString("base64");
		const video = Buffer.from("video bytes").toString("base64");
		expect(prompt.filter(block => block.type !== "text")).toMatchObject([
			{ type: "audio", mimeType: "audio/wav", data: audio },
			{ type: "resource", resource: { mimeType: "video/mp4", blob: video } },
		]);
		expect(prompt.at(-1)).toEqual({ type: "text", text: "Compare them" });
		expect(importRecords(messages).slice(0, 2)).toMatchObject([
			{ kind: "user", media: [{ mimeType: "audio/wav", data: audio }] },
			{ kind: "user", media: [{ mimeType: "video/mp4", data: video }] },
		]);
		expect(() => assertContextFits(14_000, null, messages, undefined, { modelId: "gemini-helium", bridge: undefined })).toThrow(/context window/u);
		const other = await projected("pi-claude");
		expect(JSON.stringify(other)).not.toContain(audio);
		expect(JSON.stringify(other)).not.toContain(video);
		const digest = new HistoryClaims(messages).digest(1);
		expect(new HistoryClaims(other).digest(1)).not.toBe(digest);
		await attach("a.wav");
		expect(new HistoryClaims((await projected()).slice(-1)).digest(1)).not.toBe(digest);
	});

	it("delivers an approved tool request as native user input, not a base64 tool result", async () => {
		const { file, ctx, projected, request } = setup();
		fs.writeFileSync(file("a.wav"), "test clip");
		const result = await request();
		expect(ctx.ui.confirm).toHaveBeenCalledOnce();
		const data = Buffer.from("test clip").toString("base64");
		expect(JSON.stringify(result)).not.toContain(data);
		const input = partitionRequest(await projected());
		if (input.kind !== "prompt") throw new Error("Missing attachment");
		expect(buildLivePrompt(input.live, undefined)).toContainEqual({ type: "audio", mimeType: "audio/wav", data });
	});

	it("rejects unsupported ACP inputs instead of discarding a clip", () => {
		const init = { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } };
		expect(() => adaptPromptToCapabilities([{ type: "audio", data: "YQ==", mimeType: "audio/wav" }], init)).toThrow(/audio/u);
		const resource = { uri: "file:///test.mp4", mimeType: "video/mp4", blob: "Yg==" };
		expect(() => adaptPromptToCapabilities([{ type: "resource", resource }], init)).toThrow(/video|embedded/u);
	});

	it("does not read denied agent attachments or accept invalid user files", async () => {
		const { pi, file, ctx, attach, manager, request } = setup();
		fs.writeFileSync(file("a.wav"), "test");
		ctx.ui.confirm.mockResolvedValue(false);
		await expect(request()).rejects.toThrow(/denied|declined/iu);
		fs.writeFileSync(file("empty.wav"), "");
		fs.writeFileSync(file("note.txt"), "not media");
		fs.truncateSync(file("a.wav"), 21 * 1024 * 1024);
		for (const name of ["empty.wav", "note.txt", "a.wav"]) await attach(name);
		expect(pi.api.exec).not.toHaveBeenCalled();
		expect(manager.getEntries()).toEqual([]);
		expect(ctx.ui.notify).toHaveBeenCalledTimes(3);
	});
});
