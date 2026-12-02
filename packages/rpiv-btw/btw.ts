/**
 * @juicesharp/rpiv-btw — /btw side-question slash command.
 *
 * Asks the same primary model a one-off side question using the cloned primary
 * conversation as context. Answer is rendered ephemerally in a bottom-slot
 * overlay (never enters main agent's messages). History persists per-session-file
 * via globalThis-keyed storage; process-scoped only (no disk persistence).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type Api,
	type AssistantMessage,
	isContextOverflow,
	type Message,
	type Model,
	type RetryPolicy,
	retryAssistantCall,
	type StopReason,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	buildContextEntries,
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	BTW_HISTORY_TOKEN_BUDGET,
	type CappedHistory,
	capHistory,
	estimateRequestTokens,
	type FitBranchResult,
	fitBranch,
	requestTokenLimit,
} from "./btw-budget.ts";
import { assistantMessageText, type BtwTurn, type BtwUsage, userMessageText } from "./btw-messages.ts";
import { showBtwOverlay } from "./btw-ui.ts";

// ---------------------------------------------------------------------------
// Constants — flat named consts, grouped by concern (advisor pattern, b9428e9)
// ---------------------------------------------------------------------------

// Identity
export const BTW_COMMAND_NAME = "btw";

// Storage — globalThis-keyed survives module re-import on /new, /fork, /resume.
// Lost on Pi process exit (intentional — no disk persistence).
export const BTW_STATE_KEY = Symbol.for("rpiv-btw");

// Retention: how many session histories stay in process memory (least recently asked dropped first)
export const BTW_MAX_SESSION_HISTORIES = 16;

// Messages (static)
const MSG_REQUIRES_INTERACTIVE = "/btw requires interactive mode";
const MSG_USAGE = "Usage: /btw <question>";
const MSG_NO_MODEL = "/btw requires an active model";

// Errors (static)
const ERR_EMPTY_RESPONSE = "/btw returned no text content.";
const ERR_TOOL_USE = "/btw model tried to call a tool; side questions have no tools. Ask again.";

// Errors (parameterized)
const errCallFailed = (label: string, err: string | undefined) =>
	`/btw call to ${label} failed: ${err ?? "unknown error"}`;
const errTooLarge = (label: string, tokens: number, limit: number) =>
	`/btw request (~${tokens} tokens) is too large for ${label} (${limit} tokens); nothing was sent. Compact the conversation or switch to a larger-context model.`;
const errUnexpectedStop = (reason: StopReason) => `/btw call ended with unexpected stop reason "${reason}".`;
const errCallThrew = (msg: string) => `/btw call threw: ${msg}`;
const errOverflow = (label: string) =>
	`/btw request overflowed the context window of ${label} even after trimming. Compact the conversation or switch to a larger-context model.`;

// Budget (context-budgeting) constants — defined in btw-budget.ts (the leaf budget
// module; keeps the module cycle type-only at runtime), re-exported here so the
// package surface is unchanged.
export { BTW_CONTEXT_RESERVE, BTW_HISTORY_TOKEN_BUDGET, BTW_NO_ANCHOR_SAFETY_FACTOR } from "./btw-budget.ts";
// BtwTurn + the message-text extractors live in the cycle-break leaf
// (packages/rpiv-btw/btw-messages.ts); re-exported here so the package surface is
// unchanged (packages/rpiv-btw/btw.test.ts / btw-ui.test.ts / btw-budget.test.ts still
// import them from "./btw.ts"). Import-then-re-export (not `export … from`) because
// btw.ts consumes assistantMessageText, BtwTurn, and BtwUsage internally.
export { assistantMessageText, type BtwTurn, type BtwUsage, userMessageText };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BtwState {
	histories: Map<string, BtwTurn[]>;
}

/**
 * Serialize a branch into the main agent's model context — the single branch→LLM
 * conversion seam. The branch is the one session view every supported Pi exposes
 * to extensions (`getBranch()`; the read-only session manager gained context
 * methods only in later releases), so /btw reads it and serializes it with Pi's
 * own exported `buildSessionContext`: after a compaction that is the compaction
 * summary plus the kept and newer messages, and on Pi >= 1.0 context edits are
 * applied — exactly the context the main model receives and the usage anchor
 * meters. Filtering the branch's raw messages instead re-sent every summarized
 * message (#274).
 *
 * The main agent's callable tool declarations are dropped: Pi >= 1.0 records the
 * tool loadout as `toolsAdded`/`toolsRemoved` on transcript `system` messages,
 * and providers resolve the request's tools from them, so `tools: []` alone
 * would leave /btw able to stop on `toolUse` with no answer (#295). The prompt
 * text stays.
 */
export function branchToContextMessages(branch: SessionEntry[]): Message[] {
	return stripToolDeclarations(convertToLlm(buildSessionContext(branch).messages));
}

function stripToolDeclarations(messages: Message[]): Message[] {
	if (!messages.some((m) => m.role === "system" && (m.toolsAdded || m.toolsRemoved))) return messages;
	return messages.map((m) => {
		if (m.role !== "system" || (!m.toolsAdded && !m.toolsRemoved)) return m;
		const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = m;
		return rest;
	});
}

/** The /btw snapshot: the main agent's context messages, plus its context entries
 *  (compaction summary + kept + newer, via Pi's `buildContextEntries`) for the
 *  usage anchor. */
export function readContextSnapshot(sessionManager: ExtensionContext["sessionManager"]): {
	messages: Message[];
	entries: SessionEntry[];
} {
	const branch = sessionManager.getBranch() as SessionEntry[];
	return { messages: branchToContextMessages(branch), entries: buildContextEntries(branch) };
}

// ---------------------------------------------------------------------------
// System prompt — loaded once at module init from prompts/btw-system.txt
// ---------------------------------------------------------------------------

export const BTW_SYSTEM_PROMPT = readFileSync(
	fileURLToPath(new URL("./prompts/btw-system.txt", import.meta.url)),
	"utf-8",
).trimEnd();

// ---------------------------------------------------------------------------
// Storage — globalThis-keyed, survives module re-import on /new, /fork, /resume.
// Standard Node.js `globalThis + Symbol.for()` idiom for cross-import-graph
// singleton state (used by OpenTelemetry, etc.); lost on process exit.
// ---------------------------------------------------------------------------

function getState(): BtwState {
	const g = globalThis as unknown as { [k: symbol]: BtwState | undefined };
	let state = g[BTW_STATE_KEY];
	if (!state) {
		state = {
			histories: new Map(),
		};
		g[BTW_STATE_KEY] = state;
	}
	return state;
}

function getSessionFile(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionFile() ?? `memory:${ctx.sessionManager.getSessionId()}`;
}

function getSessionHistory(ctx: ExtensionContext): BtwTurn[] {
	return getState().histories.get(getSessionFile(ctx)) ?? [];
}

// Stores only the answer text (no thinking), keeps the history-budget suffix, and
// re-inserts the session as newest so the oldest session history is evicted first.
function pushSessionTurn(ctx: ExtensionContext, turn: BtwTurn): void {
	const key = getSessionFile(ctx);
	const { histories } = getState();
	const assistantMessage = {
		...turn.assistantMessage,
		content: turn.assistantMessage.content.filter((c) => c.type === "text"),
	};
	const capped = capHistory([...(histories.get(key) ?? []), { ...turn, assistantMessage }]);
	// capHistory always admits the newest turn; one that alone exceeds the budget is not kept.
	const turns = capped.estimate > BTW_HISTORY_TOKEN_BUDGET ? [] : capped.admitted;
	histories.delete(key);
	histories.set(key, turns);
	for (const oldest of histories.keys()) {
		if (histories.size <= BTW_MAX_SESSION_HISTORIES) break;
		histories.delete(oldest);
	}
}

export function clearSessionHistory(ctx: ExtensionContext): void {
	getState().histories.delete(getSessionFile(ctx));
}

// ---------------------------------------------------------------------------
// Executor — budget check, message threading, streamSimple, every StopReason handled
// Modeled after rpiv-advisor/advisor.ts:225-336
// ---------------------------------------------------------------------------

export type BtwExecResult =
	| {
			kind: "success";
			answer: string;
			userMessage: UserMessage;
			assistantMessage: AssistantMessage;
			stopReason: "stop" | "length"; // "length" = incomplete answer, never stored
			trimmed?: boolean;
			usage: BtwUsage;
	  }
	| { kind: "error"; error: string; stopReason?: StopReason; usage?: BtwUsage }
	| { kind: "aborted"; stopReason: StopReason };

const ABORTED: BtwExecResult = { kind: "aborted", stopReason: "aborted" };

export interface BtwBuiltContext {
	messages: Message[];
	systemPrompt: string;
	droppedTurns: number;
	branchWasTrimmed: boolean;
	stubbed: boolean;
	keepBudget: number; // halved by the overflow-retry caller to tighten the branch budget
	estimate: number; // tokens of the complete request (system prompt, sections, branch, history, question)
}

export function buildBtwMessages(
	ctx: ExtensionContext,
	model: Model<Api>,
	userMessage: UserMessage,
	keepBudget?: number,
): BtwBuiltContext {
	const history = getSessionHistory(ctx);
	const snapshot = readContextSnapshot(ctx.sessionManager);
	const built = assembleRequest(model, snapshot, history, userMessage, keepBudget);
	const limit = requestTokenLimit(model);
	if (history.length === 0 || limit === undefined || built.estimate <= limit) return built;
	// Prior /btw turns are optional: drop them rather than send a request that cannot fit.
	return { ...assembleRequest(model, snapshot, [], userMessage, keepBudget), droppedTurns: history.length };
}

function assembleRequest(
	model: Model<Api>,
	{ messages, entries }: { messages: Message[]; entries: SessionEntry[] },
	history: BtwTurn[],
	userMessage: UserMessage,
	keepBudget: number | undefined,
): BtwBuiltContext {
	const systemPrompt = BTW_SYSTEM_PROMPT;
	const fitInput = { entries, messages, model, systemPrompt, question: userMessage };

	let capped: CappedHistory;
	let fit: FitBranchResult;
	if (keepBudget === undefined) {
		// Fast-path parity: attempt the FULL history first (an Infinity budget admits
		// every turn) — when the whole request fits the window, the build is
		// byte-identical to the pre-budgeting assembly and the history cap never engages.
		capped = capHistory(history, Number.POSITIVE_INFINITY);
		fit = fitBranch({ ...fitInput, admittedEstimate: capped.estimate });
		if (fit.branchWasTrimmed || fit.stubbed) {
			// Over budget with full history → apply the history cap BEFORE branch
			// trimming, then re-fit the branch against the freed window. When the cap
			// drops nothing the inputs are identical — keep the first fit.
			const recapped = capHistory(history);
			if (recapped.droppedTurns > 0) {
				capped = recapped;
				fit = fitBranch({ ...fitInput, admittedEstimate: recapped.estimate });
			}
		}
	} else {
		// Overflow retry: the sent request has already proven too large — take the
		// capped history and trim/stub the branch straight to the halved budget.
		capped = capHistory(history);
		fit = fitBranch({ ...fitInput, admittedEstimate: capped.estimate, keepBudget });
	}
	const assembled: Message[] = [
		...fit.messages,
		...capped.admitted.flatMap((t) => [t.userMessage, t.assistantMessage]),
		userMessage,
	];
	const requestMessages = stripToolDeclarations(assembled);
	return {
		messages: requestMessages,
		systemPrompt,
		droppedTurns: capped.droppedTurns,
		branchWasTrimmed: fit.branchWasTrimmed,
		stubbed: fit.stubbed,
		keepBudget: fit.keepBudget,
		// The branch counts at its measured (usage-anchored) size; the rest at chars/4.
		estimate: fit.branchTokens + estimateRequestTokens(systemPrompt, requestMessages.slice(fit.messages.length)),
	};
}

export async function executeBtw(
	question: string,
	ctx: ExtensionContext,
	model: Model<Api>,
	controller: AbortController,
	retry?: RetryPolicy, // transient provider errors only; the main agent's `retry` settings
): Promise<BtwExecResult> {
	if (controller.signal.aborted) return ABORTED;
	const modelLabel = `${model.provider}:${model.id}`;
	const limit = requestTokenLimit(model);
	const usage: BtwUsage = { tokens: 0, cost: 0 };
	// Settles the call on Escape/shutdown even when provider auth or the stream ignores the signal.
	const aborted = new Promise<undefined>((resolve) =>
		controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
	);

	try {
		const userMessage: UserMessage = {
			role: "user",
			content: [{ type: "text", text: question }],
			timestamp: Date.now(),
		};
		let built = buildBtwMessages(ctx, model, userMessage);
		if (limit !== undefined && built.estimate > limit) {
			return { kind: "error", error: errTooLarge(modelLabel, built.estimate, limit) };
		}

		// Auth resolves inside streamSimple, so a missing credential arrives as stopReason "error".
		const callModel = async (built: BtwBuiltContext): Promise<AssistantMessage | undefined> => {
			const attempt = async () => {
				const response = await ctx.modelRegistry
					.streamSimple(
						model,
						{ systemPrompt: built.systemPrompt, messages: built.messages, tools: [] },
						{ signal: controller.signal },
					)
					.result();
				usage.tokens += response.usage.totalTokens;
				usage.cost += response.usage.cost.total;
				return response;
			};
			const response = await Promise.race([retryAssistantCall(attempt, retry, controller.signal), aborted]);
			return !response || controller.signal.aborted ? undefined : response;
		};
		let response = await callModel(built);
		if (!response) return ABORTED;
		// Overflow gate — at most one retry, with a halved branch budget, and only when
		// the rebuilt request is smaller: the same oversized request is never sent twice.
		if (isContextOverflow(response, model.contextWindow)) {
			const retry = buildBtwMessages(ctx, model, userMessage, Math.floor(built.keepBudget / 2));
			if (retry.estimate < built.estimate) {
				built = retry;
				response = await callModel(built);
				if (!response) return ABORTED;
			}
		}

		const stopReason = response.stopReason;
		switch (stopReason) {
			case "stop":
			case "length":
				// A silent overflow that the one retry did not fix is not an answer.
				if (isContextOverflow(response, model.contextWindow)) {
					return { kind: "error", error: errOverflow(modelLabel), stopReason, usage };
				}
				break;
			case "aborted":
				// The user cancel returns earlier (callModel); here the provider aborted on its own.
				return controller.signal.aborted
					? ABORTED
					: { kind: "error", error: errUnexpectedStop(stopReason), stopReason, usage };
			case "toolUse":
				return { kind: "error", error: ERR_TOOL_USE, stopReason, usage };
			case "error":
				return { kind: "error", error: errCallFailed(modelLabel, response.errorMessage), stopReason, usage };
			case "pending":
			case "deferred":
				return { kind: "error", error: errUnexpectedStop(stopReason), stopReason, usage };
			default: {
				const unhandled: never = stopReason;
				return { kind: "error", error: errUnexpectedStop(unhandled), usage };
			}
		}

		const answerText = assistantMessageText(response).trim();
		if (!answerText) {
			return { kind: "error", error: ERR_EMPTY_RESPONSE, stopReason, usage };
		}

		return {
			kind: "success",
			answer: answerText,
			userMessage,
			assistantMessage: response,
			stopReason,
			trimmed: built.droppedTurns > 0 || built.branchWasTrimmed || built.stubbed,
			usage,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (controller.signal.aborted) return ABORTED;
		return { kind: "error", error: errCallThrew(message), usage };
	}
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

export function registerBtwCommand(pi: ExtensionAPI): void {
	const activeCalls = new Set<AbortController>();
	pi.on("session_shutdown", () => {
		for (const controller of activeCalls) controller.abort();
		activeCalls.clear();
	});
	pi.registerCommand(BTW_COMMAND_NAME, {
		description: "Ask a side question without polluting the main conversation",
		handler: (args: string, ctx: ExtensionCommandContext) =>
			handleBtwCommand(args, ctx, activeCalls, SettingsManager.inMemory(pi.getSettings()).getRetrySettings()),
	});
}

async function handleBtwCommand(
	args: string,
	ctx: ExtensionCommandContext,
	activeCalls: Set<AbortController>,
	retry: RetryPolicy,
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(MSG_REQUIRES_INTERACTIVE, "error");
		return;
	}
	const question = args.trim();
	if (!question) {
		ctx.ui.notify(MSG_USAGE, "warning");
		return;
	}
	const model = ctx.model;
	if (!model) {
		ctx.ui.notify(MSG_NO_MODEL, "error");
		return;
	}

	const controller = new AbortController();
	activeCalls.add(controller);
	try {
		const historySnapshot = [...getSessionHistory(ctx)];
		const { overlayPromise, controllerReady } = showBtwOverlay({
			ctx,
			question,
			history: historySnapshot,
			controller,
			onClearHistory: () => clearSessionHistory(ctx),
		});

		const overlayCtl = await controllerReady;
		if (controller.signal.aborted) return;
		const result = await executeBtw(question, ctx, model, controller, retry);
		if (controller.signal.aborted) return;

		switch (result.kind) {
			case "success": {
				overlayCtl.setAnswer(result.answer);
				overlayCtl.setUsage(result.usage);
				if (result.trimmed) overlayCtl.setTrimmed();
				if (result.stopReason === "length") {
					overlayCtl.setIncomplete();
					break;
				}
				pushSessionTurn(ctx, {
					userMessage: result.userMessage,
					assistantMessage: result.assistantMessage,
				});
				break;
			}
			case "aborted": {
				controller.abort();
				break;
			}
			case "error": {
				overlayCtl.setError(result.error);
				if (result.usage) overlayCtl.setUsage(result.usage);
				break;
			}
		}

		await overlayPromise;
	} finally {
		controller.abort();
		activeCalls.delete(controller);
	}
}
