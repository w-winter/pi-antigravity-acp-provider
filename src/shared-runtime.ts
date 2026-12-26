import type { Provider } from "@earendil-works/pi-ai";

import { QUALIFIED_CLI_RELEASE } from "./acp/cli-runtime.js";
import { loadConfig } from "./config.js";
import { PACKAGE_VERSION } from "./constants.js";
import { createAntigravityProvider } from "./provider.js";
import type { RuntimeHistory } from "./history-sync.js";
import { AntigravityRuntime, type AntigravityConnectionFactory } from "./runtime.js";

export interface SharedRuntime {
	runtime: AntigravityRuntime;
	provider: Provider<"antigravity-acp">;
	refs: number;
	version: string;
	/** Shape of this record and its runtime; instances never share across revisions, even within one package version. */
	revision: number;
	/**
	 * Outgoing Pi session ID by session manager, captured when a session shuts down for a fork.
	 * An in-memory fork reuses its manager, so the next extension instance finds its parent here.
	 */
	forkSources: WeakMap<object, string>;
	/** Pending runtime releases already announced in this Pi process. */
	announcedReleases: Set<string>;
}

// Pi loads every extension instance without a module cache, so the record lives on globalThis.
const KEY = Symbol.for("pi-antigravity-acp:runtime");
const slots = globalThis as unknown as Record<symbol, SharedRuntime | undefined>;
// 5: conversation-specific homes and context checks at tool and reply boundaries.
const STATE_REVISION = 5;
// This fork can upgrade agy without changing its npm package version.
const RUNTIME_VERSION = `${PACKAGE_VERSION}:${QUALIFIED_CLI_RELEASE.contractId}`;

export function acquireSharedRuntime(connectionFactory?: AntigravityConnectionFactory, history?: RuntimeHistory): SharedRuntime {
	let shared = slots[KEY];
	if (shared?.version !== RUNTIME_VERSION || shared.revision !== STATE_REVISION) {
		// A different package version or state revision never shares; an unreferenced old stack would otherwise leak.
		if (shared && shared.refs === 0) void shared.runtime.close();
		const config = loadConfig();
		const runtime = new AntigravityRuntime(connectionFactory, config.permissions, history, {
			toolActivityMode: config.toolActivity,
		});
		shared = {
			runtime,
			provider: createAntigravityProvider(runtime).provider,
			refs: 0,
			version: RUNTIME_VERSION,
			revision: STATE_REVISION,
			forkSources: new WeakMap(),
			announcedReleases: new Set(),
		};
		slots[KEY] = shared;
	}
	shared.refs += 1;
	return shared;
}

// Children loaded without extensions stream through the runtime without a ref, so only quit closes it.
export async function releaseSharedRuntime(shared: SharedRuntime, reason: string): Promise<void> {
	shared.refs = Math.max(0, shared.refs - 1);
	if (shared.refs > 0 || reason !== "quit") return;
	if (slots[KEY] === shared) delete slots[KEY];
	await shared.runtime.close();
}
