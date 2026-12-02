import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { BtwOverlayController } from "./btw-ui.ts";

const UP = "\u001b[A";
const DOWN = "\u001b[B";

function panel() {
	const controller = new BtwOverlayController(
		"Q",
		[],
		{ fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme,
		{ terminal: { rows: 10 }, requestRender: () => {} } as unknown as TUI,
		() => {},
		new AbortController(),
		() => {},
	);
	controller.setAnswer(Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n"));
	return controller;
}

describe("overflowing overlay scroll", () => {
	it("shows older content on up and returns to the newest content on down", () => {
		const controller = panel();
		const newest = controller.render(80);

		controller.handleInput(UP);
		const older = controller.render(80);
		controller.handleInput(DOWN);

		expect(older[0]).toBe("    line-23");
		expect(newest[0]).toBe("    line-24");
		expect(controller.render(80)).toEqual(newest);
	});

	it("does not scroll below the newest content", () => {
		const controller = panel();
		const newest = controller.render(80);

		controller.handleInput(DOWN);

		expect(controller.render(80)).toEqual(newest);
	});
});

describe("overlay question", () => {
	it("shows the current question once, on the banner", () => {
		const controller = new BtwOverlayController(
			"current question",
			[{ userMessage: { role: "user", content: "older question", timestamp: 1 } } as never],
			{ fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme,
			{ terminal: { rows: 40 }, requestRender: () => {} } as unknown as TUI,
			() => {},
			new AbortController(),
			() => {},
		);
		controller.setAnswer("answer");
		const lines = controller.render(80);

		expect(lines.filter((line) => line.includes("current question"))).toHaveLength(1);
		expect(lines.filter((line) => line.includes("older question"))).toHaveLength(1);
	});
});
