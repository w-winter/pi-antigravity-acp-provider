import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import { z } from "zod";

import { AntigravityAcpError, errorMessage } from "./errors.js";
import type { RuntimeReadiness } from "./setup.js";
import { withStoreLock } from "./store-lock.js";

interface QualifiedCliRelease {
	readonly version: string;
	readonly platform: "darwin-aarch64";
	readonly binarySha256: string;
	readonly archiveUrl: string;
	readonly archiveSha512: string;
	readonly contractId: string;
}

export const QUALIFIED_CLI_RELEASE: QualifiedCliRelease = Object.freeze({
	version: "1.5.30",
	platform: "darwin-aarch64",
	binarySha256: "7cd27f5a70f4ac8987f71f63bd46cea9be4eb02eb7782495dce665c7b37adc11",
	archiveUrl: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/darwin-arm/cli_mac_arm64.tar.gz",
	archiveSha512: "e6fcb2c45c73fb3865dd7e15c41a42d93c2d20133dd99899f74e369f9e2580a40cd42b231c047948e2d41aef7400808a6a64b65002a321a5ae330f6c64c039c6",
	contractId: "agy-cli-1.5.30-darwin-aarch64-v1",
});

const LATEST_URL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const execFileAsync = promisify(execFile);
/** File identity of the last executable whose SHA-256 matched; hashing the 266 MB binary takes about 140 ms. */
let verifiedExecutable: string | undefined;

interface InstalledCliRuntime {
	command: string;
	version: string;
	contractId: string;
	binarySha256: string;
}

const SELECTED_SHA256 = z.string().regex(/^[a-f0-9]{64}$/u);

/** One release entry of Google's `agy` updater manifest. */
const OFFICIAL_RELEASE = z.object({
	version: z.string(),
	url: z.string(),
	sha512: z.string().regex(/^[a-f0-9]{128}$/u),
});
type OfficialRelease = z.infer<typeof OFFICIAL_RELEASE>;
/** The last manifest check, saved for the daily interval. */
const UPDATE_CACHE = z.object({ checkedAt: z.number(), release: OFFICIAL_RELEASE });

/** Resolve and rehash the selected executable; never installs or accesses the network. */
export function resolveCliRuntime(): InstalledCliRuntime {
	assertPlatform();
	const runtime = installedRuntime();
	if (!runtime) throw new AntigravityAcpError("spawn", "Provider-owned Antigravity CLI is not installed.");
	return runtime;
}

export async function checkCliRuntimeUpdate(force = false): Promise<{
	installedVersion: string | undefined;
	latestVersion: string;
	approvedVersion: string;
	pendingVersion: string | undefined;
	updateAvailable: boolean;
	managed: true;
}> {
	assertPlatform();
	const installed = installedRuntime();
	const latest = await latestRelease(force);
	const approvedVersion = QUALIFIED_CLI_RELEASE.version;
	return {
		installedVersion: installed?.version,
		latestVersion: latest.version,
		approvedVersion,
		pendingVersion: compareRuntimeVersions(latest.version, approvedVersion) > 0 ? latest.version : undefined,
		updateAvailable: installed === undefined,
		managed: true,
	};
}

/**
 * Installs the qualified release when it is missing. An installed runtime is always the qualified release, so
 * readiness, which runs before every turn, makes no network request; session start and the update commands
 * report newer releases.
 */
export async function ensureCliRuntimeReady(onProgress?: (message: string) => void): Promise<RuntimeReadiness> {
	assertPlatform();
	if (installedRuntime()) return { kind: "ready" };
	const update = await checkCliRuntimeUpdate();
	await installRuntime(onProgress);
	if (update.pendingVersion) {
		reportPending(update.pendingVersion, onProgress);
		return {
			kind: "ready-with-pending-release",
			runningVersion: QUALIFIED_CLI_RELEASE.version,
			pendingVersion: update.pendingVersion,
		};
	}
	return { kind: "ready" };
}

export async function updateCliRuntime(onProgress?: (message: string) => void): Promise<{
	version: string;
	changed: boolean;
	binary: string;
}> {
	const update = await checkCliRuntimeUpdate(true);
	if (update.pendingVersion) reportPending(update.pendingVersion, onProgress);
	return installRuntime(onProgress);
}

function reportPending(version: string, onProgress: ((message: string) => void) | undefined): void {
	onProgress?.(`Antigravity CLI ${version} awaits local qualification; the qualified release is ${QUALIFIED_CLI_RELEASE.version}.`);
}

function assertPlatform(): void {
	if (process.platform !== "darwin" || process.arch !== "arm64") {
		throw new AntigravityAcpError(
			"history_unsupported",
			`No qualified Antigravity CLI runtime for ${process.platform}/${process.arch}; only Apple silicon macOS is qualified.`,
		);
	}
}

function runtimeRoot(): string {
	return path.join(os.homedir(), ".local", "opt", "pi-antigravity-acp");
}

function selectionPath(): string {
	return path.join(runtimeRoot(), "selected.json");
}

function binaryPath(): string {
	return path.join(runtimeRoot(), "versions", QUALIFIED_CLI_RELEASE.binarySha256, "agy");
}

function installedRuntime(): InstalledCliRuntime | undefined {
	const selection = selectionPath();
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(selection);
	} catch (cause) {
		if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
		throw new AntigravityAcpError("spawn", "Cannot read the Antigravity CLI selection record.", { cause });
	}
	try {
		if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077) !== 0) {
			throw new Error("Selection record is not a private regular file");
		}
		const selected = SELECTED_SHA256.parse(JSON.parse(fs.readFileSync(selection, "utf8")));
		// After a provider upgrade the selection still names the previous release until installation succeeds.
		if (selected !== QUALIFIED_CLI_RELEASE.binarySha256) return undefined;
		verifyBinary(binaryPath());
		return {
			command: binaryPath(),
			version: QUALIFIED_CLI_RELEASE.version,
			contractId: QUALIFIED_CLI_RELEASE.contractId,
			binarySha256: QUALIFIED_CLI_RELEASE.binarySha256,
		};
	} catch (cause) {
		throw new AntigravityAcpError("spawn", `Antigravity CLI installation is corrupt: ${errorMessage(cause)}.`, { cause });
	}
}

function verifyBinary(file: string): void {
	for (const directory of [runtimeRoot(), path.join(runtimeRoot(), "versions"), path.dirname(file)]) {
		const stat = fs.lstatSync(directory);
		if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
			throw new Error("CLI runtime directory is not a private regular directory");
		}
	}
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (stat.mode & 0o100) === 0) {
		throw new Error("CLI executable is not a private executable regular file");
	}
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		// Any write changes the change time, so an unchanged identity means unchanged content.
		const opened = fs.fstatSync(fd);
		const identity = `${file}:${opened.dev}:${opened.ino}:${opened.size}:${opened.mtimeMs}:${opened.ctimeMs}`;
		if (identity === verifiedExecutable) return;
		const hash = crypto.createHash("sha256");
		const buffer = Buffer.alloc(64 * 1024);
		for (;;) {
			const bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
			if (bytes === 0) break;
			hash.update(buffer.subarray(0, bytes));
		}
		if (hash.digest("hex") !== QUALIFIED_CLI_RELEASE.binarySha256) throw new Error("CLI executable SHA-256 mismatch");
		verifiedExecutable = identity;
	} finally {
		fs.closeSync(fd);
	}
}

function privateDirectory(directory: string): void {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	if (!fs.lstatSync(directory).isDirectory()) throw new Error("CLI runtime path is not a regular directory");
	fs.chmodSync(directory, 0o700);
}

async function installRuntime(onProgress: ((message: string) => void) | undefined): Promise<{
	version: string; changed: boolean; binary: string;
}> {
	const release = QUALIFIED_CLI_RELEASE;
	const binary = binaryPath();
	let staging: string | undefined;
	try {
		const current = installedRuntime();
		if (current) return { version: current.version, changed: false, binary: current.command };
		privateDirectory(runtimeRoot());
		const versions = path.join(runtimeRoot(), "versions");
		privateDirectory(versions);
		const transaction = fs.mkdtempSync(path.join(versions, ".install-"));
		staging = transaction;
		const runtime = path.join(transaction, "runtime");
		privateDirectory(runtime);
		const destination = path.dirname(binary);
		if (!fs.existsSync(destination)) {
			const archive = path.join(transaction, "download.tar.gz");
			onProgress?.(`Downloading qualified Antigravity CLI ${release.version}…`);
			await downloadArchive(archive);
			await extractExecutable(archive, path.join(runtime, "agy"));
			verifyBinary(path.join(runtime, "agy"));
		}
		let changed = false;
		withStoreLock(selectionPath(), () => {
			if (installedRuntime()) return;
			if (!fs.existsSync(destination)) fs.renameSync(runtime, destination);
			verifyBinary(binary);
			const temporary = path.join(transaction, "selected.json");
			fs.writeFileSync(temporary, JSON.stringify(release.binarySha256), { flag: "wx", mode: 0o600 });
			fs.renameSync(temporary, selectionPath());
			changed = true;
		});
		onProgress?.(`Antigravity CLI ${release.version} is ready.`);
		return { version: release.version, changed, binary };
	} catch (cause) {
		throw new AntigravityAcpError("spawn", `Antigravity CLI installation failed: ${errorMessage(cause)}.`, { cause });
	} finally {
		if (staging) fs.rmSync(staging, { recursive: true, force: true });
	}
}

async function downloadArchive(destination: string): Promise<void> {
	const response = await fetch(QUALIFIED_CLI_RELEASE.archiveUrl, { signal: AbortSignal.timeout(45 * 60_000) });
	if (!response.ok || !response.body) throw new Error(`CLI archive download returned HTTP ${response.status}`);
	const hash = crypto.createHash("sha512");
	await pipeline(response.body, new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			hash.update(chunk);
			callback(null, chunk);
		},
	}), fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }));
	if (hash.digest("hex") !== QUALIFIED_CLI_RELEASE.archiveSha512) throw new Error("CLI archive SHA-512 mismatch");
}

async function extractExecutable(archive: string, executable: string): Promise<void> {
	const names = await execFileAsync("tar", ["-tzf", archive]);
	const details = await execFileAsync("tar", ["-tvzf", archive]);
	if (names.stdout !== "antigravity\n" || !details.stdout.startsWith("-") || details.stdout.trim().split("\n").length !== 1) {
		throw new Error("CLI archive contains unexpected or unsafe file members");
	}
	const child = spawn("tar", ["-xOzf", archive, "--", "antigravity"], { stdio: ["ignore", "pipe", "ignore"] });
	const completed = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => code === 0 ? resolve() : reject(new Error("CLI archive extraction failed")));
	});
	try {
		await Promise.all([
			completed,
			pipeline(child.stdout, fs.createWriteStream(executable, { flags: "wx", mode: 0o700 })),
		]);
	} catch (cause) {
		child.kill();
		// Wait for tar to exit before its staging directory is removed.
		await completed.catch(() => undefined);
		throw cause;
	}
}

/** Orders two `major.minor.patch` versions numerically; throws on any other form. */
function compareRuntimeVersions(left: string, right: string): number {
	const leftParts = versionParts(left);
	const rightParts = versionParts(right);
	for (let index = 0; index < 3; index++) {
		const difference = leftParts[index]! - rightParts[index]!;
		if (difference !== 0) return Math.sign(difference);
	}
	return 0;
}

function versionParts(value: string): [number, number, number] {
	const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(value);
	if (!match) throw new Error(`Invalid Antigravity ACP version: ${value}`);
	const parts: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
	if (parts.some((part) => !Number.isSafeInteger(part))) {
		throw new Error(`Invalid Antigravity ACP version: ${value}`);
	}
	return parts;
}

/** Rejects a malformed version, and an entry for the qualified version that differs from the pinned release. */
function checkOfficialRelease(release: OfficialRelease): OfficialRelease {
	compareRuntimeVersions(release.version, release.version);
	if (release.version === QUALIFIED_CLI_RELEASE.version &&
		(release.url !== QUALIFIED_CLI_RELEASE.archiveUrl || release.sha512 !== QUALIFIED_CLI_RELEASE.archiveSha512)) {
		throw new Error("Official CLI manifest differs from the qualified release");
	}
	return release;
}

async function latestRelease(force: boolean): Promise<OfficialRelease> {
	const cache = path.join(runtimeRoot(), "latest.json");
	try {
		if (!force && fs.existsSync(cache)) {
			const cached = UPDATE_CACHE.parse(JSON.parse(fs.readFileSync(cache, "utf8")));
			const release = checkOfficialRelease(cached.release);
			if (Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) return release;
		}
		const response = await fetch(LATEST_URL, { signal: AbortSignal.timeout(15_000) });
		if (!response.ok) throw new Error(`CLI latest manifest returned HTTP ${response.status}`);
		const release = checkOfficialRelease(OFFICIAL_RELEASE.parse(await response.json()));
		privateDirectory(runtimeRoot());
		withStoreLock(cache, () => {
			const temporary = path.join(runtimeRoot(), `.latest-${crypto.randomUUID()}.json`);
			try {
				fs.writeFileSync(temporary, JSON.stringify({ checkedAt: Date.now(), release }), { flag: "wx", mode: 0o600 });
				fs.renameSync(temporary, cache);
			} finally {
				fs.rmSync(temporary, { force: true });
			}
		});
		return release;
	} catch (cause) {
		throw new AntigravityAcpError("spawn", `Antigravity CLI update check failed: ${errorMessage(cause)}.`, { cause });
	}
}
