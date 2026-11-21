import { describe, expect, it } from "vitest";

import { quotaFromPrompt } from "../src/status.js";
import { usageFromPrompt } from "../src/stream/usage.js";

describe("usageFromPrompt", () => {
	it("reads Gemini quota metadata without estimating", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			_meta: { quota: { token_count: { input_tokens: 11, output_tokens: 5 } } },
		});
		expect(usage).toMatchObject({ input: 11, output: 5, totalTokens: 16 });
	});

	it("maps ACP 1.5.0 usage without double-adding thoughtTokens or clamping net input", () => {
		const turn1 = usageFromPrompt({
			stopReason: "end_turn",
			usage: {
				inputTokens: 18918,
				outputTokens: 150,
				cachedReadTokens: 0,
				thoughtTokens: 145,
				totalTokens: 19068,
			},
		});
		expect(turn1).toMatchObject({
			input: 18918,
			output: 150,
			reasoning: 145,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 19068,
		});

		const multiInference = usageFromPrompt({
			stopReason: "end_turn",
			usage: {
				inputTokens: 2506,
				outputTokens: 300,
				cachedReadTokens: 16877,
				thoughtTokens: 100,
				totalTokens: 19683,
			},
		});
		expect(multiInference).toMatchObject({
			input: 2506,
			output: 300,
			reasoning: 100,
			cacheRead: 16877,
			cacheWrite: 0,
			totalTokens: 19683,
		});
	});

	it("maps standard ACP cache and thought counters consistently with totalTokens", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			usage: {
				inputTokens: 20,
				outputTokens: 8,
				cachedReadTokens: 5,
				cachedWriteTokens: 2,
				thoughtTokens: 3,
				totalTokens: 28,
			},
		});
		expect(usage).toMatchObject({
			input: 13,
			output: 8,
			cacheRead: 5,
			cacheWrite: 2,
			reasoning: 3,
			totalTokens: 28,
		});
	});

	it("matches agy 1.4.3 totals: input includes cached tokens, output excludes thoughts", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			usage: { inputTokens: 128638, cachedReadTokens: 79242, outputTokens: 219, thoughtTokens: 12249, totalTokens: 141106 },
		});
		expect(usage).toMatchObject({ input: 49396, cacheRead: 79242, output: 12468, reasoning: 12249, totalTokens: 141106 });
	});

	it("never clamps net input to zero when totalTokens is omitted", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			usage: {
				inputTokens: 500,
				cachedReadTokens: 1200,
				outputTokens: 80,
				thoughtTokens: 50,
			} as unknown as NonNullable<Parameters<typeof usageFromPrompt>[0]["usage"]>,
		});
		expect(usage).toMatchObject({
			input: 500,
			cacheRead: 1200,
			output: 80,
			reasoning: 50,
			totalTokens: 1780,
		});
	});

	it("extracts quota metadata when the server supplies it", () => {
		expect(
			quotaFromPrompt({
				stopReason: "end_turn",
				_meta: {
					quota: {
						remainingQueries: 12,
						queryLimit: 100,
						resetTimestamp: 1_800_000_000,
						tier: "pro",
					},
				},
			}),
		).toMatchObject({ remaining: 12, limit: 100, tier: "pro" });
	});

	it("rejects malformed counts to zero", () => {
		const usage = usageFromPrompt({
			stopReason: "end_turn",
			_meta: { quota: { token_count: { input_tokens: -1, output_tokens: "9" } } },
		});
		expect(usage.totalTokens).toBe(0);
	});
});
