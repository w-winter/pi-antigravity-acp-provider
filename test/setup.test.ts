import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveAntigravityAcpLaunch } from "../src/acp/antigravity.js";
import { QUALIFIED_CLI_RELEASE } from "../src/acp/cli-runtime.js";
import { activeNativeContract, ensureAntigravityAcpReady, inspectRuntimeSetup } from "../src/acp/setup.js";
import { installQualifiedCli, pinFixtureDigests, sha256, useQualifiedPlatform, useRuntimeUpdates, useTemporaryHome } from "./helpers/qualified-cli.js";

const fixture = "qualified CLI facade fixture";
let home: string;
let binary: string;
let restorePlatform: () => void;

beforeEach(() => {
	restorePlatform = useQualifiedPlatform();
	home = useTemporaryHome("cli-setup-");
	binary = path.join(home, ".local", "opt", "pi-antigravity-acp", "versions", QUALIFIED_CLI_RELEASE.binarySha256, "agy");
	pinFixtureDigests(new Map([[sha256(fixture), QUALIFIED_CLI_RELEASE.binarySha256]]));
	vi.stubEnv("HOME", home);
	vi.stubEnv("GEMINI_HOME", path.join(home, ".gemini"));
	useRuntimeUpdates(() => "manual");
});

afterEach(() => {
	restorePlatform();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	fs.rmSync(home, { recursive: true, force: true });
});


describe("canonical CLI setup facade", () => {
	it("launches the verified managed CLI with its isolated ACP store and customization policy", () => {
		installQualifiedCli(home, fixture);
		expect(resolveAntigravityAcpLaunch()).toEqual({
			command: binary,
			args: ["acp", "--process-per-session", "--app-data-dir", "pi-antigravity-acp",
				"--include-default-customizations=false", "--disable-telemetry"],
			source: "managed",
		});
		expect(inspectRuntimeSetup()).toMatchObject({
			installed: true, installedVersion: QUALIFIED_CLI_RELEASE.version, approvedVersion: QUALIFIED_CLI_RELEASE.version,
			updateAvailable: false, updateMode: "manual", platform: "darwin-aarch64",
			launch: { command: binary, source: "managed" },
		});
		expect(activeNativeContract()).toEqual({ kind: "qualified", runtime: QUALIFIED_CLI_RELEASE });
	});

	it("reports a missing managed install without selecting ambient or standalone binaries", () => {
		const ambient = path.join(home, "agy");
		fs.writeFileSync(ambient, "ambient executable", { mode: 0o700 });
		vi.stubEnv("AGY_ACP_BIN", ambient);
		vi.stubEnv("PATH", home);
		const old = path.join(home, ".local", "opt", "agy-acp", "current");
		fs.mkdirSync(old, { recursive: true });
		fs.writeFileSync(path.join(old, "agy_acp_server.par"), "standalone", { mode: 0o700 });

		expect(() => resolveAntigravityAcpLaunch()).toThrow(/not installed/i);
		expect(inspectRuntimeSetup()).toMatchObject({ installed: false, approvedVersion: QUALIFIED_CLI_RELEASE.version });
		expect(activeNativeContract()).toMatchObject({ kind: "unqualified", reason: expect.stringMatching(/not installed/i) });
		expect(fs.readFileSync(ambient, "utf8")).toBe("ambient executable");
	});

	it("keeps corruption explicit in status and refuses to qualify a matching version label", () => {
		installQualifiedCli(home, fixture);
		fs.writeFileSync(binary, "tampered");
		expect(() => inspectRuntimeSetup()).toThrow(/SHA-256/);
		expect(activeNativeContract()).toMatchObject({
			kind: "unqualified", reason: expect.stringMatching(/SHA-256/),
		});
	});

	it("does not seed auth files when a cached CLI is ready", async () => {
		installQualifiedCli(home, fixture);
		vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected network"); }));
		await expect(ensureAntigravityAcpReady()).resolves.toEqual({ kind: "ready" });
		expect(fs.existsSync(path.join(home, ".gemini"))).toBe(false);
	});
});
