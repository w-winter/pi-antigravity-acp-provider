import type { NativeToolsMode } from "../config.js";

/**
 * Appended through ACP when Antigravity's standard agent runs with every built-in tool call denied. Its prompt
 * still describes those tools and cannot be removed.
 */
export const NATIVE_TOOLS_BLOCKED_NOTE =
	"Antigravity's built-in tools are disabled in this session, and calls to them are denied. Instructions that refer to them do not apply. " +
	"Use the available MCP tools instead.";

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
		case "blocked":
			return { systemPrompt: { append: NATIVE_TOOLS_BLOCKED_NOTE } };
	}
}

/** Which agent each mode runs; quota accounting can differ between Antigravity's standard agent and a custom one. */
export function nativeToolsAgent(mode: NativeToolsMode): "standard agent" | "custom agent" {
	return mode === "none" ? "custom agent" : "standard agent";
}
