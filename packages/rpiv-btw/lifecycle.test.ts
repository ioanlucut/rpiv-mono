import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type KeybindingsManager,
	type ModelRegistry,
	type RegisteredCommand,
	SessionManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BTW_STATE_KEY, buildBtwMessages, registerBtwCommand } from "./btw.ts";
import { type BtwOverlayController, showBtwOverlay } from "./btw-ui.ts";

const MODEL: Model<"openai-completions"> = {
	id: "test",
	name: "Test",
	provider: "test",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 1000,
};

function response(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Answer" }],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

function setup() {
	const events = new Map<string, () => void>();
	const mockRegisterCommand = vi.fn<(name: string, command: RegisteredCommand) => void>();
	registerBtwCommand({
		on: (event: string, handler: () => void) => events.set(event, handler),
		registerCommand: mockRegisterCommand,
		getSettings: () => ({}),
	} as unknown as ExtensionAPI);
	const panels: BtwOverlayController[] = [];
	const closes: ReturnType<typeof vi.fn>[] = [];
	const requestRender = vi.fn();
	const theme = {
		fg: vi.fn((_color: string, text: string) => `\u001b[36m${text}\u001b[39m`),
		bg: vi.fn((_color: string, text: string) => `\u001b[44m${text}\u001b[49m`),
	};
	const mockStreamSimple = vi.fn<ModelRegistry["streamSimple"]>(() => {
		const stream = createAssistantMessageEventStream();
		stream.end(response());
		return stream;
	});
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: MODEL,
		sessionManager: SessionManager.inMemory(),
		modelRegistry: { streamSimple: mockStreamSimple },
		abort: vi.fn(),
		ui: {
			notify: vi.fn(),
			custom: vi.fn(
				(factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: () => void) => BtwOverlayController) => {
					let resolve!: () => void;
					const closed = new Promise<void>((done) => {
						resolve = done;
					});
					const close = vi.fn(() => resolve());
					const panel = factory(
						{ terminal: { rows: 200 }, requestRender } as unknown as TUI,
						theme as unknown as Theme,
						{} as KeybindingsManager,
						close,
					);
					panels.push(panel);
					closes.push(close);
					return closed;
				},
			),
		},
	} as unknown as ExtensionCommandContext;
	return {
		ctx,
		events,
		panels,
		closes,
		requestRender,
		mockStreamSimple,
		handler: mockRegisterCommand.mock.calls[0][1].handler,
	};
}

beforeEach(() => Reflect.deleteProperty(globalThis, BTW_STATE_KEY));
afterEach(() => vi.useRealTimers());

describe("terminal text boundaries", () => {
	it.each([
		"\u001b]52;c;TEST\u0007",
		"\u001b]0;TEST\u001b\\",
		"\u001b]8;;https://example.invalid\u001b\\",
		"\u001b[2J\u001b[H",
		"\u001b[31m",
		"\u0000\u0007\u0008\r\u007f\u009b",
	])("removes raw controls from questions, history, answers, and errors: %j", async (control) => {
		const { ctx } = setup();
		const raw = `before${control}after`;
		const overlay = showBtwOverlay({
			ctx,
			question: raw,
			history: [{ userMessage: { role: "user", content: raw, timestamp: 1 }, assistantMessage: response() }],
			controller: new AbortController(),
			onClearHistory: vi.fn(),
		});
		const panel = await overlay.controllerReady;
		panel.setAnswer(`${raw}\r\nnext\tcolumn`);
		const answerView = panel.render(200).join("\n");
		expect(answerView.match(/beforeafter/g)).toHaveLength(3);
		expect(answerView).toContain("next\tcolumn");
		expect(answerView).not.toContain(control);
		expect(answerView).toContain("\u001b[36m");
		expect(answerView).toContain("\u001b[44m");
		panel.setError(raw);
		const errorView = panel.render(200).join("\n");
		expect(errorView.match(/beforeafter/g)).toHaveLength(3);
		expect(errorView).not.toContain(control);
		expect(errorView).toContain("\u001b[36m");
		panel.handleInput("\u001b");
		await overlay.overlayPromise;
	});
});

describe("overlay disposal", () => {
	it.each(["abort", "dispose", "escape"] as const)(
		"closes exactly once on %s and ignores late updates",
		async (method) => {
			vi.useFakeTimers();
			const { ctx, closes, requestRender } = setup();
			const controller = new AbortController();
			const overlay = showBtwOverlay({
				ctx,
				question: "Question",
				history: [],
				controller,
				onClearHistory: vi.fn(),
			});
			const panel = await overlay.controllerReady;
			if (method === "abort") controller.abort();
			if (method === "dispose") panel.dispose();
			if (method === "escape") panel.handleInput("\u001b");
			const closed = vi.fn();
			void overlay.overlayPromise.then(closed);
			await Promise.resolve();

			expect(closed).toHaveBeenCalledOnce();
			expect(controller.signal.aborted).toBe(true);
			panel.dispose();
			panel.handleInput("\u001b");
			const renders = requestRender.mock.calls.length;
			panel.setAnswer("Late answer");
			panel.setError("Late error");
			panel.setTrimmed();
			panel.handleInput("x");
			vi.advanceTimersByTime(5000);
			expect(closes[0]).toHaveBeenCalledOnce();
			expect(requestRender).toHaveBeenCalledTimes(renders);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("closes an overlay whose controller was already aborted", async () => {
		const { ctx, closes } = setup();
		const controller = new AbortController();
		controller.abort();
		const overlay = showBtwOverlay({ ctx, question: "Question", history: [], controller, onClearHistory: vi.fn() });
		await overlay.overlayPromise;
		expect(closes[0]).toHaveBeenCalledOnce();
	});
});

describe("session shutdown", () => {
	it("aborts every deferred stream and closes its overlay without aborting the main agent", async () => {
		const { ctx, events, handler, panels, closes, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation((_model, _request, options) => {
			const stream = createAssistantMessageEventStream();
			options!.signal!.addEventListener("abort", () => stream.end({ ...response(), stopReason: "aborted" }), {
				once: true,
			});
			return stream;
		});
		const first = handler("First question", ctx);
		const second = handler("Second question", ctx);
		await vi.waitFor(() => expect(mockStreamSimple).toHaveBeenCalledTimes(2));
		events.get("session_shutdown")!();
		events.get("session_shutdown")!();
		await Promise.all([first, second]);

		expect(mockStreamSimple.mock.calls.map(([, , options]) => options!.signal!.aborted)).toEqual([true, true]);
		expect(closes).toHaveLength(2);
		for (const close of closes) expect(close).toHaveBeenCalledOnce();
		for (const panel of panels) panel.dispose();
		expect(ctx.abort).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("cancels only the selected deferred call on Escape", async () => {
		const { ctx, events, handler, panels, closes, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation((_model, _request, options) => {
			const stream = createAssistantMessageEventStream();
			options!.signal!.addEventListener("abort", () => stream.end({ ...response(), stopReason: "aborted" }), {
				once: true,
			});
			return stream;
		});
		const first = handler("First question", ctx);
		const second = handler("Second question", ctx);
		await vi.waitFor(() => expect(mockStreamSimple).toHaveBeenCalledTimes(2));
		panels[0].handleInput("\u001b");
		await first;
		expect(mockStreamSimple.mock.calls.map(([, , options]) => options!.signal!.aborted)).toEqual([true, false]);
		expect(closes[0]).toHaveBeenCalledOnce();
		expect(closes[1]).not.toHaveBeenCalled();
		expect(ctx.abort).not.toHaveBeenCalled();
		events.get("session_shutdown")!();
		await second;
		expect(closes[1]).toHaveBeenCalledOnce();
	});

	it("closes completed overlays on shutdown", async () => {
		const { ctx, events, handler, closes, requestRender } = setup();
		const pending = handler("Question", ctx);
		await vi.waitFor(() => expect(requestRender).toHaveBeenCalled());
		events.get("session_shutdown")!();
		await pending;
		expect(closes[0]).toHaveBeenCalledOnce();
		expect(ctx.abort).not.toHaveBeenCalled();
	});

	it("does not start a stream when shutdown precedes controller readiness", async () => {
		const { ctx, events, handler, closes, mockStreamSimple } = setup();
		const pending = handler("Question", ctx);
		events.get("session_shutdown")!();
		await pending;
		expect(mockStreamSimple).not.toHaveBeenCalled();
		expect(closes[0]).toHaveBeenCalledOnce();
	});

	it("ignores a late overflow response after shutdown without retrying or saving history", async () => {
		const { ctx, events, handler, mockStreamSimple, requestRender } = setup();
		const stream = createAssistantMessageEventStream();
		mockStreamSimple.mockReturnValue(stream);
		const pending = handler("Cancelled question", ctx);
		await vi.waitFor(() => expect(mockStreamSimple).toHaveBeenCalledOnce());
		events.get("session_shutdown")!();
		stream.end({ ...response(), stopReason: "error", errorMessage: "prompt is too long" });
		await pending;
		expect(mockStreamSimple).toHaveBeenCalledOnce();
		expect(requestRender).not.toHaveBeenCalled();
		expect(buildBtwMessages(ctx, MODEL, { role: "user", content: "Next", timestamp: 1 }).messages).toHaveLength(1);
	});
});
