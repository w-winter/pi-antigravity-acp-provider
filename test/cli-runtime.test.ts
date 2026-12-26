import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as config from "../src/config.js";
import {
	QUALIFIED_CLI_RELEASE,
	checkCliRuntimeUpdate,
	ensureCliRuntimeReady,
	resolveCliRuntime,
	updateCliRuntime,
} from "../src/acp/cli-runtime.js";
import { pinFixtureDigests, skipOneDay, useQualifiedPlatform, useRuntimeUpdates, useTemporaryHome } from "./helpers/qualified-cli.js";

const realCreateHash = crypto.createHash;
const payload = Buffer.from("qualified executable fixture");
let home: string;
let root: string;
let archive: Buffer;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let latestVersion: string;
let mode: config.RuntimeUpdateMode;
let pinned: Map<string, string>;
let binaryHash: string;
let restorePlatform: () => void;

function sha512(data: Buffer): string {
	return realCreateHash("sha512").update(data).digest("hex");
}

function makeArchive(layout: "regular" | "extra" | "symlink" | "traversal" = "regular"): Buffer {
	const input = fs.mkdtempSync(path.join(home, "archive-"));
	if (layout === "symlink") fs.symlinkSync("../outside", path.join(input, "antigravity"));
	else fs.writeFileSync(path.join(input, "antigravity"), payload);
	fs.writeFileSync(path.join(input, "extra"), "unexpected");
	fs.mkdirSync(path.join(input, "nested"));
	return execFileSync("tar", [
		"-czf", "-", "-P", "-C", layout === "traversal" ? path.join(input, "nested") : input,
		layout === "traversal" ? "../antigravity" : "antigravity", ...(layout === "extra" ? ["extra"] : []),
	]);
}

beforeEach(() => {
	restorePlatform = useQualifiedPlatform();
	home = useTemporaryHome("cli-runtime-test-");
	root = path.join(home, ".local", "opt", "pi-antigravity-acp");
	archive = makeArchive();
	binaryHash = realCreateHash("sha256").update(payload).digest("hex");
	// Qualify tiny fixtures at the cryptographic boundary; production pins stay unchanged.
	pinned = new Map([[sha512(archive), QUALIFIED_CLI_RELEASE.archiveSha512], [binaryHash, QUALIFIED_CLI_RELEASE.binarySha256]]);
	pinFixtureDigests(pinned);
	mode = "automatic";
	useRuntimeUpdates(() => mode);
	latestVersion = QUALIFIED_CLI_RELEASE.version;
	fetchMock = vi.fn<typeof fetch>(async (url) => {
		if (url === QUALIFIED_CLI_RELEASE.archiveUrl) return new Response(new Uint8Array(archive));
		return Response.json({
			version: latestVersion,
			url: latestVersion === QUALIFIED_CLI_RELEASE.version
				? QUALIFIED_CLI_RELEASE.archiveUrl
				: "https://storage.googleapis.com/antigravity-public/future.tar.gz",
			sha512: latestVersion === QUALIFIED_CLI_RELEASE.version ? QUALIFIED_CLI_RELEASE.archiveSha512 : "a".repeat(128),
		});
	});
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	restorePlatform();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	fs.rmSync(home, { recursive: true, force: true });
});

describe("qualified CLI installation", () => {
	it("resolves only an explicitly selected, verified provider-owned executable", async () => {
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
		expect(fetchMock).not.toHaveBeenCalled();
		const result = await updateCliRuntime();
		expect(result).toEqual({
			version: QUALIFIED_CLI_RELEASE.version, changed: true,
			binary: path.join(root, "versions", QUALIFIED_CLI_RELEASE.binarySha256, "agy"),
		});
		expect(resolveCliRuntime()).toEqual({
			command: result.binary, version: QUALIFIED_CLI_RELEASE.version,
			contractId: QUALIFIED_CLI_RELEASE.contractId,
			binarySha256: QUALIFIED_CLI_RELEASE.binarySha256,
		});
		for (const file of [root, path.dirname(result.binary), result.binary]) {
			expect(fs.statSync(file).mode & 0o077).toBe(0);
		}
		fs.writeFileSync(result.binary, "tampered");
		expect(() => resolveCliRuntime()).toThrow(/SHA-256/);
	});

	it("keeps the verified upgrade available when an older Pi process selects its own CLI", async () => {
		const previous = realCreateHash("sha256").update("previous release").digest("hex");
		const selection = path.join(root, "selected.json");
		fs.mkdirSync(root, { recursive: true, mode: 0o700 });
		fs.writeFileSync(selection, JSON.stringify(previous), { mode: 0o600 });
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
		const verified = archive;
		archive = Buffer.from("corrupt download");
		await expect(ensureCliRuntimeReady()).rejects.toThrow(/SHA-512/);
		expect(JSON.parse(fs.readFileSync(selection, "utf8"))).toBe(previous);

		archive = verified;
		await updateCliRuntime();
		fs.writeFileSync(selection, JSON.stringify(previous), { mode: 0o600 });
		fetchMock.mockClear();
		expect(resolveCliRuntime().binarySha256).toBe(QUALIFIED_CLI_RELEASE.binarySha256);
		await expect(ensureCliRuntimeReady()).resolves.toEqual({ kind: "ready" });
		expect(fetchMock).not.toHaveBeenCalled();
		expect(JSON.parse(fs.readFileSync(selection, "utf8"))).toBe(previous);
	});

	it("leaves ambient user binaries and the standalone runtime untouched", async () => {
		const userBinary = path.join(home, ".local", "bin", "agy");
		const standalone = path.join(home, ".local", "opt", "agy-acp", "current");
		fs.mkdirSync(path.dirname(userBinary), { recursive: true });
		fs.mkdirSync(standalone, { recursive: true });
		fs.writeFileSync(userBinary, "user runtime");
		await ensureCliRuntimeReady();
		expect(fs.readFileSync(userBinary, "utf8")).toBe("user runtime");
		expect(fs.readdirSync(standalone)).toEqual([]);
		expect(fs.existsSync(path.join(home, ".gemini"))).toBe(false);
	});

	it("rejects archive hash mismatch before extraction or selection", async () => {
		archive = Buffer.from("untrusted archive");
		await expect(updateCliRuntime()).rejects.toThrow(/SHA-512/);
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
		expect(fs.readdirSync(path.join(root, "versions"))).toEqual([]);
	});

	it.each(["extra", "symlink", "traversal"] as const)("rejects a verified archive with %s members", async (layout) => {
		archive = makeArchive(layout);
		pinned.set(sha512(archive), QUALIFIED_CLI_RELEASE.archiveSha512);
		await expect(updateCliRuntime()).rejects.toThrow(/archive.*(member|file)/i);
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
	});

	it("rejects executable hash mismatch after archive verification", async () => {
		pinned.delete(binaryHash);
		await expect(updateCliRuntime()).rejects.toThrow(/SHA-256/);
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
	});

	it("leaves no partial selection on publication failure and can retry the verified payload", async () => {
		const rename = fs.renameSync;
		const renameMock = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (to === path.join(root, `selected-${QUALIFIED_CLI_RELEASE.contractId}.json`)) throw new Error("publication interrupted");
			return rename(from, to);
		});
		await expect(updateCliRuntime()).rejects.toThrow(/publication interrupted/);
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
		renameMock.mockRestore();
		fetchMock.mockClear();
		await expect(updateCliRuntime()).resolves.toMatchObject({ version: QUALIFIED_CLI_RELEASE.version, changed: true });
		expect(fetchMock.mock.calls.some(([url]) => url === QUALIFIED_CLI_RELEASE.archiveUrl)).toBe(false);
	});

	it("rejects a selected version directory redirected to an ambient binary", async () => {
		const { binary } = await updateCliRuntime();
		const directory = path.dirname(binary);
		const ambient = path.join(home, "user-runtime");
		fs.renameSync(directory, ambient);
		fs.symlinkSync(ambient, directory);
		expect(() => resolveCliRuntime()).toThrow(/directory/);
	});

	it("does not publish an interrupted download", async () => {
		fetchMock.mockImplementation(async (url) => {
			if (url === QUALIFIED_CLI_RELEASE.archiveUrl) {
				return new Response(new ReadableStream({
					start(controller) { controller.error(new Error("download interrupted")); },
				}));
			}
			return Response.json({
				version: QUALIFIED_CLI_RELEASE.version, url: QUALIFIED_CLI_RELEASE.archiveUrl, sha512: QUALIFIED_CLI_RELEASE.archiveSha512,
			});
		});
		await expect(updateCliRuntime()).rejects.toThrow(/download interrupted/);
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
		expect(fs.readdirSync(path.join(root, "versions"))).toEqual([]);
	});

	it("shares immutable payloads across concurrent installers", async () => {
		const results = await Promise.all([updateCliRuntime(), updateCliRuntime()]);
		expect(results.map(({ changed }) => changed).sort()).toEqual([false, true]);
		expect(fs.readdirSync(path.join(root, "versions"))).toEqual([QUALIFIED_CLI_RELEASE.binarySha256]);
	});

	it("does not execute or redownload an installed binary", async () => {
		await updateCliRuntime();
		fetchMock.mockClear();
		await expect(updateCliRuntime()).resolves.toMatchObject({ changed: false });
		expect(fetchMock.mock.calls.some(([url]) => url === QUALIFIED_CLI_RELEASE.archiveUrl)).toBe(false);
	});

	it("rejects unsupported install platforms explicitly", async () => {
		Object.defineProperty(process, "arch", { value: "x64" });
		await expect(updateCliRuntime()).rejects.toMatchObject({ code: "history_unsupported" });
		expect(() => resolveCliRuntime()).toThrow(/darwin\/x64/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("CLI update eligibility", () => {
	it("reports an unqualified latest release as pending and installs only the pinned release", async () => {
		latestVersion = "99.0.0";
		await expect(checkCliRuntimeUpdate()).resolves.toEqual({
			installedVersion: undefined, latestVersion: "99.0.0", approvedVersion: QUALIFIED_CLI_RELEASE.version,
			pendingVersion: "99.0.0", updateAvailable: true, managed: true,
		});
		await expect(ensureCliRuntimeReady()).resolves.toEqual({
			kind: "ready-with-pending-release", runningVersion: QUALIFIED_CLI_RELEASE.version, pendingVersion: "99.0.0",
		});
		expect(fetchMock.mock.calls.filter(([url]) => url === QUALIFIED_CLI_RELEASE.archiveUrl)).toHaveLength(1);
		await expect(checkCliRuntimeUpdate()).resolves.toMatchObject({ updateAvailable: false });
	});

	it("uses the daily cache unless forced or expired", async () => {
		await checkCliRuntimeUpdate();
		await checkCliRuntimeUpdate();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await checkCliRuntimeUpdate(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		skipOneDay();
		await checkCliRuntimeUpdate();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	// Every turn checks readiness, so an installed release must not wait on the update manifest.
	it.each(["automatic", "notify", "manual"] as const)("retains a working install without network in %s mode", async (updateMode) => {
		await updateCliRuntime();
		mode = updateMode;
		fetchMock.mockClear();
		skipOneDay();
		await expect(ensureCliRuntimeReady()).resolves.toEqual({ kind: "ready" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each(["notify", "manual"] as const)("bootstraps a missing install in %s mode", async (updateMode) => {
		mode = updateMode;
		await expect(ensureCliRuntimeReady()).resolves.toEqual({ kind: "ready" });
		expect(resolveCliRuntime().version).toBe(QUALIFIED_CLI_RELEASE.version);
	});

	it("retains a working qualified install during a metadata outage", async () => {
		await updateCliRuntime();
		fetchMock.mockRejectedValue(new Error("offline"));
		skipOneDay();
		await expect(ensureCliRuntimeReady()).resolves.toEqual({ kind: "ready" });
		await expect(checkCliRuntimeUpdate(true)).rejects.toMatchObject({ code: "spawn" });
	});

	it("compares manifest versions numerically and rejects malformed ones", async () => {
		latestVersion = "1.6.100";
		await expect(checkCliRuntimeUpdate()).resolves.toMatchObject({ pendingVersion: "1.6.100" });
		latestVersion = "1.6.1";
		await expect(checkCliRuntimeUpdate(true)).resolves.toMatchObject({ pendingVersion: undefined });
		latestVersion = "latest";
		await expect(checkCliRuntimeUpdate(true)).rejects.toThrow(/Invalid Antigravity ACP version/);
	});

	it("rejects official metadata that conflicts with the pinned release", async () => {
		fetchMock.mockResolvedValue(Response.json({
			version: QUALIFIED_CLI_RELEASE.version, url: QUALIFIED_CLI_RELEASE.archiveUrl, sha512: "0".repeat(128),
		}));
		await expect(updateCliRuntime()).rejects.toThrow(/qualified release/);
		expect(() => resolveCliRuntime()).toThrow(/not installed/i);
	});
});
