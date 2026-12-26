import type { InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import fs from "node:fs";
import path from "node:path";

import {
	inspectAntigravityAuth,
	resolveAntigravityAcpDirectory,
	type AntigravityAuthHealth,
} from "./acp/antigravity.js";
import type { AntigravityAcpConnection, AntigravityConnectionOptions } from "./acp/connection.js";
import { abortError, AntigravityAcpError, errorMessage } from "./acp/errors.js";
import { HeadlessOAuthRelay, shouldUseHeadlessOAuth } from "./acp/headless-oauth.js";
import { ACCOUNT_SESSION_OPTIONS } from "./acp/native-tools.js";
import { accountExhaustedError, quotaExhaustion } from "./acp/quota.js";
import { sessionModels, type AcpModelInfo } from "./acp/session-state.js";
import { ensureAntigravityAcpReady } from "./acp/setup.js";
import { parseCliUsageQuota, type AntigravityQuotaSnapshot } from "./acp/usage-quota.js";
import { MANAGED_AUTH_MARKER } from "./constants.js";

const QUOTA_CACHE_MS = 60_000;

// Account sessions must not load a project's hooks or write generated skills into the checkout.
function accountCwd(): string {
	const directory = path.join(resolveAntigravityAcpDirectory(), "utility-cwd");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	return directory;
}

export interface ManualGoogleLoginInteraction {
	showAuthorizationUrl: (url: string, instructions: string) => void;
	promptForCallback: (signal: AbortSignal) => Promise<string>;
}

/** Runtime state account operations need: they never touch conversation bindings. */
export interface AccountHost {
	readonly ensureAgent: boolean;
	/** Changes when the runtime closes its processes, invalidating work started earlier. */
	epoch(): number;
	assertActive(): void;
	assertEpoch(epoch: number): void;
	createConnection(options: AntigravityConnectionOptions): AntigravityAcpConnection;
	readUsage(): Promise<string>;
}

/** Account operations use short-lived native CLI processes, separate from conversations. */
export class AntigravityAccount {
	private quotaCache: AntigravityQuotaSnapshot | undefined;
	private quotaInFlight: { epoch: number; snapshot: Promise<AntigravityQuotaSnapshot> } | undefined;

	constructor(private readonly host: AccountHost) {}

	clearQuota(): void {
		this.quotaCache = undefined;
	}

	async discoverModels(apiKey: string | undefined, signal?: AbortSignal): Promise<AcpModelInfo[]> {
		this.host.assertActive();
		const epoch = this.host.epoch();
		if (signal?.aborted) throw abortError();
		if (this.host.ensureAgent) await ensureAntigravityAcpReady();
		if (signal?.aborted) throw abortError();
		this.host.assertEpoch(epoch);
		const cwd = accountCwd();
		const connection = this.host.createConnection({ cwd });
		try {
			const initialize = await connection.initialize(signal);
			this.host.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.host.assertEpoch(epoch);
			const session = await connection.newSession(cwd, signal, [], ACCOUNT_SESSION_OPTIONS);
			this.host.assertEpoch(epoch);
			return sessionModels(session)?.availableModels ?? [];
		} finally {
			await connection.close();
		}
	}

	/** Returns cached quota from the native CLI usage command without model inference. */
	async quota(apiKey: string | undefined, signal?: AbortSignal): Promise<AntigravityQuotaSnapshot> {
		this.host.assertActive();
		if (signal?.aborted) throw abortError();
		if (this.quotaCache && Date.now() - this.quotaCache.at < QUOTA_CACHE_MS) return this.quotaCache;
		const epoch = this.host.epoch();
		if (this.quotaInFlight?.epoch !== epoch) {
			const request = {
				epoch,
				snapshot: this.readQuota(apiKey)
					.then((snapshot) => {
						if (this.host.epoch() === epoch) this.quotaCache = snapshot;
						return snapshot;
					})
					.finally(() => { if (this.quotaInFlight === request) this.quotaInFlight = undefined; }),
			};
			this.quotaInFlight = request;
		}
		const shared = this.quotaInFlight.snapshot;
		if (!signal) return shared;
		// One caller's abort must not cancel the request other callers share.
		return new Promise((resolve, reject) => {
			const onAbort = () => reject(abortError());
			signal.addEventListener("abort", onAbort, { once: true });
			shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	/** Reads uncached native usage using the CLI's cached sign-in. */
	async readQuota(_apiKey: string | undefined): Promise<AntigravityQuotaSnapshot> {
		this.host.assertActive();
		const epoch = this.host.epoch();
		if (this.host.ensureAgent) await ensureAntigravityAcpReady();
		this.host.assertEpoch(epoch);
		const text = await this.host.readUsage();
		this.host.assertEpoch(epoch);
		return parseCliUsageQuota(text);
	}

	async logout(): Promise<void> {
		this.host.assertActive();
		const epoch = this.host.epoch();
		if (this.host.ensureAgent) await ensureAntigravityAcpReady();
		this.host.assertEpoch(epoch);
		const connection = this.host.createConnection({ cwd: accountCwd() });
		try {
			await connection.initialize();
			this.host.assertEpoch(epoch);
			await connection.logout();
			this.host.assertEpoch(epoch);
		} finally {
			await connection.close();
		}
	}

	async loginGoogle(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: ManualGoogleLoginInteraction,
	): Promise<void> {
		this.host.assertActive();
		const epoch = this.host.epoch();
		if (this.host.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		this.host.assertEpoch(epoch);
		const useManualOAuth = manualInteraction !== undefined && shouldUseHeadlessOAuth();
		const relay = useManualOAuth ? new HeadlessOAuthRelay() : undefined;
		const cwd = accountCwd();
		const options: AntigravityConnectionOptions = { cwd };
		if (relay) options.env = relay.env;
		const connection = this.host.createConnection(options);
		try {
			const initialize = await connection.initialize();
			this.host.assertEpoch(epoch);
			const method = initialize.authMethods?.find((candidate) =>
				/log\s*in\s+with\s+google|google\s+account|oauth-personal/iu.test(
					`${candidate.id} ${candidate.name}`,
				),
			);
			if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise Google login");
			const authentication = connection.authenticate(
				{ methodId: method.id },
				signal,
				relay ? 10 * 60_000 : undefined,
			);
			void authentication.catch(() => undefined);
			if (relay && manualInteraction) await relayManualLogin(relay, manualInteraction, authentication, signal, onProgress);
			await authentication;
			this.host.assertEpoch(epoch);
			await connection.newSession(cwd, signal, [], ACCOUNT_SESSION_OPTIONS);
			this.host.assertEpoch(epoch);
		} finally {
			relay?.dispose();
			await connection.close();
		}
	}

	async verifyApiKey(
		apiKey: string,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<void> {
		this.host.assertActive();
		const epoch = this.host.epoch();
		if (this.host.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		this.host.assertEpoch(epoch);
		const cwd = accountCwd();
		const connection = this.host.createConnection({ cwd });
		try {
			const initialize = await connection.initialize();
			this.host.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.host.assertEpoch(epoch);
			await connection.newSession(cwd, signal, [], ACCOUNT_SESSION_OPTIONS);
			this.host.assertEpoch(epoch);
		} finally {
			await connection.close();
		}
	}

	async authHealth(apiKey?: string): Promise<AntigravityAuthHealth & { networkValid?: boolean; error?: string }> {
		const local = inspectAntigravityAuth();
		try {
			await this.discoverModels(apiKey ?? (hasUsableLocalAuth(local) ? MANAGED_AUTH_MARKER : undefined));
			return { ...local, networkValid: true };
		} catch (error) {
			return { ...local, networkValid: false, error: errorMessage(error) };
		}
	}
}

/** agy returns account notices as unmetered text or refusals. Fail before recording a successful reply. */
export function checkAccountNotice(modelId: string, message: AssistantMessage): void {
	const text = message.content.map(block => block.type === "text" ? block.text : "").join("").trim();
	if (text === "⚠ Verification Required") {
		throw new AntigravityAcpError("auth", "Open agy to verify your account, then retry in Pi.");
	}
	const quota = quotaExhaustion(text);
	if (quota) throw accountExhaustedError(modelId, quota.resetAt);
}

export async function authenticateForCredential(
	connection: AntigravityAcpConnection,
	initialize: InitializeResponse,
	apiKey: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	if (!apiKey || apiKey === MANAGED_AUTH_MARKER) return;
	const method = initialize.authMethods?.find((candidate) => {
		return "api-key" in (candidate._meta ?? {}) || /api key/iu.test(candidate.name);
	});
	if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise API-key authentication");
	await connection.authenticate({ methodId: method.id, _meta: { "api-key": apiKey } }, signal);
}

function hasUsableLocalAuth(health: AntigravityAuthHealth): boolean {
	return health.status === "api-key-env" || health.status === "oauth-cached";
}

/** Shows the Google authorization URL and forwards the pasted callback, unless saved credentials finish first. */
async function relayManualLogin(
	relay: HeadlessOAuthRelay,
	interaction: ManualGoogleLoginInteraction,
	authentication: Promise<void>,
	signal: AbortSignal | undefined,
	onProgress: ((message: string) => void) | undefined,
): Promise<void> {
	const captured = await raceAuthentication(relay.waitForAuthorization(signal), authentication);
	if (captured.authenticated) {
		onProgress?.("Antigravity reused the saved Google login.");
		return;
	}
	const instructions =
		"Open this URL in a browser on your local machine. After Google redirects to localhost, the page may fail to load; copy the complete localhost URL from the browser address bar and paste it below.";
	interaction.showAuthorizationUrl(captured.value.url, instructions);
	const promptController = new AbortController();
	let entered: Awaited<ReturnType<typeof raceAuthentication<string>>>;
	try {
		entered = await raceAuthentication(interaction.promptForCallback(promptController.signal), authentication);
	} catch (error) {
		promptController.abort();
		throw error;
	}
	if (entered.authenticated) {
		promptController.abort();
	} else {
		await relay.forwardCallback(entered.value, captured.value, signal);
	}
}

async function raceAuthentication<T>(
	step: Promise<T>,
	authentication: Promise<void>,
): Promise<{ authenticated: true } | { authenticated: false; value: T }> {
	return Promise.race([
		step.then((value) => ({ authenticated: false as const, value })),
		authentication.then(() => ({ authenticated: true as const })),
	]);
}
