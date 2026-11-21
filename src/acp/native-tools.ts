import type { NativeToolsMode } from "../config.js";
import { PI_MCP_SERVER_NAME } from "../mcp/bridge.js";

/**
 * Appended to Antigravity's system prompt when its built-in tools are disabled. That prompt
 * still describes those tools and cannot be removed. The note does not name the client
 * harness or quote its instructions.
 */
export const NATIVE_TOOLS_DISABLED_NOTE =
	"This session runs in a different coding-agent harness that connects to Antigravity through ACP and cannot change the instructions above. " +
	"Antigravity's built-in tools, including any named above such as run_command, view_file, edit_file and invoke_subagent, are disabled in this session, " +
	"so instructions that depend on them do not apply. Use the MCP tools available in this session instead.";

/**
 * Antigravity's session options, sent as `_meta.antigravity` on session/new, load and resume.
 * Antigravity saves the tool filter with each conversation and restores it when a request omits
 * one, so both variants send an explicit filter. It does not save the appended prompt or the
 * eager servers, so those are sent with every request.
 */
export type AntigravitySessionOptions =
	/** Every built-in tool; also clears a filter an earlier session saved. */
	| { disabledTools: [] }
	/** No built-in tools, for sessions that run no model turn. */
	| { enabledTools: [] }
	/** No built-in tools. Pi's MCP tools load with their schemas, since the model cannot read Antigravity's schema files without view_file. */
	| { enabledTools: []; eagerMcpServers: [string]; systemPrompt: { append: string } };

/**
 * For model discovery, quota and login checks. With its built-in tools enabled, Antigravity writes
 * `skills/system/run-workflow/SKILL.md` into the session's working directory, which is the user's project.
 */
export const ACCOUNT_SESSION_OPTIONS: AntigravitySessionOptions = { enabledTools: [] };

export function antigravitySessionOptions(mode: NativeToolsMode): AntigravitySessionOptions {
	switch (mode) {
		case "all":
			return { disabledTools: [] };
		case "none":
			return { enabledTools: [], eagerMcpServers: [PI_MCP_SERVER_NAME], systemPrompt: { append: NATIVE_TOOLS_DISABLED_NOTE } };
	}
}
