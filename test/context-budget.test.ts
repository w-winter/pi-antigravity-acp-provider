import type { Context, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";

import { buildContinuePrompt, buildLivePrompt, currentSystemInstructions, neutralizeSlashCommands } from "../src/stream/context.js";

const IMAGE = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
function user(content: UserMessage["content"], timestamp = 1): UserMessage {
	return { role: "user", content, timestamp };
}
function resourceText(block: unknown): string {
	const resource = (block as { resource?: { text?: string } }).resource;
	if (typeof resource?.text !== "string") throw new Error("expected text resource");
	return resource.text;
}

describe("live ACP prompt", () => {
	it("sends the current instructions once, before a visible request boundary", () => {
		const prompt = buildLivePrompt([user("ACTIVE_REQUEST")], "  REQUIRED_PROJECT_RULE  ");
		expect(resourceText(prompt[0])).toBe("# Pi session instructions\n\n  REQUIRED_PROJECT_RULE  ");
		expect(prompt.slice(1)).toEqual([
			{ type: "text", text: "\n\n---\n\n# Current Pi user request" },
			{ type: "text", text: "ACTIVE_REQUEST" },
		]);
	});

	it("sends only the request when native history already holds the instructions", () => {
		expect(buildLivePrompt([user([{ type: "text", text: "look" }, IMAGE])], undefined))
			.toEqual([{ type: "text", text: "look" }, IMAGE]);
	});

	it("never truncates the current request", () => {
		const long = "x".repeat(80_000);
		expect(buildLivePrompt([user(long)], undefined)).toEqual([{ type: "text", text: long }]);
	});

	it("joins a run of new user messages in order without dropping images", () => {
		expect(buildLivePrompt([user("first"), user([IMAGE, { type: "text", text: "second" }], 2)], undefined)).toEqual([
			{ type: "text", text: "first" },
			{ type: "text", text: "\n\n" },
			IMAGE,
			{ type: "text", text: "second" },
		]);
	});

	it("rejects a request with no supported content", () => {
		expect(() => buildLivePrompt([user([])], undefined)).toThrow("no supported content");
	});

	it("continues history that ends without a new user message using a bridge-authored input", () => {
		expect(buildContinuePrompt(undefined)).toEqual([{ type: "text", text: "Continue from the selected Pi history." }]);
		const prompt = buildContinuePrompt("RULES");
		expect(resourceText(prompt[0])).toContain("RULES");
		expect(prompt[1]).toEqual({ type: "text", text: "\n\n---\n\nContinue from the selected Pi history." });
	});

	it("rejects oversized instructions instead of silently truncating them", () => {
		const context: Context = { systemPrompt: "π".repeat(140_000), messages: [user("hello")] };
		expect(() => currentSystemInstructions(context)).toThrow("system instructions exceed");
	});
});

describe("slash command neutralization", () => {
	const ZWSP = "\u200B";
	const texts = (prompt: ReturnType<typeof buildLivePrompt>) =>
		prompt.flatMap((block) => block.type === "text" ? [block.text] : []);

	it("keeps a user's leading slash command as text agy will not run", () => {
		const [text] = texts(buildLivePrompt([user("/logout now")], undefined));
		expect(text).not.toMatch(/^\s*\//u);
		expect(text).toContain("/logout now");
	});

	it.each([
		["/logout", `${ZWSP}/logout`],
		["/USAGE", `${ZWSP}/USAGE`],
		["please\n/plan this", `please\n${ZWSP}/plan this`],
		["/plan /usage", `${ZWSP}/plan ${ZWSP}/usage`],
		["hi\u0085/plan x", `hi\u0085${ZWSP}/plan x`],
		["hi\u001f/plan", `hi\u001f${ZWSP}/plan`],
		["hi /plan\u0085x", `hi ${ZWSP}/plan\u0085x`],
		["hi /usage now", `hi ${ZWSP}/usage now`],
		["please read this:\n/plan is just text", `please read this:\n${ZWSP}/plan is just text`],
		["a /logout b", `a ${ZWSP}/logout b`],
	])("marks the bare slash command in %j", (input, expected) => {
		expect(neutralizeSlashCommands(input)).toBe(expected);
	});

	it.each(["/Users/me/a.ts", "see a /b/c", "https://x.y/z", "ls /tmp", "run /plan-x", "try /usages"])("leaves the path or URL %j untouched", (input) => {
		expect(neutralizeSlashCommands(input)).toBe(input);
	});

	it("neutralizes the request after the instruction resource", () => {
		const prompt = buildLivePrompt([user("/usage")], "RULES");
		expect(prompt[0]?.type).toBe("resource");
		expect(prompt.slice(1)).toEqual([{ type: "text", text: "\n\n---\n\n# Current Pi user request" }, { type: "text", text: `${ZWSP}/usage` }]);
	});

	it("neutralizes a request with images and keeps the images", () => {
		expect(buildLivePrompt([user([{ type: "text", text: "/plan x" }, IMAGE])], undefined))
			.toEqual([{ type: "text", text: `${ZWSP}/plan x` }, IMAGE]);
	});

	it("neutralizes a command split across text blocks", () => {
		const joined = texts(buildLivePrompt([user([{ type: "text", text: " " }, { type: "text", text: "/" }, { type: "text", text: "logout" }])], undefined)).join("");
		expect(joined.trim()).not.toMatch(/^\//u);
		expect(joined.replaceAll(ZWSP, "")).toBe(" /logout");
	});
});
