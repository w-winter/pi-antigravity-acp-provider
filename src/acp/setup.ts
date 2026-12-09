import { loadConfig, type RuntimeUpdateMode } from "../config.js";
import { resolveAntigravityAcpLaunch, type AntigravityLaunch } from "./antigravity.js";
import {
	QUALIFIED_CLI_RELEASE,
	checkCliRuntimeUpdate,
	ensureCliRuntimeReady,
	resolveCliRuntime,
} from "./cli-runtime.js";
import { AntigravityAcpError, errorMessage } from "./errors.js";
import type { RuntimeRelease, TrustedRuntimeManifest } from "./runtime-manifest.js";

export { updateCliRuntime as updateAntigravityAcpRuntime } from "./cli-runtime.js";

let inFlight: Promise<RuntimeReadiness> | undefined;

export type RuntimeReadiness =
	| { kind: "ready" }
	| { kind: "ready-with-pending-release"; runningVersion: string; pendingVersion: string };

export type NativeContractStatus =
	| { kind: "qualified"; runtime: typeof QUALIFIED_CLI_RELEASE }
	| { kind: "unqualified"; reason: string };

export interface RuntimeSetupStatus {
	installed: boolean;
	launch?: AntigravityLaunch;
	installedVersion?: string;
	approvedVersion: string;
	updateAvailable: boolean;
	updateMode: RuntimeUpdateMode;
	platform: string;
	musl: boolean;
}

export interface RuntimeUpdateStatus {
	installedVersion?: string;
	latestVersion: string;
	approvedVersion: string;
	updateAvailable: boolean;
	/** CLI release metadata is published directly by the official updater. */
	approvalPending: boolean;
	/** Official release newer than the locally qualified CLI. */
	pendingVersion: string | undefined;
	managed: boolean;
	launch?: AntigravityLaunch;
}

export function inspectRuntimeSetup(): RuntimeSetupStatus {
	const launch = installedLaunch();
	const status: RuntimeSetupStatus = {
		installed: launch !== undefined,
		approvedVersion: QUALIFIED_CLI_RELEASE.version,
		updateAvailable: launch === undefined,
		updateMode: loadConfig().runtimeUpdates,
		platform: QUALIFIED_CLI_RELEASE.platform,
		musl: false,
	};
	if (launch) {
		status.launch = launch;
		status.installedVersion = QUALIFIED_CLI_RELEASE.version;
	}
	return status;
}

export function activeNativeContract(): NativeContractStatus {
	try {
		resolveCliRuntime();
		return { kind: "qualified", runtime: QUALIFIED_CLI_RELEASE };
	} catch (cause) {
		return { kind: "unqualified", reason: errorMessage(cause) };
	}
}

export function ensureAntigravityAcpReady(onProgress?: (message: string) => void): Promise<RuntimeReadiness> {
	inFlight ??= ensureCliRuntimeReady(onProgress).finally(() => {
		inFlight = undefined;
	});
	return inFlight;
}

export async function checkAntigravityAcpUpdate(force = false): Promise<RuntimeUpdateStatus> {
	const update = await checkCliRuntimeUpdate(force);
	const status: RuntimeUpdateStatus = {
		latestVersion: update.latestVersion,
		approvedVersion: update.approvedVersion,
		updateAvailable: update.updateAvailable,
		approvalPending: false,
		pendingVersion: update.pendingVersion,
		managed: update.managed,
	};
	if (update.installedVersion !== undefined) {
		status.installedVersion = update.installedVersion;
		status.launch = resolveAntigravityAcpLaunch();
	}
	return status;
}

/** Report each pending release once using the caller's process-wide set. */
export async function checkAntigravityAcpSessionUpdate(_mode: RuntimeUpdateMode, announced: Set<string>): Promise<{
	update: RuntimeUpdateStatus;
	pendingNotice?: string;
}> {
	const update = await checkAntigravityAcpUpdate();
	const { pendingVersion, approvedVersion } = update;
	if (!pendingVersion || announced.has(pendingVersion)) return { update };
	announced.add(pendingVersion);
	return {
		update,
		pendingNotice: `Antigravity CLI ${pendingVersion} is available but awaits local qualification. The approved release is ${approvedVersion}.`,
	};
}

function installedLaunch(): AntigravityLaunch | undefined {
	try {
		return resolveAntigravityAcpLaunch();
	} catch (cause) {
		if (cause instanceof AntigravityAcpError && cause.code === "spawn" &&
			cause.message === "Provider-owned Antigravity CLI is not installed.") return undefined;
		throw cause;
	}
}

/** Select a historical standalone release from a signed catalog for maintainer tooling. */
export function selectApprovedRelease(
	manifest: TrustedRuntimeManifest,
	officialVersion: string,
): RuntimeRelease | undefined {
	return manifest.releases.find((release) => release.version === officialVersion);
}
