import type { PermissionMode } from "../config.js";
import { selectorValues, type SessionState } from "./session-state.js";

/** ACP mode used with the process policy selected when the CLI was launched. */
export function cliModeFor(mode: string): string {
	switch (mode) {
		case "default":
		case "yolo":
			return "default";
		case "auto_edit":
			return "accept-edits";
		default:
			return mode;
	}
}

/**
 * Converts CLI modes into the provider's permission policy. An unrestricted process cannot become
 * restricted by changing its ACP mode, so only yolo is available until that process is replaced.
 */
export function normalizeCliPolicy(state: SessionState, processPolicy: PermissionMode): SessionState {
	const modeId = (id: string): string => {
		if (id === "accept-edits") return "auto_edit";
		return id === "default" && processPolicy === "yolo" ? "yolo" : id;
	};
	const available = (id: string): boolean => processPolicy !== "yolo" || id === "default";
	const normalized = { ...state };
	if (state.modes) normalized.modes = {
		currentModeId: modeId(state.modes.currentModeId),
		availableModes: state.modes.availableModes.filter((mode) => available(mode.id)).map((mode) => ({ ...mode, id: modeId(mode.id) })),
	};
	if (state.configOptions) normalized.configOptions = state.configOptions.map((option) => {
		if (option.type !== "select" || (option.id !== "mode" && option.category !== "mode")) return option;
		return {
			...option,
			currentValue: modeId(option.currentValue),
			options: selectorValues(option).filter((entry) => available(entry.value)).map((entry) => ({ ...entry, value: modeId(entry.value) })),
		};
	});
	return normalized;
}
