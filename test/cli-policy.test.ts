import { describe, expect, it } from "vitest";
import { cliModeFor, normalizeCliPolicy } from "../src/acp/cli-policy.js";
import type { SessionState } from "../src/acp/session-state.js";

function state(currentModeId: string): SessionState {
	return {
		modes: { currentModeId, availableModes: [{ id: "default", name: "Default" }, { id: "accept-edits", name: "Accept edits" }, { id: "auto", name: "Auto" }] },
		configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentModeId,
			options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }, { value: "auto", name: "Auto" }] }],
	};
}

describe("CLI permission policy", () => {
	it("represents edit approval with the CLI's accept-edits mode", () => {
		expect(cliModeFor("auto_edit")).toBe("accept-edits");
		expect(normalizeCliPolicy(state("accept-edits"), "default").modes?.currentModeId).toBe("auto_edit");
	});

	it("represents yolo only for a process launched with permission checks disabled", () => {
		const ordinary = normalizeCliPolicy(state("default"), "default");
		const unrestricted = normalizeCliPolicy(state("default"), "yolo");
		expect(ordinary.modes?.currentModeId).toBe("default");
		expect(ordinary.modes?.availableModes.some((mode) => mode.id === "yolo")).toBe(false);
		expect(unrestricted.modes?.currentModeId).toBe("yolo");
		expect(unrestricted.modes?.availableModes.map((mode) => mode.id)).toEqual(["yolo"]);
		expect(unrestricted.configOptions?.[0]).toMatchObject({ currentValue: "yolo", options: [{ value: "yolo", name: "Default" }] });
		expect(cliModeFor("yolo")).toBe("default");
	});
});
