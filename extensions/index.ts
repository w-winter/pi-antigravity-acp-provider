import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { inspectAntigravityAuth } from "../src/acp/antigravity.js";
import { describeCredentialStorage } from "../src/acp/credential-storage.js";
import type { HistoryEventStatus } from "../src/acp/history-events.js";
import { errorMessage } from "../src/acp/errors.js";
import { nativeToolsAgent } from "../src/acp/native-tools.js";
import { resolveAntigravityAcpEntry } from "../src/acp/process.js";
import {
	activeNativeContract,
	checkAntigravityAcpUpdate,
	inspectRuntimeSetup,
	pendingReleaseNotice,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";
import {
	isPermissionMode,
	isRuntimeUpdateMode,
	isToolActivityMode,
	loadConfig,
	permissionModeLabel,
	savePermissionMode,
	saveRuntimeUpdateMode,
	saveToolActivityMode,
	type PermissionMode,
} from "../src/config.js";
import {
	ACP_PROTOCOL_VERSION,
	ACP_SDK_VERSION,
	PACKAGE_VERSION,
	QUOTA_REQUEST_CHANNEL,
} from "../src/constants.js";
import type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";
import {
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
	type AntigravityConnectionFactory,
	type PermissionToolResult,
} from "../src/runtime.js";
import type { RuntimeHistory } from "../src/history-sync.js";
import { ATTACH_MEDIA, attachMedia, registerMedia } from "../src/media.js";
import { acquireSharedRuntime, releaseSharedRuntime } from "../src/shared-runtime.js";
import { runSetupWizard } from "../src/wizard.js";
import { completeAntigravityArguments } from "./command-completions.js";

export type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";

// Instances sharing an event bus all hear each request; the first to claim it replies. Pi loads every
// instance without a module cache, so the claims live on globalThis.
const CLAIMED_QUOTA_REQUESTS = Symbol.for("pi-antigravity-acp:quota-requests");
const claimSlots = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
const claimedQuotaRequests = (claimSlots[CLAIMED_QUOTA_REQUESTS] ??= new WeakSet());

export default function antigravityAcpExtension(pi: ExtensionAPI): void {
	registerAntigravityAcp(pi);
}

export function registerAntigravityAcp(
	pi: ExtensionAPI,
	connectionFactory?: AntigravityConnectionFactory,
	history?: RuntimeHistory,
): void {
	const shared = acquireSharedRuntime(connectionFactory, history);
	const { runtime, provider } = shared;
	pi.registerProvider(provider);
	registerMedia(pi);

	// Other extensions ask for quota with `{ reply }` and get exactly one `{ ok, quota | error }`.
	const unsubscribeQuota = pi.events.on(QUOTA_REQUEST_CHANNEL, (data) => {
		const reply = (data as { reply?: unknown } | undefined)?.reply;
		if (typeof reply !== "function" || claimedQuotaRequests.has(data as object)) return;
		claimedQuotaRequests.add(data as object);
		void runtime.account.quota(undefined).then(
			(quota) => ({ ok: true as const, quota }),
			(error: unknown) => ({ ok: false as const, error: errorMessage(error) }),
		).then((result) => {
			try {
				reply(result);
			} catch {
				// A failing listener must not get a second reply.
			}
		});
	});

	pi.registerTool({
		name: PERMISSION_TOOL_NAME,
		label: "Antigravity ACP Permission",
		description: "Presents an Antigravity ACP permission request to the user. Only call IDs emitted by the provider are valid.",
		parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
		executionMode: "sequential",
		// Antigravity can ask for permission only outside yolo.
		exposure: "model-only",
		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const request = runtime.getPermission(params.requestId);
			if (!request) throw new Error("This Antigravity permission request is missing, expired, or already used");
			const labels = request.options.map(
				(option, index) => `${index + 1}. ${option.label} [${option.kind.replaceAll("_", " ")}]`,
			);
			let selected: string | undefined;
			try {
				selected = await ctx.ui.select(request.title, labels);
			} catch {
				// Print/RPC/headless modes deny when no interactive selector is available.
			}
			const selectedIndex = selected === undefined ? -1 : labels.indexOf(selected);
			const optionId = selectedIndex < 0 ? undefined : request.options[selectedIndex]?.id;
			const details: PermissionToolResult = {
				kind: PERMISSION_RESULT_KIND,
				requestId: request.id,
				...(optionId === undefined ? {} : { optionId }),
				cancelled: optionId === undefined,
			};
			return {
				content: [
					{
						type: "text",
						text: optionId === undefined ? "Permission denied." : `Permission decision recorded: ${selected}`,
					},
				],
				details,
			};
		},
	});

	function providerLoadout(names: string[], providerId: string | undefined): string[] {
		const active = providerId === provider.id;
		const permission = active && runtime.getPermissionMode() !== "yolo";
		if (permission === names.includes(PERMISSION_TOOL_NAME) && active === names.includes(ATTACH_MEDIA)) return names;
		const next = names.filter(name => name !== PERMISSION_TOOL_NAME && name !== ATTACH_MEDIA);
		if (permission) next.push(PERMISSION_TOOL_NAME);
		if (active) next.push(ATTACH_MEDIA);
		return next;
	}

	function syncProviderTools(providerId: string | undefined): void {
		const active = pi.getActiveTools();
		const next = providerLoadout(active, providerId);
		if (next !== active) pi.setActiveTools(next);
	}

	pi.on("model_select", (event) => syncProviderTools(event.model.provider));
	let workspaceSkillDirs: string[] = [];
	pi.on("before_agent_start", (event, ctx) => {
		const options = event.systemPromptOptions;
		options.selectedTools = providerLoadout(options.selectedTools, ctx.model?.provider);
		if (ctx.model?.provider !== provider.id) return;
		const prompt = event.systemPrompt;
		workspaceSkillDirs = options.skills.flatMap(skill => {
			// agy may discover the same directory through both the symlinked and physical workspace paths.
			const start = skill.baseDir.lastIndexOf("/.agents/skills/");
			if (start < 0 || skill.sourceInfo.scope !== "project" || skill.disableModelInvocation || !prompt.includes(skill.filePath)) return [];
			return [skill.baseDir.slice(start)];
		});
	});

	const commandDefinition = {
		description: "Set up, inspect, update, or configure Google Antigravity ACP",
		getArgumentCompletions: completeAntigravityArguments,
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const command = args.trim() || "doctor";
			if (command === "attach" || command.startsWith("attach ")) {
				const file = command.slice("attach".length).trim();
				if (!file) return ctx.ui.notify("Usage: /antigravity-acp attach <path>", "warning");
				try {
					await attachMedia(pi, ctx, file, "command", ctx.signal);
				} catch (error) {
					ctx.ui.notify(errorMessage(error), "error");
				}
				return;
			}
			if (command === "setup") {
				await runSetupWizard(ctx.ui, runtime);
				return;
			}
			if (command === "update" || command === "update-runtime") {
				const result = await updateAntigravityAcpRuntime((message) => ctx.ui.notify(message, "info"));
				ctx.ui.notify(
					result.changed
						? `Installed verified Antigravity ACP ${result.version}. Restart Pi to move active sessions to it.`
						: `Antigravity ACP ${result.version} is already the latest signed release.`,
					"info",
				);
				return;
			}
			if (command === "updates" || command.startsWith("updates ")) {
				const requested = command.slice("updates".length).trim();
				if (!requested) {
					ctx.ui.notify(`Antigravity runtime updates: ${loadConfig().runtimeUpdates}`, "info");
					return;
				}
				if (!isRuntimeUpdateMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp updates [automatic|notify|manual]",
						"warning",
					);
					return;
				}
				saveRuntimeUpdateMode(requested);
				ctx.ui.notify(`Antigravity runtime updates: ${requested}`, "info");
				return;
			}
			if (command === "logout" || command === "account" || command === "switch-account") {
				await runtime.logout();
				ctx.ui.notify(
					"Local Antigravity credentials and saved conversation records were cleared; Antigravity's conversation files remain on disk. Run /logout for the old Pi marker, then /login to choose the next account.",
					"info",
				);
				return;
			}
			if (command === "quota") {
				const quota = await runtime.account.quota(undefined).then(
					formatQuota,
					(error: unknown) => `Antigravity quota: unavailable (${errorMessage(error)})`,
				);
				ctx.ui.notify([quota, formatMetrics((await runtime.snapshot()).metrics)].join("\n"), "info");
				return;
			}
			if (command === "qualify") {
				await runSetupWizard(ctx.ui, runtime);
				return;
			}
			if (command === "permissions" || command.startsWith("permissions ")) {
				let requested = command.slice("permissions".length).trim().replaceAll("-", "_");
				if (!requested) {
					const choices = [
						"yolo — allow commands and edits automatically (default)",
						"auto-edit — allow edits automatically; commands may ask",
						"default — ask before sensitive operations",
					];
					const selected = await ctx.ui.select("Antigravity permission mode", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!.replaceAll("-", "_");
				}
				if (!isPermissionMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp permissions [default|auto-edit|yolo]",
						"warning",
					);
					return;
				}
				const mode: PermissionMode = requested;
				await runtime.setPermissionMode(mode);
				savePermissionMode(mode);
				syncProviderTools(ctx.model?.provider);
				ctx.ui.notify(
					mode === "yolo"
						? "Antigravity permission mode: yolo. Commands and edits may run without confirmation."
						: `Antigravity permission mode: ${permissionModeLabel(mode)}.`,
					mode === "yolo" ? "warning" : "info",
				);
				return;
			}
			if (command === "tool-activity" || command.startsWith("tool-activity ")) {
				let requested = command.slice("tool-activity".length).trim().toLowerCase();
				if (!requested) {
					const choices = [
						"compact — show one line when an Antigravity built-in tool starts (default)",
						"off — hide Antigravity tool activity in thinking blocks",
						"full — show all Antigravity tool calls, updates, and output details",
					];
					const selected = await ctx.ui.select("Antigravity tool activity", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!;
				}
				if (!isToolActivityMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp tool-activity [off|compact|full]",
						"warning",
					);
					return;
				}
				runtime.setToolActivityMode(requested);
				saveToolActivityMode(requested);
				ctx.ui.notify(`Antigravity tool activity: ${requested}`, "info");
				return;
			}
			const verbose = command === "doctor --verbose";
			if (command !== "doctor" && command !== "status" && !verbose) {
				ctx.ui.notify(
					"Usage: /antigravity-acp [setup|doctor|status|quota|update|updates|logout|account|qualify|permissions|tool-activity|attach]",
					"warning",
				);
				return;
			}
			let entry: string;
			try {
				entry = resolveAntigravityAcpEntry();
			} catch (error) {
				entry = error instanceof Error ? error.message : String(error);
			}
			const snapshot = await runtime.snapshot(verbose);
			const { nativeTools } = loadConfig();
			const auth = inspectAntigravityAuth();
			const setup = inspectRuntimeSetup();
			const nativeContract = activeNativeContract();
			const update = await checkAntigravityAcpUpdate().catch(() => undefined);
			ctx.ui.notify(
				[
					`Antigravity ACP provider ${PACKAGE_VERSION}`,
					`Runtime: installed=${setup.installedVersion ?? "external/unknown"} approved=${update?.approvedVersion ?? setup.approvedVersion} registry=${update?.latestVersion ?? "unavailable"}${update?.pendingVersion ? ` pending=${update.pendingVersion}` : ""} updates=${setup.updateMode}; ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
					`Antigravity server: ${entry}`,
					`History reconstruction: ${nativeContract.kind === "qualified" ? `qualified (${nativeContract.runtime.contractId})` : `unavailable (${nativeContract.reason})`}`,
					formatHistoryEvents(snapshot.historyEvents),
					`Authentication: ${auth.status}${auth.authType ? ` (${auth.authType})` : ""}`,
					`Credential storage (preflight): ${describeCredentialStorage()}`,
					`Requested permission mode: ${permissionModeLabel(snapshot.permissionMode)}`,
					`Tool activity mode: ${snapshot.toolActivityMode}`,
					`Antigravity built-in tools: ${nativeTools} (${nativeToolsAgent(nativeTools)})`,
					`Active bindings: ${snapshot.bindings}`,
					formatMetrics(snapshot.metrics),
					...snapshot.processes.flatMap((item) => [
						`• pid=${item.pid ?? "?"} generation=${item.generation} model=${item.modelId} confirmedMode=${item.confirmedPermissionMode} alive=${item.alive} restored=${item.restored} agent=${item.agentVersion ?? "?"} mcpHttp=${item.mcpHttp} permission=${item.waitingForPermission} tools=${item.waitingForTools} ignoredStdoutNoise=${item.ignoredStdoutNoiseLines}`,
						`  omitted Pi tools: ${item.omittedTools.length ? item.omittedTools.map((tool) => `${tool.name} (${tool.reason})`).join("; ") : "none"}`,
						...(verbose && item.stderrTail ? [`  stderr (redacted): ${item.stderrTail}`] : []),
					]),
				].join("\n"),
				"info",
			);
		},
	};
	pi.registerCommand("antigravity-acp", commandDefinition);

	let updateCheck: NodeJS.Immediate | undefined;
	pi.on("session_start", (_event, ctx) => {
		const mode = loadConfig().runtimeUpdates;
		// The check can hash the installed CLI synchronously before it requests the manifest.
		const check = setImmediate(async () => {
			try {
				const update = await checkAntigravityAcpUpdate();
				if (updateCheck !== check) return;
				const notice = pendingReleaseNotice(update, shared.announcedReleases);
				if (notice) ctx.ui.notify(notice, "warning");
				if (mode === "notify" && update.updateAvailable) {
					ctx.ui.notify(`Antigravity ACP ${update.approvedVersion} is available. Run /antigravity-acp update.`, "info");
				}
			} catch {
				// An unavailable update service must not interrupt the session.
			}
		});
		updateCheck = check;
	});

	pi.on("session_start", (event, ctx) => {
		syncProviderTools(ctx.model?.provider);
		const manager = ctx.sessionManager;
		const inMemoryParent = event.reason === "fork" ? shared.forkSources.get(manager) : undefined;
		shared.forkSources.delete(manager);
		runtime.registerPiSession({
			piSessionId: manager.getSessionId(),
			sessionFile: manager.getSessionFile(),
			cwd: ctx.cwd,
			parentSessionFile: manager.getHeader()?.parentSession,
			parentPiSessionId: inMemoryParent,
			get workspaceSkillDirs() { return workspaceSkillDirs; },
			notify: (message, level) => ctx.ui.notify(message, level),
		});
	});

	// Selecting another tree point or compacting changes the history a parked prompt answered.
	pi.on("session_tree", (_event, ctx) => runtime.retirePiSelection(ctx.sessionManager.getSessionId()));
	pi.on("session_compact", (_event, ctx) => runtime.retirePiSelection(ctx.sessionManager.getSessionId()));

	pi.on("session_shutdown", async (event, ctx) => {
		clearImmediate(updateCheck);
		updateCheck = undefined;
		// Capture identity before awaiting: an in-memory fork reuses this manager for the child.
		const manager = ctx.sessionManager;
		const piSessionId = manager.getSessionId();
		if (event.reason === "fork") shared.forkSources.set(manager, piSessionId);
		unsubscribeQuota();
		await runtime.closePiSession(piSessionId);
		await releaseSharedRuntime(shared, event.reason);
	});
}

function formatHistoryEvents(status: HistoryEventStatus): string {
	const latest = status.latest ? `${status.latest.stage} (${status.latest.level}) at ${status.latest.at}` : "none this process";
	const event = `History events: latest=${latest}${status.writeError ? `; event log write failed: ${status.writeError}` : ""}`;
	const prompt = status.latestPrompt;
	if (!prompt) return event;
	const { input, cacheRead, cacheWrite, history, reason, warmMiss, copiedMessages, importedMessages } = prompt;
	const total = input === null || cacheRead === null ? 0 : input + cacheRead + (cacheWrite ?? 0);
	const share = total && cacheRead !== null ? ` (${Math.round(100 * cacheRead / total)}%)` : "";
	const route = [history, reason, warmMiss].filter(Boolean).join(", ");
	const idle = prompt.idleSeconds === null ? "" : ` after ${Math.round(prompt.idleSeconds)}s idle`;
	return [
		event,
		`Last ACP turn this process (requested ${prompt.model}, agy ${prompt.cliVersion}): ${route}${idle}; ${copiedMessages} copied, ${importedMessages} imported; ` +
			`${input ?? "unknown"} fresh, ${cacheRead ?? "unknown"} cached${share}`,
		`Last response: ${prompt.responseModel ?? "unverified"}, recorded effort: ${prompt.recordedEffort ?? "unknown"}; ` +
			`${prompt.modelMismatches} mismatch${prompt.modelMismatches === 1 ? "" : "es"}, ${prompt.unverifiedGenerations} unverified`,
		`First request: ${prompt.firstInput ?? "unknown"} fresh, ${prompt.firstCacheRead ?? "unknown"} cached`,
	].join("\n");
}

function formatMetrics(metrics: {
	totals: {
		turns: number;
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
	};
	latestQuota?: { remaining?: number; limit?: number; resetAt?: string; tier?: string; model?: string };
}): string {
	const totalTokens =
		metrics.totals.input +
		metrics.totals.output +
		metrics.totals.cacheRead +
		metrics.totals.cacheWrite;
	const quota = metrics.latestQuota;
	return [
		`Usage this process: turns=${metrics.totals.turns} tokens=${totalTokens} input=${metrics.totals.input} output=${metrics.totals.output} reasoning=${metrics.totals.reasoning} cacheRead=${metrics.totals.cacheRead}`,
		...(quota
			? [`Latest quota: remaining=${quota.remaining ?? "unknown"}/${quota.limit ?? "unknown"} reset=${quota.resetAt ?? "unknown"} tier=${quota.tier ?? "unknown"} model=${quota.model ?? "unknown"}`]
			: []),
	].join("\n");
}

function formatQuota(snapshot: AntigravityQuotaSnapshot): string {
	return [
		"Antigravity quota:",
		...snapshot.groups.map((group) => `  ${group.displayName}: ${group.buckets.length
			? group.buckets.map((bucket) => `${bucket.window} ${Math.round(bucket.remainingFraction * 100)}%${bucket.resetTime ? ` (resets ${bucket.resetTime})` : ""}`).join(", ")
			: "no percentage limits reported"}`),
	].join("\n");
}
