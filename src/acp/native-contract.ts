/**
 * The minimal native conversation storage facts that history reconstruction relies on. See
 * docs/plans/session-branching-native-contract-1.5.0.md.
 *
 * Field numbers and enum values are independently recorded wire facts observed in the standalone
 * 1.5.0 runtime's protobuf descriptors and its written databases, and requalified unchanged on
 * 1.5.2. The live session-branching tests qualify them on the `agy` CLI release that
 * `QUALIFIED_CLI_RELEASE` pins. They cover only the records the provider reads, rewrites or
 * synthesizes.
 */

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
export const TRUNCATION_MAX_TOKEN_LIMIT = 2;

/** Protobuf field numbers by message. Wire types follow from the field kind. */
export const FIELD = {
	step: { type: 1, status: 4, metadata: 5, viewFile: 14, error: 31, userInput: 19, plannerResponse: 20, mcpTool: 47, systemMessage: 114, generic: 140 },
	stepMetadata: { source: 3, toolCall: 4, sourceTrajectoryStepInfo: 20 },
	sourceTrajectoryStepInfo: { trajectoryId: 1, stepIndex: 2, cascadeId: 4 },
	chatToolCall: { id: 1, name: 2, argumentsJson: 3, originalName: 9 },
	userInput: { query: 1, userResponse: 2, items: 3, media: 9 },
	textOrScopeItem: { text: 1 },
	media: { mimeType: 1, inlineData: 2, uploadPath: 5, alternateUploadPath: 25 },
	plannerResponse: { response: 1, thinking: 3, toolCalls: 7, modifiedResponse: 8, rawThinking: 16, media: 20 },
	mcpTool: { serverName: 1, toolCall: 2, resultString: 3, media: 6, resultUri: 8 },
	viewFile: { absolutePathUri: 1, content: 4, rawContent: 9 },
	generatorMetadata: { chatModel: 1 },
	chatModelMetadata: { systemPrompt: 1, messages: 2, usage: 4, tools: 8, chatStart: 9, responseModel: 19, modelDisplayName: 21 },
	modelUsage: { model: 1, input: 2, cacheRead: 5 },
	chatStart: { contextWindow: 10 },
	contextWindow: { truncationReason: 2 },
	chatMessage: { media: 19 },
	toolDefinition: { name: 1 },
	generic: { args: 1, result: 2 },
	genericArgs: { value: 2 },
	genericResult: { result: 1, media: 4, fullOutputUri: 7, resultStruct: 10, resultValue: 11 },
	systemMessage: { message: 1, agentMessage: 4 },
	agentMessage: { recipient: 2 },
	errorDetails: { userErrorMessage: 1, shortError: 2, fullError: 3, modelErrorMessage: 9 },
	trajectoryMetadata: { agentScript: 4, rootConversationId: 6, workspaceUris: 7, staticConfig: 10 },
} as const;

// agy clips each model-facing user message at 192,000 bytes, including its opening tag.
export const MAX_USER_TEXT_BYTES = 192_000 - Buffer.byteLength("<USER_REQUEST>\n");

// The 48 KiB inline MCP result limit includes the prefix agy adds to failures.
const INLINE_RESULT_BYTES = 48 * 1024;
const ERROR_PREFIX_BYTES = Buffer.byteLength("Encountered error in step execution: ");

export function needsResultAttachment(text: string, failed: boolean): boolean {
	return Buffer.byteLength(text) + (failed ? ERROR_PREFIX_BYTES : 0) > INLINE_RESULT_BYTES;
}

/** Error text for a historical call whose result is absent from the selected Pi history. */
export const MISSING_RESULT_TEXT =
	"No result is present in the selected Pi history; this historical call was not executed during reconstruction.";
