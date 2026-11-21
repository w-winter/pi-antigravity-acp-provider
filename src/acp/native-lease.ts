import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";

import { AntigravityAcpError, errorMessage } from "./errors.js";

const RECORDED_CLAIM = Type.Object({ nonce: Type.String() });

export interface WriterClaim {
	readonly nativeSessionId: string;
	readonly nonce: string;
}

/**
 * Exclusive writer claims for native conversations, shared by every provider
 * process using the same Antigravity storage directory. A claim is held for
 * the lifetime of the runtime process writing the conversation and released
 * only by its holder after that process exits. A claim left by a crash is never
 * reclaimed by age: its conversation remains usable as a read-only source.
 */
export class NativeWriterClaims {
	private readonly directory: string;

	constructor(storageDirectory: string) {
		this.directory = path.join(storageDirectory, "pi-branching-claims");
	}

	/** Returns undefined when another holder owns the conversation. */
	acquire(nativeSessionId: string): WriterClaim | undefined {
		const claim = { nativeSessionId, nonce: randomUUID() };
		try {
			fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
			fs.writeFileSync(this.file(nativeSessionId), JSON.stringify({ nonce: claim.nonce, pid: process.pid, at: Date.now() }), { flag: "wx", mode: 0o600 });
			return claim;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return undefined;
			throw new AntigravityAcpError("history_io", `Could not claim native conversation: ${errorMessage(error)}`, { cause: error });
		}
	}

	/** Removes the claim file only while it still carries this holder's nonce. */
	release(claim: WriterClaim): void {
		const file = this.file(claim.nativeSessionId);
		let recorded: unknown;
		try {
			recorded = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (error) {
			// A claim that is already gone has nothing left to release.
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
			throw new AntigravityAcpError("history_io", `Could not read native writer claim: ${errorMessage(error)}`, { cause: error });
		}
		// A replaced claim belongs to another holder.
		if (Value.Check(RECORDED_CLAIM, recorded) && recorded.nonce === claim.nonce) fs.rmSync(file, { force: true });
	}

	private file(nativeSessionId: string): string {
		// The identity names a file, so it must be a plain identifier that cannot leave this directory.
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(nativeSessionId)) throw new AntigravityAcpError("history_io", "Invalid native session identity");
		return path.join(this.directory, `${nativeSessionId}.json`);
	}
}
