import type { NativeToolsMode } from "../config.js";
import { mcpToolName, PI_MCP_SERVER_NAME } from "../mcp/bridge.js";

/** The name Antigravity declares to the model for a Pi tool served by the bridge. */
function declaredPiTool(piName: string): string {
	return `mcp_${PI_MCP_SERVER_NAME}_${mcpToolName(piName)}`;
}

/**
 * Appended through ACP when Antigravity's standard agent runs with every built-in tool call denied. Its prompt
 * still describes those tools and cannot be removed.
 */
export const NATIVE_TOOLS_BLOCKED_NOTE =
	"Antigravity's built-in tools are disabled in this session, and calls to them are denied. Instructions that refer to them do not apply. " +
	"Use the available MCP tools instead.";

/**
 * Appended through ACP when Antigravity's standard agent runs with its built-in tools available. It names Pi's core
 * tools next to the built-in tools they replace.
 */
export const NATIVE_TOOLS_PREFER_MCP_NOTE =
	"Prefer the MCP tools, whose names start with mcp_, to built-in tools that do the same job. " +
	`For example, use ${declaredPiTool("read")}, ${declaredPiTool("edit")}, ${declaredPiTool("write")} and ${declaredPiTool("bash")} ` +
	"instead of read_file, edit_file, write_file and run_command. " +
	"Use a built-in tool only when no MCP tool can do the job.";

/** Appended instructions are resent on new, load and resume; the process owns the agent and the denial hook. */
export type AntigravitySessionOptions =
	| Record<string, never>
	| { systemPrompt: { append: string } };

export const ACCOUNT_SESSION_OPTIONS: AntigravitySessionOptions = {};

export function antigravitySessionOptions(mode: NativeToolsMode): AntigravitySessionOptions {
	switch (mode) {
		case "all":
		case "none":
			return {};
		case "preferMcp":
			return { systemPrompt: { append: NATIVE_TOOLS_PREFER_MCP_NOTE } };
		case "blocked":
			return { systemPrompt: { append: NATIVE_TOOLS_BLOCKED_NOTE } };
	}
}

/** Which agent each mode runs; quota accounting can differ between Antigravity's standard agent and a custom one. */
export function nativeToolsAgent(mode: NativeToolsMode): "standard agent" | "custom agent" {
	return mode === "none" ? "custom agent" : "standard agent";
}
