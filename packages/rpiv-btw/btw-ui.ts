/**
 * btw-ui — dynamic-height bottom-slot overlay for /btw.
 *
 * Layout (grows with content, bottom-anchored, max = terminal height):
 *   banner (theme.bg stripe, padded to width)        sticky top
 *   blank
 *   history  — "/btw <q>" (muted), left-padded 2 cols
 *   blank    — only when there is history
 *   answer   — body wrapped at width-2, left-padded 2 cols
 *   blank
 *   footer   — key hints (dim)                       sticky bottom
 *
 * Natural height = fixed(4: banner, 2 blanks, footer) + (history ? history.length + 1 : 0)
 *                  + answerLines.length.
 * Pi-tui bottom-anchors the overlay so it grows upward with each /btw message.
 * If natural height > terminal rows, we clip from the top (older history scrolls off)
 * and ↑/↓ scroll the clip window.
 *
 * Keys (via matchesKey — handles ANSI + Kitty):
 *   Esc → abort in-flight call + dismiss
 *   ↑/↓ → scroll toward older/newer content (when content exceeds terminal)
 *   x   → clear current-session /btw history
 *   (f fork key deferred)
 */

import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { OverlayOptions } from "@earendil-works/pi-tui";
import {
	type Component,
	Key,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type BtwTurn, type BtwUsage, userMessageText } from "./btw-messages.ts";
import { terminalText } from "./terminal.ts";

const BTW_MAX_HEIGHT_RATIO = 0.85;

const BTW_OVERLAY_OPTIONS: OverlayOptions = {
	anchor: "bottom-center",
	width: "100%",
	maxHeight: `${BTW_MAX_HEIGHT_RATIO * 100}%`,
	margin: { left: 0, right: 0, bottom: 0 },
};

const SIDE_PAD = "  "; // 2-col left gutter for history, footer
const ANSWER_PAD = "    "; // 4-col left gutter for answer body (double of SIDE_PAD)
const BTW_LITERAL = "/btw";
const PENDING_GLYPH = "…";
const FOOTER_SCROLL = "↑/↓ to scroll";
const FOOTER_CLEAR = "x to clear history";
const FOOTER_DISMISS = "Esc to dismiss";
const FOOTER_SEP = " · ";
const MSG_TRIMMED = "context trimmed to fit budget";
const MSG_INCOMPLETE = "answer incomplete: output limit reached";
const formatUsage = (usage: BtwUsage) => `${usage.tokens} tokens · $${usage.cost.toFixed(4)}`;

type Mode = "pending" | "answer" | "error";

export interface ShowBtwOverlayParams {
	ctx: ExtensionCommandContext;
	question: string;
	history: BtwTurn[];
	controller: AbortController;
	onClearHistory: () => void;
}

export interface ShowBtwOverlayResult {
	overlayPromise: Promise<void>;
	controllerReady: Promise<BtwOverlayController>;
}

export class BtwOverlayController implements Component {
	private disposed = false;
	private readonly onAbort = () => this.dispose();
	private mode: Mode = "pending";
	private answer = "";
	private error = "";
	private scrollOffset = 0;
	private trimmed = false;
	private incomplete = false;
	private usage: BtwUsage | undefined;
	private history: BtwTurn[];

	constructor(
		private readonly question: string,
		history: BtwTurn[],
		private readonly theme: Theme,
		private readonly tui: TUI,
		private readonly done: (result?: undefined) => void,
		private readonly controller: AbortController,
		private readonly onClearHistory: () => void,
	) {
		this.question = terminalText(question).replace(/\s+/g, " ").trim();
		this.history = [...history];
		controller.signal.addEventListener("abort", this.onAbort, { once: true });
		if (controller.signal.aborted) queueMicrotask(this.onAbort);
	}

	setAnswer(text: string): void {
		if (this.disposed || this.controller.signal.aborted) return;
		this.mode = "answer";
		this.answer = terminalText(text);
		this.tui.requestRender();
	}

	setError(message: string): void {
		if (this.disposed || this.controller.signal.aborted) return;
		this.mode = "error";
		this.error = terminalText(message);
		this.tui.requestRender();
	}

	// Orthogonal to mode: a trimmed result is also a successful answer.
	// Idempotent; a fresh controller is built per /btw command in showBtwOverlay,
	// so there is no reset path.
	setTrimmed(): void {
		if (this.disposed || this.controller.signal.aborted) return;
		this.trimmed = true;
		this.tui.requestRender();
	}

	setIncomplete(): void {
		if (this.disposed || this.controller.signal.aborted) return;
		this.incomplete = true;
		this.tui.requestRender();
	}

	setUsage(usage: BtwUsage): void {
		if (this.disposed || this.controller.signal.aborted) return;
		this.usage = usage;
		this.tui.requestRender();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.controller.signal.removeEventListener("abort", this.onAbort);
		this.controller.abort();
		this.done();
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		if (matchesKey(data, Key.escape)) {
			this.dispose();
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.scrollOffset = this.scrollOffset + 1; // render clamps to the overflow
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.tui.requestRender();
			return;
		}
		if (data === "x") {
			this.history = [];
			this.onClearHistory();
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
	}

	render(width: number): string[] {
		const banner = this.renderBanner(width);
		const historyLines = this.history.map((h) => this.historyLine(userMessageText(h.userMessage), width));
		const answerLines = this.renderAnswer(width);
		const footerAvail = Math.max(1, width - SIDE_PAD.length);
		const footerParts: string[] = [];
		if (this.usage) footerParts.push(formatUsage(this.usage));
		if (this.mode !== "pending") footerParts.push(FOOTER_SCROLL);
		if (this.history.length > 0) footerParts.push(FOOTER_CLEAR);
		footerParts.push(FOOTER_DISMISS);
		const footer =
			SIDE_PAD + truncateToWidth(this.theme.fg("dim", footerParts.join(FOOTER_SEP)), footerAvail, "…", false);

		// Natural content: banner + blank + [history + blank] + answer [+ trim notice] + blank + footer
		// The banner already shows the current question, so it is not echoed again.
		const natural: string[] = [
			banner,
			"",
			...(historyLines.length > 0 ? [...historyLines, ""] : []),
			...answerLines,
			...[this.incomplete && MSG_INCOMPLETE, this.trimmed && MSG_TRIMMED]
				.filter((notice) => notice !== false)
				.map(
					(notice) =>
						ANSWER_PAD +
						truncateToWidth(this.theme.fg("warning", notice), Math.max(1, width - ANSWER_PAD.length), "…", false),
				),
			"",
			footer,
		];

		// Clip to terminal height if we overflow. Bottom-anchor keeps footer+answer visible;
		// ↑/↓ scrolls the top (history) up into the clipped region.
		const termRows = (this.tui.terminal as { rows?: number }).rows ?? 24;
		const maxRows = Math.max(4, Math.floor(termRows * BTW_MAX_HEIGHT_RATIO));
		if (natural.length <= maxRows) {
			this.scrollOffset = 0;
			return natural;
		}
		const excess = natural.length - maxRows;
		if (this.scrollOffset > excess) this.scrollOffset = excess;
		// scrollOffset=0 shows the BOTTOM (newest). Scrolling up reveals older history.
		const start = excess - this.scrollOffset;
		return natural.slice(start, start + maxRows);
	}

	invalidate(): void {
		// no-op — render recomputes from state each cycle
	}

	private renderBanner(width: number): string {
		const prefix = `${SIDE_PAD}${BTW_LITERAL} `;
		const prefixWidth = visibleWidth(prefix);
		const qAvail = Math.max(0, width - prefixWidth);
		const qTrunc = truncateToWidth(this.question, qAvail, "…", false);
		const raw = prefix + qTrunc;
		const padded = raw + " ".repeat(Math.max(0, width - visibleWidth(raw)));
		return this.theme.bg("customMessageBg", this.theme.fg("customMessageText", padded));
	}

	private historyLine(question: string, width: number): string {
		const qAvail = Math.max(0, width - SIDE_PAD.length);
		const qClean = terminalText(question).replace(/\s+/g, " ").trim();
		const raw = `${BTW_LITERAL} ${qClean}`;
		const trunc = truncateToWidth(raw, qAvail, "…", false);
		return SIDE_PAD + this.theme.fg("muted", trunc);
	}

	private wrapBodyLines(text: string, bodyWidth: number, colorFn?: (s: string) => string): string[] {
		const out: string[] = [];
		for (const ln of text.split("\n")) {
			const src = ln.length === 0 ? " " : ln;
			const colored = colorFn ? colorFn(src) : src;
			out.push(...wrapTextWithAnsi(colored, bodyWidth));
		}
		return out;
	}

	private renderAnswer(width: number): string[] {
		const bodyWidth = Math.max(1, width - ANSWER_PAD.length);
		const indent = (lines: string[]) => lines.map((l) => ANSWER_PAD + l);

		if (this.mode === "pending") {
			return indent([this.theme.fg("warning", PENDING_GLYPH)]);
		}
		if (this.mode === "error") {
			return indent(this.wrapBodyLines(this.error, bodyWidth, (s) => this.theme.fg("error", s)));
		}
		return indent(this.wrapBodyLines(this.answer, bodyWidth));
	}
}

export function showBtwOverlay(params: ShowBtwOverlayParams): ShowBtwOverlayResult {
	let resolveReady!: (controller: BtwOverlayController) => void;
	const controllerReady = new Promise<BtwOverlayController>((resolve) => {
		resolveReady = resolve;
	});

	const overlayPromise = params.ctx.ui.custom<void>(
		(tui, theme, _kb, done) => {
			const controller = new BtwOverlayController(
				params.question,
				params.history,
				theme,
				tui,
				done,
				params.controller,
				params.onClearHistory,
			);
			resolveReady(controller);
			return controller;
		},
		{ overlay: true, overlayOptions: BTW_OVERLAY_OPTIONS },
	);

	return { overlayPromise, controllerReady };
}
