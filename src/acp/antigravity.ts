import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveCliRuntime } from "./cli-runtime.js";
import { AntigravityAcpError } from "./errors.js";

export interface AntigravityLaunch {
	command: string;
	args: string[];
	source: "managed";
}

export function resolveAntigravityAcpLaunch(): AntigravityLaunch {
	return {
		command: resolveCliRuntime().command,
		args: [
			"acp",
			"--process-per-session",
			"--app-data-dir", "pi-antigravity-acp",
			"--include-default-customizations=false",
			"--disable-telemetry",
		],
		source: "managed",
	};
}

export type AntigravityAuthStatus =
	| "api-key-env"
	/** A nonempty CLI cache file exists; its contents and network validity are unverified. */
	| "oauth-cached"
	| "configured-not-authenticated"
	| "corrupt"
	| "missing";

export interface AntigravityAuthHealth {
	status: AntigravityAuthStatus;
	authType?: string;
	tokenFile: boolean;
	settingsFile: boolean;
}

/** Provider conversation store under the inspected environment's Gemini home. */
export function resolveAntigravityAcpDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(geminiDirectory(env), "pi-antigravity-acp");
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Best-effort removal of the conversation store agy writes for one session:
 * `conversations/<id>.db`, `.db-shm`, `.db-wal` and `.meta`. Only for a session
 * this provider created and whose process has exited; any id that is not a
 * strict UUID is ignored so the path can never leave that directory. */
export function removeConversation(sessionId: string, directory = resolveAntigravityAcpDirectory()): void {
	if (!SESSION_ID.test(sessionId)) return;
	for (const suffix of [".db", ".db-shm", ".db-wal", ".meta"]) {
		try {
			fs.rmSync(path.join(directory, "conversations", sessionId + suffix), { force: true });
		} catch {
			// Best effort: a locked or unexpected entry stays in place.
		}
	}
}

/** Inspect cache-file availability without reading credentials or probing the OS credential service or network. */
export function inspectAntigravityAuth(
	directory?: string,
	env: NodeJS.ProcessEnv = process.env,
): AntigravityAuthHealth {
	const store = directory ?? path.join(geminiDirectory(env), "antigravity-cli");
	const tokenPath = path.join(store, "antigravity-oauth-token");
	const tokenFile = regularFile(tokenPath);
	const settingsFile = regularFile(path.join(store, "settings.json"));
	if (env.GEMINI_API_KEY) return { status: "api-key-env", authType: "gemini-api-key", tokenFile, settingsFile };
	if (tokenFile) {
		return {
			status: fs.statSync(tokenPath).size > 0 ? "oauth-cached" : "corrupt",
			tokenFile,
			settingsFile,
		};
	}
	return { status: "missing", tokenFile, settingsFile };
}

/** Whether API-key input or a CLI cached-auth file is available for a runtime probe. */
export function hasAntigravityAuth(): boolean {
	const status = inspectAntigravityAuth().status;
	return status === "api-key-env" || status === "oauth-cached";
}

/** Logout must be performed through the CLI's runtime-native authentication flow. */
export function clearAntigravityCredentials(): never {
	throw new AntigravityAcpError("auth", "Antigravity CLI logout requires the runtime-native logout flow.");
}

function regularFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function geminiDirectory(env: NodeJS.ProcessEnv): string {
	const home = effectiveHome(env);
	const geminiHome = env.GEMINI_HOME?.trim();
	return geminiHome ? expandHome(geminiHome, home) : path.join(home, ".gemini");
}

/** The home directory a child resolves `~` and the default store against. */
function effectiveHome(env: NodeJS.ProcessEnv): string {
	return env.HOME?.trim() || os.homedir();
}

function expandHome(file: string, home: string): string {
	return file === "~" || file.startsWith("~/") ? path.join(home, file.slice(1)) : file;
}
