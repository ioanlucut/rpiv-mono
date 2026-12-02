import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
} from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type MessageEndEvent,
	type ModelRegistry,
	type RegisteredCommand,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BTW_STATE_KEY, buildBtwMessages, executeBtw } from "./btw.ts";
import { type BtwOverlayController, showBtwOverlay } from "./btw-ui.ts";
import extension from "./index.ts";

vi.mock("./btw-ui.ts", () => ({ showBtwOverlay: vi.fn() }));

const MODEL: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test model",
	api: "openai-completions",
	provider: "test",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 1000,
};

function user(content: string): Message & { role: "user" } {
	return { role: "user", content, timestamp: 1 };
}

function assistant(text = "Answer"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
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

function stream(response: AssistantMessage) {
	const result = createAssistantMessageEventStream();
	result.end(response);
	return result;
}

function setup() {
	const sessionManager = SessionManager.inMemory();
	const mockStreamSimple = vi.fn<ModelRegistry["streamSimple"]>(() => stream(assistant()));
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: MODEL,
		sessionManager,
		modelRegistry: {
			streamSimple: mockStreamSimple,
		},
		ui: { notify: vi.fn(), custom: vi.fn() },
	} as unknown as ExtensionCommandContext;
	const mockOn = vi.fn<(event: string, handler: (event: MessageEndEvent, ctx: ExtensionContext) => unknown) => void>();
	const mockRegisterCommand = vi.fn<(name: string, command: RegisteredCommand) => void>();
	extension({ on: mockOn, registerCommand: mockRegisterCommand, getSettings: () => ({}) } as unknown as ExtensionAPI);
	return {
		ctx,
		sessionManager,
		mockStreamSimple,
		handler: mockRegisterCommand.mock.calls[0][1].handler,
		async emitMessageEnd(message: Message) {
			for (const [event, handler] of mockOn.mock.calls) {
				if (event === "message_end") await handler({ type: "message_end", message }, ctx);
			}
		},
	};
}

function editedBranch(session: SessionManager) {
	session.appendMessage(user("Earlier context"));
	session.appendMessage(user("old context ".repeat(2000)));
	session.appendMessage(assistant("Old answer"));
	const edited = session.appendMessage(user("UNEDITED_CONTENT"));
	session.appendMessage({
		role: "system",
		content: "Keep instructions",
		timestamp: 1,
		toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
		toolsRemoved: [{ name: "write" }],
	});
	const call = assistant();
	call.content = [
		{ type: "toolCall", id: "read-1", name: "read", arguments: {} },
		{ type: "toolCall", id: "read-2", name: "read", arguments: {} },
	];
	call.stopReason = "toolUse";
	session.appendMessage(call);
	const result = session.appendMessage({
		role: "toolResult",
		toolCallId: "read-1",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "UNREDACTED_RESULT" }],
		timestamp: 1,
	});
	session.appendMessage({
		role: "toolResult",
		toolCallId: "read-2",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "Second result" }],
		timestamp: 1,
	});
	session.appendMessage(assistant("Latest answer"));
	const removed = session.appendMessage(user("REMOVED_CONTENT"));
	session.appendContextEdit(edited, { content: "Edited question" });
	session.appendContextEdit(result, { content: "Redacted result" });
	session.appendContextEdit(removed, null);
}

beforeEach(() => {
	Reflect.deleteProperty(globalThis, BTW_STATE_KEY);
	vi.clearAllMocks();
	vi.mocked(showBtwOverlay).mockReturnValue({
		overlayPromise: Promise.resolve(),
		controllerReady: Promise.resolve({
			setAnswer: vi.fn(),
			setError: vi.fn(),
			setTrimmed: vi.fn(),
			setIncomplete: vi.fn(),
			setUsage: vi.fn(),
		} as unknown as BtwOverlayController),
	});
});

describe("fresh side-question context", () => {
	it("includes the assistant persisted after its message-end event and later user input", async () => {
		const { ctx, sessionManager, emitMessageEnd } = setup();
		sessionManager.appendMessage(user("Initial question"));
		const latest = assistant("Latest persisted answer");
		await emitMessageEnd(latest);
		sessionManager.appendMessage(latest);
		sessionManager.appendMessage(user("Later user input"));

		const built = buildBtwMessages(ctx, MODEL, user("Side question"));

		expect(built.messages).toContain(latest);
		expect(built.messages.slice(-2)).toEqual([user("Later user input"), user("Side question")]);
	});

	it("reads new context edits and compaction without a lifecycle cache invalidation", async () => {
		const { ctx, sessionManager, emitMessageEnd } = setup();
		sessionManager.appendMessage({
			role: "system",
			content: "Retained prompt",
			timestamp: 1,
			toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
		});
		sessionManager.appendMessage(user("Summarized content"));
		const kept = sessionManager.appendMessage(user("Original kept content"));
		const latest = assistant();
		sessionManager.appendMessage(latest);
		await emitMessageEnd(latest);
		sessionManager.appendCompaction("Compact summary", kept, 5000);
		sessionManager.appendContextEdit(kept, { content: "Edited kept content" });

		const text = JSON.stringify(buildBtwMessages(ctx, MODEL, user("Side question")).messages);

		expect(text).toContain("Compact summary");
		expect(text).toContain("Retained prompt");
		expect(text).not.toMatch(/toolsAdded|toolsRemoved/);
		expect(text).toContain("Edited kept content");
		expect(text).not.toContain("Original kept content");
		expect(text).not.toContain("Summarized content");
	});
});

describe("projected context budgeting", () => {
	it("trims projected turns without restoring edited content, omissions, or tool declarations", () => {
		const { ctx, sessionManager } = setup();
		editedBranch(sessionManager);

		const built = buildBtwMessages(ctx, MODEL, user("Side question"), 200);
		const text = JSON.stringify(built.messages);

		expect(built.branchWasTrimmed).toBe(true);
		expect(built.stubbed).toBe(false);
		expect(text).toContain("Edited question");
		expect(text).toContain("Redacted result");
		expect(text).toContain("Keep instructions");
		expect(text).not.toMatch(/UNEDITED_CONTENT|UNREDACTED_RESULT|REMOVED_CONTENT|old context/);
		expect(text).not.toMatch(/toolsAdded|toolsRemoved/);
		expect(built.messages.map((message) => message.role)).toEqual([
			"user",
			"system",
			"assistant",
			"toolResult",
			"toolResult",
			"assistant",
			"user",
		]);
	});

	it("skips the whole tool exchange when a cut falls between parallel results", () => {
		const { ctx, sessionManager } = setup();
		editedBranch(sessionManager);
		const result = sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult")!;
		sessionManager.appendContextEdit(result.id, { content: "Oversized result ".repeat(1000) });
		sessionManager.appendMessage(user("Final turn"));
		sessionManager.appendMessage(assistant("Final answer"));

		const built = buildBtwMessages(ctx, MODEL, user("Side question"), 20);

		expect(built.branchWasTrimmed).toBe(true);
		expect(built.stubbed).toBe(false);
		expect(built.messages).toEqual([user("Final turn"), assistant("Final answer"), user("Side question")]);
	});

	it("budgets expanded projected content even when earlier usage reports a small request", () => {
		const { ctx, sessionManager } = setup();
		const edited = sessionManager.appendMessage(user("Small original"));
		const metered = assistant();
		metered.usage = { ...metered.usage, input: 10, output: 10, totalTokens: 20 };
		sessionManager.appendMessage(metered);
		sessionManager.appendContextEdit(edited, { content: "Expanded context ".repeat(1000) });
		sessionManager.appendMessage(user("Final turn"));

		const built = buildBtwMessages(ctx, MODEL, user("Side question"), 200);

		expect(built.branchWasTrimmed).toBe(true);
		expect(built.messages).toEqual([user("Final turn"), user("Side question")]);
	});

	it("stubs an oversized single turn without losing paired parallel tool calls", () => {
		const { ctx, sessionManager } = setup();
		editedBranch(sessionManager);
		const projected = buildBtwMessages(ctx, MODEL, user("Side question"), 200).messages.slice(0, -1);
		const singleTurn = SessionManager.inMemory();
		for (const message of projected) singleTurn.appendMessage(message);
		const oversizedResult = singleTurn
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult")!;
		singleTurn.appendContextEdit(oversizedResult.id, { content: "Oversized result ".repeat(1000) });
		const rawBefore = JSON.stringify(singleTurn.getBranch());

		const built = buildBtwMessages({ ...ctx, sessionManager: singleTurn }, MODEL, user("Side question"), 150);

		expect(built.stubbed).toBe(true);
		expect(
			built.messages.filter((message) => message.role === "toolResult").map((message) => message.toolCallId),
		).toEqual(["read-1", "read-2"]);
		expect(
			built.messages
				.filter((message) => message.role === "assistant")
				.flatMap((message) => message.content)
				.filter((part) => part.type === "toolCall")
				.map((part) => part.id),
		).toEqual(["read-1", "read-2"]);
		expect(JSON.stringify(built.messages)).not.toMatch(/toolsAdded|toolsRemoved|UNREDACTED_RESULT/);
		expect(JSON.stringify(singleTurn.getBranch())).toBe(rawBefore);
		expect(JSON.stringify(built.messages)).toContain("tool result elided");
	});

	it("uses public streaming with the given model and keeps declarations out of both overflow attempts", async () => {
		const { ctx, sessionManager, mockStreamSimple } = setup();
		const model = { ...MODEL, contextWindow: 27000 }; // full branch fits; the halved retry budget trims it
		editedBranch(sessionManager);
		mockStreamSimple.mockReturnValueOnce(
			stream({ ...assistant(), stopReason: "error", errorMessage: "prompt is too long" }),
		);
		const controller = new AbortController();

		const result = await executeBtw("Side question", ctx, model, controller);

		expect(result).toMatchObject({ kind: "success", answer: "Answer", trimmed: true });
		expect(mockStreamSimple).toHaveBeenCalledTimes(2);
		const [first, retry] = mockStreamSimple.mock.calls.map(([, request]) => JSON.stringify(request).length);
		expect(retry).toBeLessThan(first);
		for (const [sent, request, options] of mockStreamSimple.mock.calls) {
			expect(sent).toBe(model);
			expect(options).toEqual({ signal: controller.signal });
			expect(request.tools).toEqual([]);
			expect(JSON.stringify(request)).not.toMatch(
				/toolsAdded|toolsRemoved|UNEDITED_CONTENT|UNREDACTED_RESULT|REMOVED_CONTENT/,
			);
			expect(JSON.stringify(request)).toContain("Redacted result");
		}
	});
});

describe("terminal-only side-question UI", () => {
	it.each(["rpc", "json", "print"] as const)("rejects %s even when UI is reported available", async (mode) => {
		const { ctx, handler, mockStreamSimple } = setup();
		ctx.mode = mode;

		await handler("Side question", ctx);

		expect(ctx.ui.notify).toHaveBeenCalledWith("/btw requires interactive mode", "error");
		expect(showBtwOverlay).not.toHaveBeenCalled();
		expect(mockStreamSimple).not.toHaveBeenCalled();
	});

	it("opens the overlay and answers in terminal mode", async () => {
		const { ctx, handler } = setup();

		await handler("Side question", ctx);

		expect(showBtwOverlay).toHaveBeenCalledOnce();
		const overlay = await vi.mocked(showBtwOverlay).mock.results[0].value.controllerReady;
		expect(overlay.setAnswer).toHaveBeenCalledWith("Answer");
	});
});
