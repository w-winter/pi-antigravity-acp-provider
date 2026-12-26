import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";

import { QUALIFIED_CLI_RELEASE } from "../../src/acp/cli-runtime.js";
import * as config from "../../src/config.js";

const realCreateHash = crypto.createHash;

/** SHA-256 hex digest from the real hash, unaffected by `pinFixtureDigests`. */
export function sha256(content: string | Buffer): string {
	return realCreateHash("sha256").update(content).digest("hex");
}

/** Installs `content` under `home` as the selected qualified `agy` and returns its path; pin its digest separately. */
export function installQualifiedCli(home: string, content: string): string {
	const root = path.join(home, ".local", "opt", "pi-antigravity-acp");
	const binary = path.join(root, "versions", QUALIFIED_CLI_RELEASE.binarySha256, "agy");
	fs.mkdirSync(path.dirname(binary), { recursive: true, mode: 0o700 });
	fs.writeFileSync(binary, content, { mode: 0o700 });
	const selection = path.join(root, `selected-${QUALIFIED_CLI_RELEASE.contractId}.json`);
	fs.writeFileSync(selection, JSON.stringify(QUALIFIED_CLI_RELEASE.binarySha256), { mode: 0o600 });
	return binary;
}

/** Runs the code under test as Apple silicon macOS, the qualified CLI platform. Returns the restore step. */
export function useQualifiedPlatform(): () => void {
	const { platform, arch } = process;
	Object.defineProperty(process, "platform", { value: "darwin" });
	Object.defineProperty(process, "arch", { value: "arm64" });
	return () => {
		Object.defineProperty(process, "platform", { value: platform });
		Object.defineProperty(process, "arch", { value: arch });
	};
}

/** A new private directory that `os.homedir()` returns. */
export function useTemporaryHome(prefix: string): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	vi.spyOn(os, "homedir").mockReturnValue(home);
	return home;
}

/**
 * Reports the pinned release digest for each fixture digest in `pinned`, so small fixtures pass the
 * production pins. The map is read on every digest, so a test can withdraw or add a mapping.
 */
export function pinFixtureDigests(pinned: ReadonlyMap<string, string>): void {
	vi.spyOn(crypto, "createHash").mockImplementation((algorithm, options) => {
		const hash = realCreateHash(algorithm, options);
		const digest = hash.digest.bind(hash);
		// SAFETY: production uses the hex digest overload; only fixture digests are remapped.
		vi.spyOn(hash, "digest").mockImplementation(((encoding: crypto.BinaryToTextEncoding) => {
			const actual = digest(encoding);
			return pinned.get(actual) ?? actual;
		}) as typeof hash.digest);
		return hash;
	});
}

/** Provider configuration whose runtime-update mode is read from `mode` on every call. */
export function useRuntimeUpdates(mode: () => config.RuntimeUpdateMode): void {
	vi.spyOn(config, "loadConfig").mockImplementation(() => ({
		permissions: "yolo", runtimeUpdates: mode(), toolActivity: "compact", nativeTools: "none",
	}));
}

/** Moves `Date.now()` one day ahead, past the cached update check. */
export function skipOneDay(): void {
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000);
}
