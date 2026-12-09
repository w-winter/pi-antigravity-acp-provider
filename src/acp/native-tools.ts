import type { NativeToolsMode } from "../config.js";
import { PI_MCP_SERVER_NAME } from "../mcp/bridge.js";

/** Appended through ACP for the process whose private agent removes native coding tools and denies task control. */
export const NATIVE_TOOLS_DISABLED_NOTE =
	"Antigravity's built-in coding tools are disabled in this session. Instructions that refer to them do not apply. " +
	"Use the available MCP tools instead. Native background-task control is also disabled.";

/** Eager MCP and appended instructions are resent on new, load and resume; the process owns native-tool policy. */
export type AntigravitySessionOptions =
	| Record<string, never>
	| { eagerMcpServers: [string]; systemPrompt: { append: string } };

export const ACCOUNT_SESSION_OPTIONS: AntigravitySessionOptions = {};

export function antigravitySessionOptions(mode: NativeToolsMode): AntigravitySessionOptions {
	switch (mode) {
		case "all":
			return {};
		case "none":
			return { eagerMcpServers: [PI_MCP_SERVER_NAME], systemPrompt: { append: NATIVE_TOOLS_DISABLED_NOTE } };
	}
}
