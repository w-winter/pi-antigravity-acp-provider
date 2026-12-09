import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	NativeSessionCatalog,
	resolveProviderConfigRoot,
	type GenerationRecord,
	type HistoryReceipt,
} from "../src/acp/session-store.js";

const roots: string[] = [];
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	if (originalPiCodingAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-catalog-"));
	roots.push(root);
	return root;
}

function generation(nativeSessionId: string, piSessionId = "pi-1"): GenerationRecord {
	return {
		nativeSessionId,
		owner: { kind: "pi-file", piSessionId, sessionFile: `/sessions/${piSessionId}.jsonl`, cwd: "/work" },
		contractId: "contract",
		source: null,
		acpModelId: "gemini-3.8-flash",
		lastActive: 1,
	};
}

const receipt = (count: number): HistoryReceipt => ({
	count,
	digest: `digest-${count}`,
	instructions: "instructions",
	boundary: { steps: count * 2, generators: count, executors: count },
	measured: null,
	at: count,
});

describe("native session catalogue", () => {
	it("publishes, replaces and removes generations by native identity", () => {
		const root = tempRoot();
		const catalog = new NativeSessionCatalog(root);
		catalog.publish(generation("11111111-1111-4111-8111-111111111111"));
		catalog.publish({ ...generation("11111111-1111-4111-8111-111111111111"), acpModelId: "replaced" });
		catalog.publish(generation("22222222-2222-4222-8222-222222222222", "pi-2"));
		const reopened = new NativeSessionCatalog(root);
		expect(reopened.generations().map((record) => [record.nativeSessionId, record.acpModelId])).toEqual([
			["11111111-1111-4111-8111-111111111111", "replaced"],
			["22222222-2222-4222-8222-222222222222", "gemini-3.8-flash"],
		]);
		reopened.remove("11111111-1111-4111-8111-111111111111");
		expect(catalog.generations().map((record) => record.nativeSessionId)).toEqual(["22222222-2222-4222-8222-222222222222"]);
	});

	it("leaves the previous version's sessions.json alone, so its writes cannot erase generations", () => {
		const root = tempRoot();
		const legacy = path.join(root, "sessions.json");
		fs.writeFileSync(legacy, JSON.stringify([{ piSessionId: "old", acpSessionId: "old-acp" }]));
		const catalog = new NativeSessionCatalog(root);
		catalog.publish(generation("11111111-1111-4111-8111-111111111111"));
		// A 0.1.21 process rewrites its own pointer array.
		fs.writeFileSync(legacy, "[]\n");
		expect(catalog.generations()).toHaveLength(1);
		expect(JSON.parse(fs.readFileSync(legacy, "utf8"))).toEqual([]);
	});

	it("rejects an unrecognized catalogue instead of treating it as empty", () => {
		const root = tempRoot();
		fs.writeFileSync(path.join(root, "native-sessions.json"), JSON.stringify({ version: 3, generations: [] }));
		expect(() => new NativeSessionCatalog(root).generations()).toThrow(/Unrecognized native session catalogue/u);
	});

	it("keeps receipts in order, ignores one unterminated crash line, and rejects other corruption", () => {
		const root = tempRoot();
		const catalog = new NativeSessionCatalog(root);
		const id = "11111111-1111-4111-8111-111111111111";
		catalog.appendReceipt(id, receipt(2));
		catalog.appendReceipt(id, receipt(4));
		const file = path.join(root, "native-history", `${id}.jsonl`);
		fs.appendFileSync(file, "{\"count\":6,\"dig");
		expect(catalog.receipts(id).map((entry) => entry.count)).toEqual([2, 4]);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		fs.writeFileSync(file, `${JSON.stringify(receipt(2))}\nnot json\n`);
		expect(() => catalog.receipts(id)).toThrow(/Malformed native history receipt/u);
	});

	it("forgets generations on logout without deleting receipts or reseeding them", () => {
		const root = tempRoot();
		const catalog = new NativeSessionCatalog(root);
		const id = "11111111-1111-4111-8111-111111111111";
		catalog.publish(generation(id));
		catalog.appendReceipt(id, receipt(2));
		catalog.clear();
		expect(new NativeSessionCatalog(root).generations()).toEqual([]);
		expect(JSON.parse(fs.readFileSync(path.join(root, "native-sessions.json"), "utf8"))).toEqual({ version: 2, generations: [] });
		expect(catalog.receipts(id)).toHaveLength(1);
	});

	it("follows PI_CODING_AGENT_DIR and keeps profiles isolated", () => {
		const root = tempRoot();
		delete process.env.PI_CODING_AGENT_DIR;
		expect(resolveProviderConfigRoot()).toBe(path.join(os.homedir(), ".pi", "agent", "antigravity-acp-provider"));
		process.env.PI_CODING_AGENT_DIR = path.join(root, "one");
		new NativeSessionCatalog().publish(generation("11111111-1111-4111-8111-111111111111"));
		process.env.PI_CODING_AGENT_DIR = path.join(root, "two");
		expect(new NativeSessionCatalog().generations()).toEqual([]);
		expect(fs.existsSync(path.join(root, "one", "antigravity-acp-provider", "native-sessions.json"))).toBe(true);
	});
});
