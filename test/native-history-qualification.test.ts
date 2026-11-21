import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/qualify-native-history.mjs", import.meta.url));
const suiteTimeoutMs = 180_000;

it.skipIf(process.env.PI_ANTIGRAVITY_NATIVE_QUALIFY !== "1")("qualifies native history on the pinned ACP runtime", () => {
	// Bundle the shipped importer and native store so the runtime checks the code users run.
	// Dependencies stay external and resolve from this package's node_modules.
	const outfile = fileURLToPath(new URL("../node_modules/.cache/native-qualification/production.mjs", import.meta.url));
	fs.mkdirSync(path.dirname(outfile), { recursive: true });
	buildSync({
		stdin: {
			contents: [
				'export { MISSING_RESULT_TEXT } from "../src/acp/native-contract.js";',
				'export { NativeHistoryStore } from "../src/acp/native-history.js";',
				'export { PERMISSION_TOOL_NAME } from "../src/constants.js";',
				'export { importRecords } from "../src/history.js";',
			].join("\n"),
			resolveDir: fileURLToPath(new URL(".", import.meta.url)),
			loader: "ts",
		},
		outfile, bundle: true, platform: "node", format: "esm", target: "node22", packages: "external",
	});
	const result = spawnSync(process.execPath, [script], {
		stdio: "inherit", timeout: suiteTimeoutMs, env: { ...process.env, PI_ANTIGRAVITY_NATIVE_PRODUCTION_MODULE: outfile },
	});
	if (result.error) throw result.error;
	expect(result.status).toBe(0);
}, suiteTimeoutMs);
