import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it } from "vitest";

import { boundedNdjsonStream } from "../src/acp/bounded-stream.js";

const encoder = new TextEncoder();

describe("boundedNdjsonStream", () => {
	it("parses split and coalesced frames", async () => {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('{"jsonrpc":"2.0","id":1,"res'));
				controller.enqueue(
					encoder.encode('ult":{}}\n{"jsonrpc":"2.0","method":"session/update","params":{}}\n'),
				);
				controller.close();
			},
		});
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toHaveLength(2);
		expect(values[0]).toMatchObject({ id: 1, result: {} });
	});

	it("ignores the exact Chromium browser reuse status line", async () => {
		const ignored: string[] = [];
		const input = bytes(
			'Opening in existing browser session.\r\n{"jsonrpc":"2.0","id":1,"result":{}}\n',
		);
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, {
			onCompatibilityNoise: (line) => ignored.push(line),
		});
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
		expect(ignored).toEqual(["Opening in existing browser session."]);
	});

	it("rejects malformed JSON", async () => {
		const input = bytes("not-json\n");
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const reader = stream.readable.getReader();
		await expect(reader.read()).rejects.toThrow("malformed JSON");
	});

	it("does not ignore similar non-protocol output", async () => {
		const input = bytes("Opening in existing browser session. unexpected\n");
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const reader = stream.readable.getReader();
		await expect(reader.read()).rejects.toThrow("malformed JSON");
	});

	it("rejects an oversized partial frame", async () => {
		const input = bytes("x".repeat(1_025));
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, { maxFrameBytes: 1_024 });
		const reader = stream.readable.getReader();
		await expect(reader.read()).rejects.toThrow("exceeds 1024 bytes");
	});

	it.each([false, true])("rejects an oversized tail immediately after a valid frame (closeOnProtocolError: %s)", async (closeOnProtocolError) => {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`{"jsonrpc":"2.0","id":1,"result":{}}\n${"x".repeat(1_025)}`));
			},
		});
		let protocolError: Error | undefined;
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, {
			maxFrameBytes: 1_024,
			closeOnProtocolError,
			onProtocolError: (error) => { protocolError = error; },
		});
		const reader = stream.readable.getReader();
		expect((await reader.read()).value).toMatchObject({ id: 1 });
		expect(protocolError?.message).toContain("exceeds 1024 bytes");
		if (closeOnProtocolError) expect((await reader.read()).done).toBe(true);
		else await expect(reader.read()).rejects.toThrow("exceeds 1024 bytes");
	});

	it("preserves a split frame after a burst of complete frames, including at EOF", async () => {
		const frames = Array.from({ length: 200 }, (_, id) => ({ jsonrpc: "2.0", id, result: {} }));
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				const batch = frames.map((frame) => JSON.stringify(frame)).join("\n");
				controller.enqueue(encoder.encode(batch.slice(0, -1)));
				controller.enqueue(encoder.encode("}"));
				controller.close();
			},
		});
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, { maxFrameBytes: 1_024 });
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toEqual(frames);
	});

	it("writes one NDJSON frame", async () => {
		const chunks: Uint8Array[] = [];
		const output = new WritableStream<Uint8Array>({ write: (chunk) => void chunks.push(chunk) });
		const stream = boundedNdjsonStream(output, bytes(""));
		const writer = stream.writable.getWriter();
		await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize" });
		writer.releaseLock();
		expect(new TextDecoder().decode(chunks[0])).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
	});
});

function bytes(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			if (text) controller.enqueue(encoder.encode(text));
			controller.close();
		},
	});
}
