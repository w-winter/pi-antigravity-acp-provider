import type { NativeToolsMode } from "../config.js";
import { mcpToolName, PI_MCP_SERVER_NAME } from "../mcp/bridge.js";

const DECLARED_PI_TOOL_PREFIX = `mcp_${PI_MCP_SERVER_NAME}_pi_`;

const BUILT_IN_REPLACEMENTS: readonly { readonly piNames: readonly string[]; readonly builtIn: string }[] = [
	{ piNames: ["read"], builtIn: "read_file" },
	{ piNames: ["edit"], builtIn: "edit_file" },
	{ piNames: ["write"], builtIn: "write_file" },
	{ piNames: ["bash", "powershell"], builtIn: "run_command" },
];

const REPLACEMENT_LIST = new Intl.ListFormat("en", { type: "conjunction" });

/** The name Antigravity declares to the model for a Pi tool served by the bridge. */
export function declaredPiTool(piName: string): string {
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
 * Appended through ACP when Antigravity's standard agent runs with its built-in tools available. Names only the
 * bridge tools actually declared in the session, in canonical order regardless of input order.
 */
export function preferMcpNote(declaredPiTools: readonly string[]): string {
	const declared = new Set(declaredPiTools);
	const replacements: string[] = [];
	for (const entry of BUILT_IN_REPLACEMENTS) {
		const present = entry.piNames.filter((name) => declared.has(name)).map(declaredPiTool);
		if (present.length > 0) replacements.push(`${present.join(" / ")} for ${entry.builtIn}`);
	}
	const rules = [
		`- A tool named <name> in the session instructions corresponds to ${DECLARED_PI_TOOL_PREFIX}<name> when declared.`,
	];
	if (replacements.length > 0) {
		rules.push(`- Replace built-in tools with their declared MCP equivalents: ${REPLACEMENT_LIST.format(replacements)}.`);
	}
	if (declared.has("codemode")) {
		rules.push(
			`- When you need multiple independent tool calls, chained tool steps, or filtered slices of large output, prefer ${declaredPiTool("codemode")} over issuing many separate calls.`,
		);
	}
	rules.push(
		declared.has("read")
			? `- Keep the behavioral guidance from earlier system instructions (such as locating targets before reading and reading bounded line ranges), applying it through the equivalent mcp_ tool and its parameters (for example, offset and limit on ${declaredPiTool("read")} instead of StartLine and EndLine).`
			: "- Keep the behavioral guidance from earlier system instructions, applying it through the equivalent mcp_ tool and its parameters.",
	);
	rules.push(
		"- Use a built-in tool only when no declared mcp_ tool provides that capability, not merely because an earlier instruction named the built-in tool.",
	);
	return [
		"<tool_routing>",
		"Use declared MCP tools (names starting with mcp_) instead of overlapping built-in tools. Built-in tool calls bypass the host session's hooks and are not recorded in its conversation history, so they are missing whenever the conversation is rebuilt from that history, as happens after compaction or branching.",
		"",
		"Where earlier system instructions conflict with this rule, this rule wins for tool selection:",
		...rules,
		"</tool_routing>",
	].join("\n");
}

/** Appended instructions are resent on new, load and resume; the process owns the agent and the denial hook. */
export type AntigravitySessionOptions =
	| Record<string, never>
	| { systemPrompt: { append: string } };

export const ACCOUNT_SESSION_OPTIONS: AntigravitySessionOptions = {};

export function antigravitySessionOptions(
	mode: NativeToolsMode,
	declaredPiTools: readonly string[],
): AntigravitySessionOptions {
	switch (mode) {
		case "all":
		case "none":
			return {};
		case "preferMcp":
			return { systemPrompt: { append: preferMcpNote(declaredPiTools) } };
		case "blocked":
			return { systemPrompt: { append: NATIVE_TOOLS_BLOCKED_NOTE } };
	}
}

/** Which agent each mode runs; quota accounting can differ between Antigravity's standard agent and a custom one. */
export function nativeToolsAgent(mode: NativeToolsMode): "standard agent" | "custom agent" {
	return mode === "none" ? "custom agent" : "standard agent";
}
