import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	latestManifestRelease,
	parseTrustedRuntimeManifest,
	readBundledRuntimeManifest,
	RUNTIME_MANIFEST_URL,
	type RuntimeReleaseAsset,
} from "../src/acp/runtime-manifest.js";
import * as runtimeManifest from "../src/acp/runtime-manifest.js";
import { QUALIFIED_RUNTIMES } from "../src/acp/native-contract.js";
import { resolveAntigravityAcpLaunch } from "../src/acp/antigravity.js";
import {
	activeNativeContract,
	checkAntigravityAcpUpdate,
	ensureAntigravityAcpReady,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";

const manifest = readBundledRuntimeManifest();
const approved = latestManifestRelease(manifest);
const platform = "darwin-x86_64";
const asset = approved.platforms[platform]!;
const originalPlatform = process.platform;
const originalArch = process.arch;
const pendingVersion = "999.0.0";
const pendingArchive = "https://dl.google.com/agy-extensions/releases/pending-999.0.0.zip";
let home: string;
let root: string;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
	Object.defineProperty(process, "platform", { value: "darwin" });
	Object.defineProperty(process, "arch", { value: "x64" });
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acp-runtime-updates-")));
	root = path.join(home, ".local", "opt", "agy-acp");
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.stubEnv("HOME", home);
	vi.stubEnv("GEMINI_HOME", path.join(home, ".gemini"));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent"));
	vi.stubEnv("AGY_ACP_BIN", "");
	vi.stubEnv("PATH", "");
	fetchMock = vi.fn<typeof fetch>(async (url) => {
		if (url === RUNTIME_MANIFEST_URL) return Response.json(manifest);
		if (String(url).endsWith("/antigravity-acp/agent.json")) {
			return Response.json({
				version: pendingVersion,
				distribution: { binary: { [platform]: { archive: pendingArchive } } },
			});
		}
		if (url === asset.archive) return new Response("corrupt archive");
		throw new Error(`Unexpected download: ${String(url)}`);
	});
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	Object.defineProperty(process, "platform", { value: originalPlatform });
	Object.defineProperty(process, "arch", { value: originalArch });
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	fs.rmSync(home, { recursive: true, force: true });
});

// Real signed metadata and installer paths, but no network or executable launches.
// Sparse files model an already verified release without allocating large payloads.
function seedRelease(
	directory: string,
	version = approved.version,
	releaseAsset: RuntimeReleaseAsset = version === approved.version ? asset : { ...asset, archiveSha256: "a".repeat(64) },
	key = platform,
): string {
	fs.mkdirSync(directory, { recursive: true });
	for (const [name, bytes] of [[releaseAsset.binaryName, releaseAsset.binaryBytes], [releaseAsset.harnessName, releaseAsset.harnessBytes]] as const) {
		const file = path.join(directory, name);
		fs.closeSync(fs.openSync(file, "w", 0o755));
		fs.truncateSync(file, bytes);
	}
	fs.writeFileSync(path.join(directory, "install-integrity.json"), JSON.stringify({
		archive: releaseAsset.archive,
		archiveSha256: releaseAsset.archiveSha256,
		archiveBytes: releaseAsset.archiveBytes,
		binaryName: releaseAsset.binaryName,
		binaryBytes: releaseAsset.binaryBytes,
		harnessName: releaseAsset.harnessName,
		harnessBytes: releaseAsset.harnessBytes,
		version,
		platform: key,
		installedAt: new Date().toISOString(),
	}));
	return path.join(directory, releaseAsset.binaryName);
}

function archiveRequests(): string[] {
	return fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("https://dl.google.com/"));
}

describe("explicit updates during signed catalog lag", () => {
	it("reports pending approval separately from an installable approved release", async () => {
		await expect(checkAntigravityAcpUpdate(true)).resolves.toMatchObject({
			latestVersion: pendingVersion,
			approvedVersion: approved.version,
			approvalPending: true,
			updateAvailable: true,
			managed: true,
		});
		expect(archiveRequests()).toEqual([]);
	});

	it.each([undefined, "1.0.0"])("activates an approved cached release with installed version %s", async (installedVersion) => {
		if (installedVersion) seedRelease(path.join(root, "current"), installedVersion);
		const binary = seedRelease(path.join(root, "versions", asset.archiveSha256));
		const progress = vi.fn();

		await expect(updateAntigravityAcpRuntime(progress)).resolves.toEqual({
			version: approved.version, changed: true, binary,
		});

		expect(progress).toHaveBeenCalledWith(expect.stringContaining(
			`${pendingVersion} is awaiting a signed runtime manifest; using approved release ${approved.version}`,
		));
		expect(fs.realpathSync(path.join(root, "current"))).toBe(path.dirname(binary));
		expect(archiveRequests()).toEqual([]);
	});

	it.each([approved.version, "998.0.0"])("retains an installed runtime at %s without downgrading", async (version) => {
		const binary = seedRelease(path.join(root, "current"), version);
		const before = JSON.parse(fs.readFileSync(path.join(root, "current", "install-integrity.json"), "utf8"));

		await expect(updateAntigravityAcpRuntime()).resolves.toEqual({ version, changed: false, binary });

		expect(JSON.parse(fs.readFileSync(path.join(root, "current", "install-integrity.json"), "utf8"))).toEqual(before);
		expect(archiveRequests()).toEqual([]);
	});

	it.each([undefined, "1.0.0"])("enforces signed download size without replacing installed version %s", async (installedVersion) => {
		const recordPath = path.join(root, "current", "install-integrity.json");
		if (installedVersion) seedRelease(path.join(root, "current"), installedVersion);
		const before = installedVersion ? fs.readFileSync(recordPath, "utf8") : undefined;

		await expect(updateAntigravityAcpRuntime()).rejects.toThrow("download size did not match its signed manifest");

		expect(archiveRequests()).toEqual([asset.archive]);
		if (before) expect(fs.readFileSync(recordPath, "utf8")).toBe(before);
		else expect(fs.existsSync(path.join(root, "current"))).toBe(false);
		expect(fs.readdirSync(path.join(root, "versions"))).toEqual([]);
	});

	it("rejects tampered remote metadata and falls back only to the signed bundled catalog", async () => {
		const tampered = structuredClone(manifest);
		latestManifestRelease(tampered).platforms[platform]!.archiveSha256 = "0".repeat(64);
		fetchMock.mockImplementationOnce(async () => Response.json(tampered));

		await expect(updateAntigravityAcpRuntime()).rejects.toThrow("download size did not match its signed manifest");
		expect(archiveRequests()).toEqual([asset.archive]);
		expect(fs.existsSync(path.join(root, "runtime-manifest-cache.json"))).toBe(false);
		expect(fs.existsSync(path.join(root, "current"))).toBe(false);
	});
});

describe("managed runtime qualification", () => {
	const qualified = QUALIFIED_RUNTIMES.find(({ version, platform }) => version === "1.5.0" && platform === "darwin-aarch64")!;
	const key = qualified.platform;
	const qualifiedRelease = manifest.releases.find(({ version }) => version === qualified.version)!;
	const qualifiedAsset = qualifiedRelease.platforms[key]!;
	const waitingVersion = "1.5.2";
	const waitingAsset = {
		...qualifiedAsset,
		archive: "https://dl.google.com/agy-extensions/releases/agy-acp-server-1.5.2-darwin-aarch64.zip",
		archiveSha256: "a".repeat(64),
	};
	let trusted: typeof manifest;

	beforeEach(() => {
		Object.defineProperty(process, "arch", { value: "arm64" });
		trusted = {
			...manifest,
			signature: "trusted-test-fixture",
			releases: [{ version: waitingVersion, platforms: { [key]: waitingAsset } }, qualifiedRelease],
		};
		// Trust this fixture at the signature boundary; keep real qualification identities.
		vi.spyOn(runtimeManifest, "parseTrustedRuntimeManifest").mockImplementation((text) =>
			text === JSON.stringify(trusted) ? trusted : parseTrustedRuntimeManifest(text),
		);
		fetchMock.mockImplementation(async (url) => {
			if (url === RUNTIME_MANIFEST_URL) return new Response(JSON.stringify(trusted));
			if (String(url).endsWith("/antigravity-acp/agent.json")) {
				return Response.json({
					version: waitingVersion,
					distribution: { binary: { [key]: { archive: waitingAsset.archive } } },
				});
			}
			throw new Error(`Unexpected download: ${String(url)}`);
		});
	});

	it.each([
		["automatic", ensureAntigravityAcpReady],
		["explicit", updateAntigravityAcpRuntime],
	] as const)("%s setup activates the cached qualified runtime, not the newer signed runtime", async (_mode, activate) => {
		seedRelease(path.join(root, "versions", waitingAsset.archiveSha256), waitingVersion, waitingAsset, key);
		const destination = path.join(root, "versions", qualifiedAsset.archiveSha256);
		const binary = seedRelease(destination, qualified.version, qualifiedAsset, key);

		await activate();

		expect(fs.realpathSync(resolveAntigravityAcpLaunch().command)).toBe(binary);
		expect(archiveRequests()).toEqual([]);
		expect(activeNativeContract()).toEqual({ kind: "qualified", runtime: qualified });
	});

	it("keeps the qualified runtime ready and reports the newer signed release as waiting", async () => {
		const binary = seedRelease(path.join(root, "current"), qualified.version, qualifiedAsset, key);

		await expect(ensureAntigravityAcpReady()).resolves.toEqual({
			kind: "ready-with-pending-release", runningVersion: qualified.version, pendingVersion: waitingVersion,
		});
		await expect(checkAntigravityAcpUpdate()).resolves.toMatchObject({
			installedVersion: qualified.version,
			approvedVersion: qualified.version,
			latestVersion: waitingVersion,
			pendingVersion: waitingVersion,
			approvalPending: false,
			updateAvailable: false,
		});
		expect(resolveAntigravityAcpLaunch().command).toBe(binary);
		expect(archiveRequests()).toEqual([]);
	});

	it("keeps a qualified runtime usable during metadata outages", async () => {
		seedRelease(path.join(root, "current"), qualified.version, qualifiedAsset, key);
		fetchMock.mockRejectedValue(new Error("Offline"));

		await expect(ensureAntigravityAcpReady()).resolves.toEqual({ kind: "ready" });
	});

	it("blocks a signed catalog with no exact qualified archive match", async () => {
		const differentArchive = { ...qualifiedAsset, archiveSha256: "b".repeat(64) };
		trusted.releases = [{ version: qualified.version, platforms: { [key]: differentArchive } }];

		for (const activate of [ensureAntigravityAcpReady, updateAntigravityAcpRuntime]) {
			await expect(activate()).rejects.toMatchObject({
				code: "spawn",
				message: expect.stringMatching(/no signed .* qualified .*darwin-aarch64/iu),
			});
		}
		expect(archiveRequests()).toEqual([]);
		expect(fs.existsSync(path.join(root, "current"))).toBe(false);
	});

	it("replaces a managed install whose version matches but archive digest does not", async () => {
		const differentArchive = { ...qualifiedAsset, archiveSha256: "b".repeat(64) };
		seedRelease(path.join(root, "current"), qualified.version, differentArchive, key);
		const binary = seedRelease(path.join(root, "versions", qualifiedAsset.archiveSha256), qualified.version, qualifiedAsset, key);

		expect(activeNativeContract()).toEqual({
			kind: "unqualified", reason: expect.stringContaining("is not qualified for native history"),
		});
		expect(fetchMock).not.toHaveBeenCalled();
		await ensureAntigravityAcpReady();
		expect(fs.realpathSync(resolveAntigravityAcpLaunch().command)).toBe(binary);
	});

	it("leaves a newer unqualified install running without approving it or downgrading", async () => {
		const binary = seedRelease(path.join(root, "current"), waitingVersion, waitingAsset, key);
		seedRelease(path.join(root, "versions", qualifiedAsset.archiveSha256), qualified.version, qualifiedAsset, key);

		await expect(ensureAntigravityAcpReady()).resolves.toEqual({ kind: "ready" });
		await expect(updateAntigravityAcpRuntime()).rejects.toMatchObject({
			code: "spawn", message: expect.stringContaining("is not qualified for native history"),
		});
		expect(activeNativeContract()).toMatchObject({ kind: "unqualified" });
		expect(fs.realpathSync(resolveAntigravityAcpLaunch().command)).toBe(binary);
		expect(archiveRequests()).toEqual([]);
	});
});
