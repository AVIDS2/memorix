import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TUI } from "../src/tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class LinesComponent implements Component {
	lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(): string[] {
		return this.lines;
	}

	invalidate(): void {}
}

describe("TUI viewport scrolling", () => {
	it("restores the live frame when the wheel scrolls back to the bottom", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		tui.addChild(new LinesComponent(["0", "1", "2", "3", "4", "5"]));
		tui.start();
		try {
			await terminal.waitForRender();
			tui.scrollViewportBy(2);
			await terminal.waitForRender();
			assert.equal(terminal.getViewport()[0].trim(), "0");
			tui.scrollViewportBy(-2);
			await terminal.waitForRender();
			assert.equal(terminal.getViewport()[0].trim(), "2");
		} finally { tui.stop(); }
	});

	it("renders older lines when scrolled up and returns to bottom when reset", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Line 0",
			"Line 1",
			"Line 2",
			"Line 3",
			"Line 4",
			"Line 5",
			"Line 6",
			"Line 7",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport().join("\n");
		assert.match(viewport, /Line 4/);
		assert.match(viewport, /Line 7/);

		tui.scrollViewportBy(2);
		await terminal.waitForRender();
		viewport = terminal.getViewport().join("\n");
		assert.match(viewport, /Line 2/);
		assert.match(viewport, /Line 5/);
		assert.ok(!viewport.includes("Line 7"));

		tui.resetViewportScroll();
		await terminal.waitForRender();
		viewport = terminal.getViewport().join("\n");
		assert.match(viewport, /Line 4/);
		assert.match(viewport, /Line 7/);

		tui.stop();
	});

	it("keeps the same viewport anchored while content grows above the live bottom", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Line 0",
			"Line 1",
			"Line 2",
			"Line 3",
			"Line 4",
			"Line 5",
			"Line 6",
			"Line 7",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		const outputAfterInitialRender = terminal.getOutput().length;

		tui.scrollViewportBy(2);
		await terminal.waitForRender();
		const anchoredViewport = terminal.getViewport().join("\n");
		assert.match(anchoredViewport, /Line 2/);
		assert.match(anchoredViewport, /Line 5/);

		component.lines.push("Line 8", "Line 9");
		tui.requestRender();
		await terminal.waitForRender();

		const viewportAfterAppend = terminal.getViewport().join("\n");
		assert.equal(viewportAfterAppend, anchoredViewport);
		assert.ok(!terminal.getOutput().slice(outputAfterInitialRender).includes("\x1b[3J"));

		tui.stop();
	});

	it("keeps full content history across consecutive manual scroll ticks", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Line 0",
			"Line 1",
			"Line 2",
			"Line 3",
			"Line 4",
			"Line 5",
			"Line 6",
			"Line 7",
			"Line 8",
			"Line 9",
			"Line 10",
			"Line 11",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		tui.scrollViewportBy(2);
		await terminal.waitForRender();
		assert.match(terminal.getViewport().join("\n"), /Line 6/);

		tui.scrollViewportBy(1);
		await terminal.waitForRender();
		const viewport = terminal.getViewport().join("\n");

		assert.match(viewport, /Line 5/);
		assert.ok(!viewport.includes("Line 0"), `viewport jumped to top:\n${viewport}`);

		tui.stop();
	});

	it("does not replay the top of the transcript while rendering anchored scroll updates", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Welcome card",
			"Startup diagnostics",
			"Prompt 1",
			"Response 1",
			"Prompt 2",
			"Response 2",
			"Prompt 3",
			"Response 3",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		tui.scrollViewportBy(2);
		await terminal.waitForRender();
		terminal.clearOutput();

		component.lines.push("Streaming response line");
		tui.requestRender();
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(!output.includes("Welcome card"), `scroll update replayed startup content:\n${output}`);
		assert.ok(!output.includes("Startup diagnostics"), `scroll update replayed startup diagnostics:\n${output}`);

		tui.stop();
	});

	it("manual scroll redraws do not append old frames into terminal scrollback", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Welcome card",
			"Startup diagnostics",
			"Prompt 1",
			"Response 1",
			"Prompt 2",
			"Response 2",
			"Prompt 3",
			"Response 3",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		terminal.clearOutput();
		tui.scrollViewportBy(2);
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(!output.includes("\r\nWelcome card"), `manual scroll replayed full transcript:\n${output}`);
		assert.ok(!output.includes("\r\nStartup diagnostics"), `manual scroll replayed startup diagnostics:\n${output}`);

		tui.stop();
	});

	it("forced redraw clears in place instead of appending the full transcript", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Welcome card",
			"Startup diagnostics",
			"Prompt 1",
			"Response 1",
			"Prompt 2",
			"Response 2",
			"Prompt 3",
			"Response 3",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		terminal.clearOutput();
		tui.requestRender(true);
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(output.includes("\x1b[2J\x1b[H\x1b[3J"), `forced redraw did not clear viewport and stale scrollback:\n${output}`);
		assert.ok(output.includes("Prompt 3"), `forced redraw did not include latest content:\n${output}`);

		tui.stop();
	});

	it("first render clears stale scrollback and writes full clean initial transcript", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Welcome card",
			"Startup diagnostics",
			"Prompt 1",
			"Response 1",
			"Prompt 2",
			"Response 2",
			"Editor",
			"Footer",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(output.includes("\x1b[2J\x1b[H\x1b[3J"), `first render did not clear viewport and scrollback:\n${output}`);
		assert.ok(output.includes("Welcome card"), `first render should include full clean history in scrollback:\n${output}`);
		assert.deepStrictEqual(terminal.getViewport(), [
			"Prompt 2",
			"Response 2",
			"Editor",
			"Footer",
		]);

		tui.stop();
	});

	it("closing a full-screen overlay after content shrinks clears the overlay in place", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Welcome card",
			"Prompt before resume",
			"Long response tail A",
			"Long response tail B",
			"Long response tail C",
			"Long response tail D",
			"Long response tail E",
			"Long response tail F",
		]);
		const overlay = new LinesComponent([
			"Resume Session (Current Folder)",
			"> old session",
			"  another session",
			"(1/79)",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		const handle = tui.showOverlay(overlay, { width: "100%", row: 0, col: 0, maxHeight: "100%" });
		await terminal.waitForRender();
		terminal.clearOutput();

		component.lines = [
			"Resumed prompt",
			"Resumed answer",
			"Resumed session",
		];
		handle.hide();
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(output.includes("\x1b[2J\x1b[H"), `overlay close did not clear/home first:\n${output}`);
		assert.ok(!output.includes("Resume Session"), `overlay close replayed selector into output:\n${output}`);
		assert.ok(!output.includes("Long response tail"), `overlay close replayed old transcript tail:\n${output}`);
		assert.match(terminal.getViewport().join("\n"), /Resumed session/);

		tui.stop();
	});

	it("discard stale queued renders after a scrollback-clearing redraw is requested", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Old session tail",
			"Resume Session (Current Folder)",
			"> old session",
		]);
		tui.addChild(component);
		tui.start();

		component.lines = [
			"Resumed prompt",
			"Resumed answer",
			"Resumed session",
		];
		tui.requestRenderAndClearScrollback();
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(output.includes("\x1b[3J"), `scrollback-clearing render did not clear scrollback:\n${output}`);
		assert.ok(!output.includes("Old session tail"), `stale queued render wrote old session tail:\n${output}`);
		assert.ok(!output.includes("Resume Session"), `stale queued render wrote resume selector:\n${output}`);
		assert.match(terminal.getViewport().join("\n"), /Resumed session/);

		tui.stop();
	});

	it("can rehydrate a resumed transcript into terminal scrollback after clearing the old session", async () => {
		const terminal = new VirtualTerminal(30, 4);
		const tui = new TUI(terminal);
		const component = new LinesComponent([
			"Old session prompt",
			"Old session response",
			"Resume Session (Current Folder)",
			"> old session",
		]);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		terminal.clearOutput();
		component.lines = [
			"Resumed prompt",
			"Resumed answer A",
			"Resumed answer B",
			"Resumed answer C",
			"Resumed answer D",
			"Resumed session",
		];
		tui.requestRenderAndClearScrollback({ restoreScrollback: true });
		await terminal.waitForRender();

		const output = terminal.getOutput();
		assert.ok(output.includes("\x1b[3J"), `scrollback was not cleared:\n${output}`);
		assert.ok(output.includes("\x1b[2J\x1b[H"), `viewport was not cleared:\n${output}`);
		assert.ok(!output.includes("Old session"), `old session content leaked into restored output:\n${output}`);
		assert.ok(!output.includes("Resume Session"), `selector leaked into restored output:\n${output}`);
		assert.ok(output.includes("Resumed prompt"), `restored transcript did not include the beginning:\n${output}`);
		assert.ok(output.includes("Resumed session"), `restored transcript did not include the end:\n${output}`);
		assert.match(terminal.getViewport().join("\n"), /Resumed session/);

		tui.stop();
	});
});
