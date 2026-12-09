import { execFile } from "node:child_process";

import { z } from "zod";

import { resolveCliRuntime } from "./cli-runtime.js";
import { AntigravityAcpError } from "./errors.js";

const QUOTA_TIMEOUT_MS = 30_000;

const cliUsageSchema = z.object({
	command: z.object({
		name: z.literal("usage"),
		data: z.object({
			groups: z.array(z.object({
				name: z.string().min(1),
				buckets: z.array(z.object({
					window: z.string().min(1),
					remaining_fraction: z.number().min(0).max(1),
					reset_time: z.iso.datetime({ offset: true }).optional(),
				})),
			})),
		}),
	}),
});

/** Runs native administrative usage with cached CLI auth and a 30-second timeout. */
export async function readCliUsage(): Promise<string> {
	const runtime = resolveCliRuntime();
	return new Promise((resolve, reject) => {
		execFile(runtime.command, ["usage", "--json"], {
			encoding: "utf8",
			timeout: QUOTA_TIMEOUT_MS,
			env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
		}, (error, stdout) => {
			if (error) {
				// execFile errors include stdout and stderr, which may contain account details.
				reject(new AntigravityAcpError("quota", "Antigravity quota unavailable: CLI usage command failed"));
			} else {
				resolve(stdout);
			}
		});
	});
}

/** Validates native usage JSON and maps quota fields without retaining account metadata. */
export function parseCliUsageQuota(text: string, now = Date.now()): AntigravityQuotaSnapshot {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		// The parser's message quotes the output, which can contain account details, so only its type is reported.
		const kind = error instanceof Error ? error.name : "parse failure";
		throw new AntigravityAcpError("protocol", `Invalid Antigravity CLI usage JSON (${kind})`, { cause: error });
	}
	const parsed = cliUsageSchema.safeParse(value);
	if (!parsed.success) throw new AntigravityAcpError("protocol", "Invalid Antigravity CLI usage JSON");
	const groups = parsed.data.command.data.groups;
	if (!groups.length) {
		throw new AntigravityAcpError("quota", "Antigravity quota unavailable: CLI usage returned no quota groups");
	}
	return {
		at: now,
		groups: groups.map((group) => ({
			displayName: group.name,
			buckets: group.buckets.map((bucket) => {
				const mapped: AntigravityQuotaSnapshot["groups"][number]["buckets"][number] = {
					window: bucket.window,
					remainingFraction: bucket.remaining_fraction,
				};
				if (bucket.reset_time !== undefined) mapped.resetTime = bucket.reset_time;
				return mapped;
			}),
		})),
	};
}

export interface AntigravityQuotaSnapshot {
	at: number;
	groups: { displayName: string; buckets: { window: string; remainingFraction: number; resetTime?: string }[] }[];
}

