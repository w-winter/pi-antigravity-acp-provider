/**
 * Antigravity ACP runtimes whose native conversation storage this provider has
 * qualified for history reconstruction, and the minimal storage facts that
 * qualification established. See docs/plans/session-branching-native-contract-1.5.0.md.
 *
 * Field numbers and enum values are independently recorded wire facts observed
 * in the 1.5.0 runtime's protobuf descriptors and its written databases, and
 * requalified unchanged on 1.5.2. They cover only the records the provider
 * reads, rewrites or synthesizes. Each release has its own contract ID, so the
 * planner never copies a conversation one release wrote into another's.
 */

export interface QualifiedRuntime {
	/** Stable identity recorded on every generation produced under this contract. */
	contractId: string;
	version: string;
	/** Platform key in the runtime manifest, for example `darwin-aarch64`. */
	platform: string;
	/** SHA-256 of the signed upstream archive the qualification ran against. */
	archiveSha256: string;
}

export const QUALIFIED_RUNTIMES: readonly QualifiedRuntime[] = [
	{
		contractId: "agy-acp-1.5.0-darwin-aarch64-v1",
		version: "1.5.0",
		platform: "darwin-aarch64",
		archiveSha256: "c82ecb4ef476bfc35cbe5b2745cdddef873b99c9f5bd7fd11e5ca1fc1667a3fc",
	},
	{
		contractId: "agy-acp-1.5.2-darwin-aarch64-v1",
		version: "1.5.2",
		platform: "darwin-aarch64",
		archiveSha256: "123a16d5c40a8ac99e20f01a62b68dd860fd96b1c528dfb8eaa37ca8733d4845",
	},
];

export interface RuntimeArtifactIdentity {
	version: string;
	platform: string;
	archiveSha256: string;
}

/** Exact match on version, platform and signed archive digest; a version string alone never qualifies. */
export function findQualifiedRuntime(identity: RuntimeArtifactIdentity): QualifiedRuntime | undefined {
	return QUALIFIED_RUNTIMES.find((runtime) =>
		runtime.version === identity.version &&
		runtime.platform === identity.platform &&
		runtime.archiveSha256 === identity.archiveSha256,
	);
}

/** Whether any runtime has been qualified for this platform. */
export function platformHasQualifiedRuntime(platform: string): boolean {
	return QUALIFIED_RUNTIMES.some((runtime) => runtime.platform === platform);
}

/** Exact table definitions written by the 1.5.0 harness for a conversation database. */
export const NATIVE_SCHEMA = [
	"PRAGMA user_version=1",
	"CREATE TABLE `battle_mode_infos` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
	"CREATE TABLE `executor_metadata` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
	"CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
	"CREATE TABLE `parent_references` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
	"CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
	"CREATE TABLE `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))",
	"CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT \"main\",`data` blob,PRIMARY KEY (`id`))",
] as const;

/** `trajectory_meta.trajectory_type` of a root conversation. */
export const ROOT_TRAJECTORY_TYPE = 4;

export const STEP_TYPE = { viewFile: 8, userInput: 14, plannerResponse: 15, checkpoint: 23, mcpTool: 38, systemMessage: 101, invokeSubagent: 127, generic: 132 } as const;
export const STEP_STATUS = { done: 3, error: 7 } as const;
export const STEP_SOURCE = { model: 2, userExplicit: 4 } as const;

/** Protobuf field numbers by message. Wire types follow from the field kind. */
export const FIELD = {
	step: { type: 1, status: 4, metadata: 5, viewFile: 14, error: 31, userInput: 19, plannerResponse: 20, mcpTool: 47, systemMessage: 114, generic: 140 },
	stepMetadata: { source: 3, toolCall: 4, sourceTrajectoryStepInfo: 20 },
	sourceTrajectoryStepInfo: { trajectoryId: 1, stepIndex: 2, cascadeId: 4 },
	chatToolCall: { id: 1, name: 2, argumentsJson: 3, originalName: 9 },
	userInput: { query: 1, userResponse: 2, items: 3, media: 9 },
	textOrScopeItem: { text: 1 },
	media: { mimeType: 1, inlineData: 2 },
	plannerResponse: { response: 1, thinking: 3, toolCalls: 7, modifiedResponse: 8, rawThinking: 16, media: 20 },
	mcpTool: { serverName: 1, toolCall: 2, resultString: 3, media: 6, resultUri: 8 },
	viewFile: { absolutePathUri: 1, content: 4, rawContent: 9 },
	generatorMetadata: { chatModel: 1 },
	chatModelMetadata: { systemPrompt: 1, tools: 8 },
	toolDefinition: { name: 1 },
	generic: { args: 1, result: 2 },
	genericArgs: { value: 2 },
	genericResult: { result: 1, media: 4, fullOutputUri: 7, resultStruct: 10, resultValue: 11 },
	systemMessage: { message: 1, agentMessage: 4 },
	agentMessage: { recipient: 2 },
	errorDetails: { userErrorMessage: 1, shortError: 2, fullError: 3, modelErrorMessage: 9 },
	trajectoryMetadata: { agentScript: 4, rootConversationId: 6, workspaceUris: 7, staticConfig: 10 },
} as const;

/** Error text for a historical call whose result is absent from the selected Pi history. */
export const MISSING_RESULT_TEXT =
	"No result is present in the selected Pi history; this historical call was not executed during reconstruction.";
