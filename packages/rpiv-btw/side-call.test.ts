import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type StopReason,
	type UserMessage,
} from "@earendil-works/pi-ai";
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
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BTW_HISTORY_TOKEN_BUDGET,
	BTW_MAX_SESSION_HISTORIES,
	BTW_STATE_KEY,
	BTW_SYSTEM_PROMPT,
	type BtwTurn,
	registerBtwCommand,
} from "./btw.ts";
import type { BtwOverlayController } from "./btw-ui.ts";

const MODEL: Model<"openai-completions"> = {
	id: "fixture",
	name: "Fixture",
	provider: "offline",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 1000,
};
const LARGE_MODEL: Model<"openai-completions"> = { ...MODEL, id: "larger", contextWindow: 1_000_000 };
const OVERSIZED_TEXT = "z".repeat(160_000);

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

function response(stopReason: StopReason = "stop", overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "PRIVATE_REASONING" },
			{ type: "text", text: "Fixture answer" },
			...(stopReason === "toolUse"
				? [{ type: "toolCall" as const, id: "call-1", name: "read", arguments: {} }]
				: []),
		],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 1.1 },
		},
		stopReason,
		timestamp: 1,
		...overrides,
	};
}

function ended(message: AssistantMessage) {
	const stream = createAssistantMessageEventStream();
	stream.end(message);
	return stream;
}

function appendOversizedSections(session: SessionManager): void {
	session.appendMessage({ role: "system", content: "", sections: { instructions: OVERSIZED_TEXT }, timestamp: 1 });
	session.appendMessage(user("u".repeat(80_000)));
}

/** A branch whose overflow retry (halved budget) trims the large first turn. */
function appendShrinkableBranch(session: SessionManager): void {
	session.appendMessage(user("c".repeat(40_000)));
	session.appendMessage(response());
	session.appendMessage(user("Recent context"));
	session.appendMessage(response());
}

function storedTurns(): BtwTurn[] {
	const state = (globalThis as unknown as Record<symbol, { histories: Map<string, BtwTurn[]> } | undefined>)[
		BTW_STATE_KEY
	];
	return [...(state?.histories.values() ?? [])].flat();
}

function seedHistories(entries: [string, BtwTurn[]][]): void {
	(globalThis as unknown as Record<symbol, unknown>)[BTW_STATE_KEY] = { histories: new Map(entries) };
}

function setup() {
	const events = new Map<string, () => void>();
	const mockRegisterCommand = vi.fn<(name: string, command: RegisteredCommand) => void>();
	registerBtwCommand({
		on: (event: string, handler: () => void) => events.set(event, handler),
		registerCommand: mockRegisterCommand,
		getSettings: () => ({ retry: { maxRetries: 2, baseDelayMs: 0 } }),
	} as unknown as ExtensionAPI);
	const panels: BtwOverlayController[] = [];
	const mockStreamSimple = vi.fn<ModelRegistry["streamSimple"]>(() => ended(response()));
	const mockGetApiKeyAndHeaders = vi.fn<ModelRegistry["getApiKeyAndHeaders"]>(async () => ({ ok: true }));
	const sessionManager = SessionManager.inMemory();
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: MODEL,
		sessionManager,
		modelRegistry: { streamSimple: mockStreamSimple, getApiKeyAndHeaders: mockGetApiKeyAndHeaders },
		ui: {
			notify: vi.fn(),
			custom: vi.fn(
				(factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: () => void) => BtwOverlayController) => {
					let resolve!: () => void;
					const closed = new Promise<void>((done) => {
						resolve = done;
					});
					panels.push(
						factory(
							{ terminal: { rows: 200 }, requestRender: vi.fn() } as unknown as TUI,
							{
								fg: (_color: string, text: string) => text,
								bg: (_color: string, text: string) => text,
							} as unknown as Theme,
							{} as KeybindingsManager,
							resolve,
						),
					);
					return closed;
				},
			),
		},
	} as unknown as ExtensionCommandContext;
	const handler = mockRegisterCommand.mock.calls[0][1].handler;
	return {
		ctx,
		sessionManager,
		events,
		panels,
		mockStreamSimple,
		mockGetApiKeyAndHeaders,
		/** Run one /btw command to its answer, then dismiss the panel. */
		async ask(question: string) {
			const pending = handler(question, ctx);
			await vi.waitFor(() => expect(panels.length).toBeGreaterThan(0));
			await vi.waitFor(() => expect(panels.at(-1)!.render(200).join("\n")).not.toContain("    …"));
			const view = panels.at(-1)!.render(200).join("\n");
			panels.at(-1)!.dispose();
			await pending;
			return view;
		},
		handler,
	};
}

beforeEach(() => Reflect.deleteProperty(globalThis, BTW_STATE_KEY));

describe("session isolation", () => {
	it("sends no question from another session in the system prompt", async () => {
		const { ask, mockStreamSimple } = setup();
		seedHistories([
			["other-session", [{ userMessage: user("SYNTHETIC_PRIVATE_123"), assistantMessage: response() }]],
		]);

		await ask("Unrelated");

		const [, request] = mockStreamSimple.mock.calls[0];
		expect(request.systemPrompt).toBe(BTW_SYSTEM_PROMPT);
		expect(JSON.stringify(request)).not.toContain("SYNTHETIC_PRIVATE_123");
		expect(BTW_SYSTEM_PROMPT).not.toMatch(/across sessions/i);
	});
});

describe("retained history", () => {
	it("keeps a bounded history per session without thinking content", async () => {
		const { ask, ctx, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() =>
			ended(
				response("stop", {
					content: [
						{ type: "thinking", thinking: "PRIVATE_REASONING" },
						{ type: "text", text: "a".repeat(4000) },
					],
				}),
			),
		);
		const key = `memory:${ctx.sessionManager.getSessionId()}`;

		for (let i = 0; i < 20; i++) await ask(`Question ${i}`);

		const turns = storedTurns();
		expect(turns.length).toBeLessThan(20);
		expect(turns.at(-1)!.userMessage.content).toEqual([{ type: "text", text: "Question 19" }]);
		expect(JSON.stringify(turns)).not.toContain("PRIVATE_REASONING");
		expect([
			...(globalThis as unknown as Record<symbol, { histories: Map<string, BtwTurn[]> }>)[
				BTW_STATE_KEY
			].histories.keys(),
		]).toEqual([key]);
	});

	it("evicts the oldest session histories beyond the session cap", async () => {
		const { ask } = setup();
		seedHistories(
			Array.from({ length: BTW_MAX_SESSION_HISTORIES }, (_, i): [string, BtwTurn[]] => [
				`session-${i}`,
				[{ userMessage: user(`Old ${i}`), assistantMessage: response() }],
			]),
		);

		await ask("Newest");

		const keys = [
			...(globalThis as unknown as Record<symbol, { histories: Map<string, BtwTurn[]> }>)[
				BTW_STATE_KEY
			].histories.keys(),
		];
		expect(keys).toHaveLength(BTW_MAX_SESSION_HISTORIES);
		expect(keys).not.toContain("session-0");
		expect(keys).toContain("session-1");
	});
});

describe("request budget", () => {
	it("drops an oversized previous turn so the request fits", async () => {
		const { ask, ctx, mockStreamSimple } = setup();
		seedHistories([
			[
				`memory:${ctx.sessionManager.getSessionId()}`,
				[{ userMessage: user(OVERSIZED_TEXT), assistantMessage: response() }],
			],
		]);

		const view = await ask("Next?");

		expect(mockStreamSimple).toHaveBeenCalledOnce();
		expect(JSON.stringify(mockStreamSimple.mock.calls[0][1])).not.toContain(OVERSIZED_TEXT);
		expect(view).toContain("Fixture answer");
	});

	it("sends nothing when system sections exceed the model window", async () => {
		const { ask, sessionManager, mockStreamSimple } = setup();
		appendOversizedSections(sessionManager);

		const view = await ask("Next?");

		expect(mockStreamSimple).not.toHaveBeenCalled();
		expect(view).toMatch(/too large for offline:fixture.*nothing was sent/s);
	});

	it("does not resend an overflowed request that cannot shrink", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() =>
			ended(response("error", { content: [], errorMessage: "prompt is too long" })),
		);

		const view = await ask("Next?");

		expect(mockStreamSimple).toHaveBeenCalledOnce();
		expect(view).toContain("prompt is too long");
	});

	it("budgets with the model captured when the command started", async () => {
		const { ask, ctx, sessionManager, mockStreamSimple } = setup();
		let reads = 0;
		Object.defineProperty(ctx, "model", { get: () => (reads++ === 0 ? MODEL : LARGE_MODEL) });
		appendOversizedSections(sessionManager);

		await ask("Q?");

		expect(reads).toBe(1);
		expect(mockStreamSimple).not.toHaveBeenCalled();
	});
});

describe("stop reasons", () => {
	it("shows a length-limited answer as incomplete without storing it", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() => ended(response("length")));

		const view = await ask("Partial?");

		expect(view).toContain("Fixture answer");
		expect(view).toContain("answer incomplete: output limit reached");
		expect(storedTurns()).toEqual([]);
	});

	it("rejects a tool call without storing it", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() => ended(response("toolUse")));

		const view = await ask("Tool?");

		expect(view).toContain("/btw model tried to call a tool");
		expect(view).not.toContain("Fixture answer");
		expect(storedTurns()).toEqual([]);
	});

	it.each(["pending", "deferred"] as const)(
		"shows an error for stop reason %s without storing it",
		async (stopReason) => {
			const { ask, mockStreamSimple } = setup();
			mockStreamSimple.mockImplementation(() => ended(response(stopReason)));

			const view = await ask("Odd?");

			expect(view).toContain(`/btw call ended with unexpected stop reason "${stopReason}".`);
			expect(storedTurns()).toEqual([]);
		},
	);

	it("shows an error when the provider aborts without user cancellation", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() => ended(response("aborted")));

		const view = await ask("Aborted?");

		expect(view).toContain('/btw call ended with unexpected stop reason "aborted".');
		expect(storedTurns()).toEqual([]);
	});

	it("returns an error and stores nothing when overflow persists after the retry", async () => {
		const { ask, sessionManager, mockStreamSimple } = setup();
		appendShrinkableBranch(sessionManager);
		const usage = { ...response().usage, input: MODEL.contextWindow + 1 };
		mockStreamSimple.mockImplementation(() => ended(response("stop", { usage })));

		const view = await ask("Overflow?");

		expect(mockStreamSimple).toHaveBeenCalledTimes(2);
		expect(view).toContain("/btw request overflowed the context window of offline:fixture");
		expect(view).not.toContain("Fixture answer");
		expect(storedTurns()).toEqual([]);
	});

	it("does not store a single turn larger than the history budget", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() =>
			ended(response("stop", { content: [{ type: "text", text: "a".repeat(BTW_HISTORY_TOKEN_BUDGET * 4 + 4) }] })),
		);

		await ask("Huge?");

		expect(storedTurns()).toEqual([]);
	});
});

describe("request budget (measured)", () => {
	it("sends nothing when the usage anchor exceeds the limit though chars/4 fits", async () => {
		const { ask, sessionManager, mockStreamSimple } = setup();
		sessionManager.appendMessage(user("Small context"));
		const usage = { ...response().usage, input: 40_000, totalTokens: 40_010 };
		sessionManager.appendMessage(response("stop", { usage }));

		const view = await ask("Next?");

		expect(mockStreamSimple).not.toHaveBeenCalled();
		expect(view).toMatch(/too large for offline:fixture.*nothing was sent/s);
	});
});

describe("side-call usage", () => {
	it("shows tokens and cost summed over the overflow retry", async () => {
		const { ask, sessionManager, mockStreamSimple } = setup();
		appendShrinkableBranch(sessionManager);
		mockStreamSimple.mockReturnValueOnce(
			ended(response("error", { content: [], errorMessage: "prompt is too long" })),
		);

		const view = await ask("Cost?");

		expect(mockStreamSimple).toHaveBeenCalledTimes(2);
		expect(view).toContain("220 tokens · $2.2000");
	});

	it("keeps the first attempt's usage when the retry throws", async () => {
		const { ask, sessionManager, mockStreamSimple } = setup();
		appendShrinkableBranch(sessionManager);
		mockStreamSimple
			.mockReturnValueOnce(ended(response("error", { content: [], errorMessage: "prompt is too long" })))
			.mockImplementationOnce(() => {
				throw new Error("retry boom");
			});

		const view = await ask("Cost?");

		expect(mockStreamSimple).toHaveBeenCalledTimes(2);
		expect(view).toContain("/btw call threw: retry boom");
		expect(view).toContain("110 tokens · $1.1000");
	});
});

describe("authentication", () => {
	it("authenticates only through the abortable stream and settles on shutdown", async () => {
		const { ctx, events, handler, mockStreamSimple, mockGetApiKeyAndHeaders } = setup();
		mockGetApiKeyAndHeaders.mockReturnValue(new Promise(() => {}));
		mockStreamSimple.mockImplementation(() => createAssistantMessageEventStream());
		const pending = handler("Auth?", ctx);
		await vi.waitFor(() => expect(mockStreamSimple).toHaveBeenCalledOnce());

		events.get("session_shutdown")!();

		await expect(pending).resolves.toBeUndefined();
		expect(mockGetApiKeyAndHeaders).not.toHaveBeenCalled();
		expect(mockStreamSimple.mock.calls[0][2]!.signal!.aborted).toBe(true);
	});

	it("retries a dropped connection and shows the answer", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockReturnValueOnce(
			ended(
				response("error", {
					content: [],
					errorMessage:
						"Claude Code upstream connection lost before a response (relay failure AggregateError (ETIMEDOUT))",
				}),
			),
		);

		const view = await ask("Flaky?");

		expect(mockStreamSimple).toHaveBeenCalledTimes(2);
		expect(view).toContain("Fixture answer");
	});

	it("stops retrying after the configured maxRetries", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() =>
			ended(response("error", { content: [], errorMessage: "connection refused" })),
		);

		const view = await ask("Down?");

		expect(mockStreamSimple).toHaveBeenCalledTimes(3);
		expect(view).toContain("failed: connection refused");
	});

	it("shows the provider auth error with the model label", async () => {
		const { ask, mockStreamSimple } = setup();
		mockStreamSimple.mockImplementation(() =>
			ended(response("error", { content: [], errorMessage: "Provider is not configured: offline" })),
		);

		const view = await ask("Auth?");

		expect(view).toContain("/btw call to offline:fixture failed: Provider is not configured: offline");
	});
});
