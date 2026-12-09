import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	clearAntigravityCredentials,
	inspectAntigravityAuth,
	removeConversation,
	resolveAntigravityAcpDirectory,
} from "../src/acp/antigravity.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function root(): string {
	const value = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-auth-"));
	roots.push(value);
	return value;
}

describe("Antigravity CLI auth health", () => {
	it("does not infer authentication from settings or the standalone token", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "settings.json"), '{"auth":{"type":"oauth-personal"}}');
		fs.writeFileSync(path.join(directory, "acp_token.json"), '{"refresh_token":"synthetic"}');
		expect(inspectAntigravityAuth(directory, {})).toMatchObject({
			status: "missing", tokenFile: false, settingsFile: true,
		});
	});

	it("reports cached availability without reading credential contents", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "antigravity-oauth-token"), "synthetic opaque cache");
		const read = vi.spyOn(fs, "readFileSync");
		expect(inspectAntigravityAuth(directory, {})).toEqual({
			status: "oauth-cached", tokenFile: true, settingsFile: false,
		});
		expect(read).not.toHaveBeenCalled();
	});

	it("requires runtime-native logout and leaves credentials intact", () => {
		const directory = root();
		const token = path.join(directory, "antigravity-oauth-token");
		fs.writeFileSync(token, "synthetic cache");
		vi.stubEnv("GEMINI_HOME", path.dirname(directory));
		expect(() => clearAntigravityCredentials()).toThrow(/runtime-native logout/);
		expect(fs.readFileSync(token, "utf8")).toBe("synthetic cache");
	});

	it("reports an empty cached-auth file as corrupt", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "antigravity-oauth-token"), "");
		expect(inspectAntigravityAuth(directory, {}).status).toBe("corrupt");
	});

	it("checks the ordinary CLI cache independently of the provider conversation store", () => {
		const home = root();
		const cli = path.join(home, "antigravity-cli");
		fs.mkdirSync(cli);
		fs.writeFileSync(path.join(cli, "antigravity-oauth-token"), "synthetic cache");
		const env = { HOME: root(), GEMINI_HOME: home };
		expect(resolveAntigravityAcpDirectory(env)).toBe(path.join(home, "pi-antigravity-acp"));
		expect(inspectAntigravityAuth(undefined, env).status).toBe("oauth-cached");
		expect(fs.existsSync(path.join(home, "pi-antigravity-acp"))).toBe(false);
	});

	it("ignores an empty GEMINI_HOME and expands a home-relative GEMINI_HOME", () => {
		expect(resolveAntigravityAcpDirectory({ HOME: "/child/home", GEMINI_HOME: "  " })).toBe(
			"/child/home/.gemini/pi-antigravity-acp",
		);
		expect(resolveAntigravityAcpDirectory({ HOME: "/child/home", GEMINI_HOME: "~/private-gemini" })).toBe(
			"/child/home/private-gemini/pi-antigravity-acp",
		);
	});

	it("resolves the store from the environment it is given", () => {
		expect(resolveAntigravityAcpDirectory({ HOME: "/child/home" })).toBe(
			"/child/home/.gemini/pi-antigravity-acp",
		);
		expect(resolveAntigravityAcpDirectory({ HOME: "/child/home", GEMINI_HOME: "/child/workspace" })).toBe(
			"/child/workspace/pi-antigravity-acp",
		);
	});

	it("reads the API key from the inspected environment only", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "antigravity-oauth-token"), "synthetic cache");
		expect(inspectAntigravityAuth(directory, { GEMINI_API_KEY: "synthetic-child-key" }).status).toBe("api-key-env");
		expect(inspectAntigravityAuth(directory, {}).status).toBe("oauth-cached");
	});
});

describe("removeConversation", () => {
	const sid = "0f8fad5b-d9cb-469f-a165-70867728950e";
	function conversations(names: string[]) {
		const directory = root();
		const dir = path.join(directory, "conversations");
		fs.mkdirSync(dir);
		for (const name of names) fs.writeFileSync(path.join(dir, name), "");
		return { directory, files: () => fs.readdirSync(dir).sort() };
	}

	it("removes exactly the four files of a UUID session", () => {
		const store = conversations([".db", ".db-shm", ".db-wal", ".meta", "-other.db"].map((suffix) => sid + suffix));
		removeConversation(sid, store.directory);
		expect(store.files()).toEqual([`${sid}-other.db`]);
	});

	it.each(["../x", "", `${sid.toUpperCase()}/x`, `../${sid}`])("ignores a session id that is not a UUID: %j", (id) => {
		const store = conversations([`${sid}.db`, "x.db"]);
		removeConversation(id, store.directory);
		expect(store.files()).toEqual([`${sid}.db`, "x.db"]);
	});

	it("skips a session path that is a directory without throwing", () => {
		const store = conversations([`${sid}.meta`]);
		fs.mkdirSync(path.join(store.directory, "conversations", `${sid}.db`));
		expect(() => removeConversation(sid, store.directory)).not.toThrow();
		expect(store.files()).toEqual([`${sid}.db`]);
	});
});
