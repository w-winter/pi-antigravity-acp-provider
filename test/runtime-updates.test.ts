import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QUALIFIED_CLI_RELEASE } from "../src/acp/cli-runtime.js";
import {
	checkAntigravityAcpSessionUpdate,
	checkAntigravityAcpUpdate,
	ensureAntigravityAcpReady,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";
import { installQualifiedCli, pinFixtureDigests, sha256, useQualifiedPlatform, useTemporaryHome } from "./helpers/qualified-cli.js";

const fixture = "qualified CLI update facade fixture";
let home: string;
let binary: string;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let latestVersion: string;
let restorePlatform: () => void;

beforeEach(() => {
	restorePlatform = useQualifiedPlatform();
	home = useTemporaryHome("cli-update-facade-");
	binary = path.join(home, ".local", "opt", "pi-antigravity-acp", "versions", QUALIFIED_CLI_RELEASE.binarySha256, "agy");
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, ".pi", "agent"));
	pinFixtureDigests(new Map([[sha256(fixture), QUALIFIED_CLI_RELEASE.binarySha256]]));
	latestVersion = "1.5.31";
	fetchMock = vi.fn<typeof fetch>(async (url) => {
		if (url === QUALIFIED_CLI_RELEASE.archiveUrl) return new Response("corrupt archive");
		return Response.json({
			version: latestVersion, url: "https://storage.googleapis.com/antigravity-public/future.tar.gz", sha512: "a".repeat(128),
		});
	});
	vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
	restorePlatform();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	fs.rmSync(home, { recursive: true, force: true });
});


describe("CLI updates through the provider facade", () => {
	it("retains the qualified CLI and translates pending release status for extension callers", async () => {
		installQualifiedCli(home, fixture);
		await expect(checkAntigravityAcpUpdate(true)).resolves.toMatchObject({
			installedVersion: QUALIFIED_CLI_RELEASE.version, latestVersion: "1.5.31", approvedVersion: QUALIFIED_CLI_RELEASE.version,
			updateAvailable: false, approvalPending: false, pendingVersion: "1.5.31", managed: true,
			launch: { command: binary, source: "managed" },
		});
		fetchMock.mockClear();
		// Readiness runs on every turn; session start and the update commands report the pending release.
		await expect(ensureAntigravityAcpReady()).resolves.toEqual({ kind: "ready" });
		expect(fetchMock).not.toHaveBeenCalled();
		await expect(updateAntigravityAcpRuntime()).resolves.toEqual({
			version: QUALIFIED_CLI_RELEASE.version, changed: false, binary,
		});
		expect(fetchMock.mock.calls.some(([url]) => url === QUALIFIED_CLI_RELEASE.archiveUrl)).toBe(false);
	});

	it("reports each pending version once per Pi process across update modes", async () => {
		installQualifiedCli(home, fixture);
		const announced = new Set<string>();
		const first = await checkAntigravityAcpSessionUpdate("automatic", announced);
		expect(first.pendingNotice).toMatch(/1\.5\.31.*qualification/);
		expect((await checkAntigravityAcpSessionUpdate("notify", announced)).pendingNotice).toBeUndefined();
		latestVersion = "1.5.32";
		await checkAntigravityAcpUpdate(true);
		expect((await checkAntigravityAcpSessionUpdate("manual", announced)).pendingNotice).toMatch(/1\.5\.32/);
		expect([...announced]).toEqual(["1.5.31", "1.5.32"]);
	});

	it("does not report a notice when the latest release is qualified", async () => {
		installQualifiedCli(home, fixture);
		fetchMock.mockResolvedValue(Response.json({
			version: QUALIFIED_CLI_RELEASE.version, url: QUALIFIED_CLI_RELEASE.archiveUrl, sha512: QUALIFIED_CLI_RELEASE.archiveSha512,
		}));
		const announced = new Set<string>();
		expect((await checkAntigravityAcpSessionUpdate("notify", announced)).pendingNotice).toBeUndefined();
		expect(announced.size).toBe(0);
	});

	it("propagates failed installation without creating a selected runtime", async () => {
		await expect(updateAntigravityAcpRuntime()).rejects.toThrow(/SHA-512/);
		expect(fs.existsSync(path.join(home, ".local", "opt", "pi-antigravity-acp", "selected.json"))).toBe(false);
	});

	it("preserves a working CLI when an explicit latest check fails", async () => {
		installQualifiedCli(home, fixture);
		fetchMock.mockRejectedValue(new Error("offline"));
		await expect(updateAntigravityAcpRuntime()).rejects.toMatchObject({ code: "spawn" });
		expect(fs.readFileSync(binary, "utf8")).toBe(fixture);
	});
});
