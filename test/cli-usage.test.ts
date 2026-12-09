import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityAccount, type AccountHost } from "../src/account.js";
import { QUALIFIED_CLI_RELEASE } from "../src/acp/cli-runtime.js";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { parseCliUsageQuota, readCliUsage } from "../src/acp/usage-quota.js";
import { installQualifiedCli, pinFixtureDigests, sha256, useQualifiedPlatform, useTemporaryHome } from "./helpers/qualified-cli.js";

const groups = [
	{ name: "Gemini Models", description: "Synthetic limits", buckets: [
		{ id: "weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.86, reset_time: "2026-12-14T19:20:21Z" },
		{ id: "short", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.91, reset_time: "2026-12-09T15:48:21Z" },
	] },
	{ name: "Claude and GPT models", description: "Synthetic limits", buckets: [
		{ id: "other", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
	] },
];
const reply = JSON.stringify({ conversation_id: "", status: "success", response: "Synthetic usage", usage: {},
	command: { name: "usage", data: { description: "Synthetic quota", groups } } });
const expectedGroups = [
	{ displayName: "Gemini Models", buckets: [
		{ window: "weekly", remainingFraction: 0.86, resetTime: "2026-12-14T19:20:21Z" },
		{ window: "5h", remainingFraction: 0.91, resetTime: "2026-12-09T15:48:21Z" },
	] },
	{ displayName: "Claude and GPT models", buckets: [{ window: "weekly", remainingFraction: 1 }] },
];

function setup(readUsage = vi.fn(async () => reply)) {
	let epoch = 0;
	const host: AccountHost = {
		ensureAgent: false,
		epoch: () => epoch,
		assertActive: vi.fn(),
		assertEpoch: (started) => { if (started !== epoch) throw new Error("Runtime closed"); },
		createConnection: vi.fn(() => { throw new Error("Quota must not create an ACP connection"); }),
		readUsage,
	};
	return { account: new AntigravityAccount(host), host, readUsage, advanceEpoch: () => { epoch++; } };
}

afterEach(() => { vi.clearAllMocks(); });


describe("native CLI usage command", () => {
	let home: string;
	let restorePlatform: () => void;
	const pinned = new Map<string, string>();
	beforeEach(() => {
		restorePlatform = useQualifiedPlatform();
		home = useTemporaryHome("cli-usage-");
		pinFixtureDigests(pinned);
	});
	afterEach(() => {
		restorePlatform();
		vi.restoreAllMocks();
		pinned.clear();
		fs.rmSync(home, { recursive: true, force: true });
	});

	/** Installs a shell script as the verified `agy`. */
	function installAgy(script: string): void {
		pinned.set(sha256(script), QUALIFIED_CLI_RELEASE.binarySha256);
		installQualifiedCli(home, script);
	}

	it("runs only `agy usage --json`, with the updater turned off", async () => {
		const probe = path.join(home, "probe.json");
		installAgy(`#!/bin/sh\nprintf '{"args":"%s","noUpdate":"%s"}' "$*" "$AGY_CLI_DISABLE_AUTO_UPDATE" > '${probe}'\ncat <<'EOF'\n${reply}\nEOF\n`);
		expect((await readCliUsage()).trim()).toBe(reply);
		expect(JSON.parse(fs.readFileSync(probe, "utf8"))).toEqual({ args: "usage --json", noUpdate: "1" });
	});

	it("redacts failed command output, including stderr", async () => {
		installAgy("#!/bin/sh\necho 'private@example.test token' >&2\necho secret\nexit 3\n");
		await expect(readCliUsage()).rejects.toThrow("Antigravity quota unavailable: CLI usage command failed");
		await expect(readCliUsage()).rejects.not.toThrow(/private@|secret|token/u);
		await expect(readCliUsage()).rejects.not.toHaveProperty("cause");
	});
});

describe("native CLI usage", () => {
	it("maps structured limits and optional resets at the JSON boundary", () => {
		expect(parseCliUsageQuota(reply, 123)).toEqual({ at: 123, groups: expectedGroups });
	});
	it.each([
		"not JSON: private@example.test",
		JSON.stringify({ command: { name: "usage", data: { groups: [{ name: "Private", buckets: [{ window: "weekly", remaining_fraction: "secret" }] }] } } }),
		JSON.stringify({ command: { name: "other", data: { groups } } }),
		JSON.stringify({ command: { name: "usage", data: { groups: [{ name: "Private", buckets: [{ window: "weekly", remaining_fraction: 1.1 }] }] } } }),
		JSON.stringify({ command: { name: "usage", data: { groups: [{ name: "Private", buckets: [{ window: "weekly", remaining_fraction: 1, reset_time: "tomorrow" }] }] } } }),
	])("rejects malformed output without echoing its contents", (value) => {
		expect(() => parseCliUsageQuota(value)).toThrow("Invalid Antigravity CLI usage JSON");
		try { parseCliUsageQuota(value); } catch (error) {
			expect(String(error)).not.toMatch(/private@|Private|secret|tomorrow/u);
		}
	});
	it("reports empty groups as unavailable", () => {
		expect(() => parseCliUsageQuota(JSON.stringify({ command: { name: "usage", data: { groups: [] } } })))
			.toThrow("Antigravity quota unavailable: CLI usage returned no quota groups");
	});
	it("shares and caches quota without an ACP session or model turn", async () => {
		const { account, host, readUsage } = setup();
		const [first, second] = await Promise.all([account.quota(undefined), account.quota(undefined)]);
		expect(first.groups).toEqual(expectedGroups);
		expect(second).toBe(first);
		expect(await account.quota(undefined)).toBe(first);
		expect(readUsage).toHaveBeenCalledOnce();
		expect(host.createConnection).not.toHaveBeenCalled();
		account.clearQuota();
		await account.quota(undefined);
		expect(readUsage).toHaveBeenCalledTimes(2);
	});
	it("does not cancel shared native usage when one caller aborts", async () => {
		let finish!: (value: string) => void;
		const readUsage = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
		const { account } = setup(readUsage);
		const controller = new AbortController();
		const aborted = account.quota(undefined, controller.signal);
		const shared = account.quota(undefined);
		controller.abort();
		await expect(aborted).rejects.toMatchObject({ code: "aborted" });
		finish(reply);
		expect((await shared).groups).toEqual(expectedGroups);
		expect(readUsage).toHaveBeenCalledOnce();
	});
	it("rejects stale native results and does not cache them", async () => {
		let finish!: (value: string) => void;
		const readUsage = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
		const { account, advanceEpoch } = setup(readUsage);
		const stale = account.quota(undefined);
		advanceEpoch();
		finish(reply);
		await expect(stale).rejects.toThrow("Runtime closed");
		readUsage.mockResolvedValue(reply);
		expect((await account.quota(undefined)).groups).toEqual(expectedGroups);
		expect(readUsage).toHaveBeenCalledTimes(2);
	});
	it("propagates unavailable usage and retries rather than caching a failure", async () => {
		const readUsage = vi.fn(async () => reply).mockRejectedValueOnce(new Error("Quota unavailable"));
		const { account } = setup(readUsage);
		await expect(account.quota(undefined)).rejects.toThrow("Quota unavailable");
		expect((await account.quota(undefined)).groups).toEqual(expectedGroups);
		expect(readUsage).toHaveBeenCalledTimes(2);
	});
});

describe("native account logout", () => {
	const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	/** A connection to the synthetic ACP agent and the methods that agent received. */
	function agentConnection(scenario?: string) {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-logout-"));
		roots.push(root);
		const log = path.join(root, "calls.jsonl");
		fs.writeFileSync(log, "");
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(), command: process.execPath, args: scenario ? [fakeAgent, scenario] : [fakeAgent],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
		});
		// SAFETY: every line is an entry the fake agent wrote with a method field.
		const methods = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { method: string }).method);
		return { connection, methods, close: vi.spyOn(connection, "close") };
	}

	it("initializes a short-lived connection, logs out, and closes it", async () => {
		const { account, host } = setup();
		const { connection, methods, close } = agentConnection();
		vi.mocked(host.createConnection).mockReturnValue(connection);
		await account.logout();
		expect(methods()).toEqual(["initialize", "logout"]);
		expect(close).toHaveBeenCalled();
	});
	it("closes after logout failure and propagates it", async () => {
		const { account, host } = setup();
		const { connection, close } = agentConnection("logout-fail");
		vi.mocked(host.createConnection).mockReturnValue(connection);
		await expect(account.logout()).rejects.toThrow("Logout unavailable");
		expect(close).toHaveBeenCalled();
	});
	it("closes after initialization fails without logging out", async () => {
		const { account, host } = setup();
		const { connection, methods, close } = agentConnection("malformed-output");
		vi.mocked(host.createConnection).mockReturnValue(connection);
		await expect(account.logout()).rejects.toThrow();
		expect(methods()).not.toContain("logout");
		expect(close).toHaveBeenCalled();
	});
});
