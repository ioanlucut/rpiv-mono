/**
 * Context-budget engine for /btw: bounds how much prior side-question history
 * and cloned-primary-branch content ride into a fresh side call so the
 * assembled context stays within the model's window.
 *
 * Pure host-primitive consumers — no ExtensionContext/globalThis access. The
 * caller reads session state and passes plain data in; results are computed
 * value-for-value with reference-identical message elements on the fast path
 * (preserves byte-identical prompt prefix across /btw invocations → cache parity).
 */

import type { Api, Message, Model, UserMessage } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	estimateTokens,
	getLastAssistantUsage,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { BtwTurn } from "./btw.ts";

// ---------------------------------------------------------------------------
// Budget constants — the engine's tuning surface. Defined in this leaf module so
// the btw.ts ↔ btw-budget.ts dependency is type-only at runtime (btw.ts re-exports
// them for the package's public surface).
// ---------------------------------------------------------------------------
export const BTW_HISTORY_TOKEN_BUDGET = 8192; // cap /btw history (newest-suffix of BtwTurn[])
export const BTW_CONTEXT_RESERVE = 16384; // matches host DEFAULT_COMPACTION_SETTINGS.reserveTokens
export const BTW_NO_ANCHOR_SAFETY_FACTOR = 1.2; // no-anchor fallback overcount, applied HERE (host does not)

/**
 * Result of {@link capHistory}: the newest suffix of `/btw` turns admitted into
 * a fresh side-call context, plus accounting surfaced to the trim-notice overlay.
 */
export interface CappedHistory {
	/** Newest-suffix turns, reference-identical to the input `history` elements. */
	admitted: BtwTurn[];
	/** Sum of `estimateTokens` over BOTH messages of every admitted turn (chars/4 each). */
	estimate: number;
	/** Older turns dropped to stay within `budget` (=== `history.length - admitted.length`). */
	droppedTurns: number;
}

/**
 * Pure maximal-suffix walk over `/btw` history.
 *
 * Admits the MAXIMAL newest suffix of whole turns (user+assistant, atomic) whose
 * summed `estimateTokens` cost is `≤ budget`. Newer turns are never sacrificed
 * to admit older ones: the walk extends greedily from the newest backward, and
 * the first older turn that would overflow breaks it.
 *
 * Floor guarantee: `history.length >= 1` ⇒ `admitted.length >= 1`. If the newest
 * turn ALONE exceeds `budget`, it is still admitted (a side call carries no
 * history otherwise) and `estimate` carries its over-budget actual cost — never
 * clamped to the budget.
 *
 * `admitted` is `history.slice(k)`: reference-identical elements, no copy/mutate.
 * The caller (the build step) owns reading the session history; this function
 * touches no `ExtensionContext`/`globalThis`/`getSessionHistory`.
 */
export function capHistory(history: BtwTurn[], budget = BTW_HISTORY_TOKEN_BUDGET): CappedHistory {
	if (history.length === 0) return { admitted: [], estimate: 0, droppedTurns: 0 };

	// Seed with the newest turn — this IS the floor guarantee: even an over-budget
	// newest turn is admitted (estimate unclamped) so the side call always carries it.
	let estimate =
		estimateTokens(history[history.length - 1].userMessage) +
		estimateTokens(history[history.length - 1].assistantMessage);
	let k = history.length - 1;

	// Greedily extend backward over older turns while the running sum stays within budget.
	// All turns have positive cost, so the first overflow breaks the maximal suffix.
	for (let i = history.length - 2; i >= 0; i--) {
		const cost = estimateTokens(history[i].userMessage) + estimateTokens(history[i].assistantMessage);
		if (estimate + cost > budget) break;
		estimate += cost;
		k = i;
	}

	return {
		admitted: history.slice(k),
		estimate,
		droppedTurns: k,
	};
}

// ---------------------------------------------------------------------------
// Branch-fit engine — pure; no ctx/globalThis access.
// ---------------------------------------------------------------------------

export interface FitBranchInput {
	/** Compaction-aware entries used only to locate the usage anchor. */
	entries: SessionEntry[];
	/** Final projected messages, returned by reference on the fast path. */
	messages: Message[];
	model: Model<Api>;
	systemPrompt: string;
	question: UserMessage;
	/** capHistory estimate over admitted /btw turns (subtracted from the window). */
	admittedEstimate: number;
	/** Retry override: when set, skip the window formula and trim/stub to this
	 *  many branch tokens directly. */
	keepBudget?: number;
}

export interface FitBranchResult {
	messages: Message[];
	branchWasTrimmed: boolean;
	stubbed: boolean;
	/** Budget fitBranch applied: window-computed on the default path, the passed-in
	 *  override on the retry path. Populated on BOTH paths so buildBtwMessages surfaces
	 *  it for the overflow-retry caller's Math.floor(built.keepBudget / 2). */
	keepBudget: number;
	/** Measured size of the returned `messages`: usage-anchored when they are the
	 *  untouched input, chars/4 when trimmed or stubbed (the anchor no longer describes them). */
	branchTokens: number;
}

// Stub/truncation literals (research-grounded). BTW_STUB_TEXT is exported for the
// stub-content test assertion; BTW_TRUNCATE_MARKER_FMT stays private (test asserts the marker substring).
export const BTW_STUB_TEXT = "[tool result elided by /btw to fit the context window]";
const BTW_TRUNCATE_MARKER_FMT = (truncatedChars: number): string => `[... ${truncatedChars} characters truncated]`;

/** chars/4 heuristic mirror of estimateTokens for the system-prompt STRING (estimateTokens
 *  takes a message, not a raw string). Math.ceil matches the host's conservative direction. */
function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** Estimated tokens of the complete request: system prompt plus every message, system sections included. */
export function estimateRequestTokens(systemPrompt: string, messages: Message[]): number {
	return estimateTextTokens(systemPrompt) + estimateMessagesTokens(messages);
}

/** Largest request the model accepts while leaving room for its output; `undefined` when the window is unknown. */
export function requestTokenLimit(model: Model<Api>): number | undefined {
	return model.contextWindow > 0 ? model.contextWindow - model.maxTokens : undefined;
}

/** Skip guard: the window is usable only when the reserve fits. */
function isBudgetable(model: Model<Api>): boolean {
	return model.contextWindow > 0 && model.contextWindow > model.maxTokens + BTW_CONTEXT_RESERVE;
}

/** Sum estimateTokens over an LLM message array (real host primitive, chars/4 per message). */
function estimateMessagesTokens(messages: Message[]): number {
	let sum = 0;
	for (const m of messages) sum += estimateTokens(m);
	return sum;
}

/** max(chars/4, usage anchor + tail); `undefined` when the branch has no usage anchor. */
function anchoredBranchTokens(entries: SessionEntry[], messages: Message[]): number | undefined {
	const usage = getLastAssistantUsage(entries);
	if (!usage) return undefined;
	let tail = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant" && message.usage === usage) {
			return Math.max(estimateMessagesTokens(messages), calculateContextTokens(usage) + tail);
		}
		tail += estimateTokens(message);
	}
	return undefined;
}

function estimateBranchTokens(entries: SessionEntry[], messages: Message[]): number {
	return (
		anchoredBranchTokens(entries, messages) ??
		Math.ceil(estimateMessagesTokens(messages) * BTW_NO_ANCHOR_SAFETY_FACTOR)
	);
}

/** Measured branch size for the final request gate: anchored, else chars/4 (no safety factor). */
function measuredBranchTokens(entries: SessionEntry[], messages: Message[]): number {
	return anchoredBranchTokens(entries, messages) ?? estimateMessagesTokens(messages);
}

function trimBranch(messages: Message[], keepRecentTokens: number): Message[] | null {
	let tokens = 0;
	let cutIndex = messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		tokens += estimateTokens(messages[i]);
		if (tokens > keepRecentTokens) break;
		cutIndex = i;
	}
	if (cutIndex <= 0) return null;
	const startIndex = messages.findIndex((m, i) => i >= cutIndex && m.role === "user");
	return startIndex < 0 ? null : messages.slice(startIndex);
}

/** Phase 1 of {@link stubToFit}: oldest-first toolResult stubbing. Operates in-place
 *  on `result` (does NOT copy) — re-estimates before each slot via the termination guard
 *  and replaces over-budget `msg.role === "toolResult"` slots with the placeholder,
 *  preserving toolCallId/toolName/isError via spread (the paired ToolCall in the prior
 *  assistant stays). Returns `true` iff at least one slot was stubbed. */
function stubToolResultsToFit(result: Message[], budget: number): boolean {
	let stubbed = false;
	// Stub toolResult content oldest-first with the placeholder (preserves
	// toolCallId/toolName/isError via spread; the paired ToolCall in the prior assistant stays).
	for (let i = 0; i < result.length; i++) {
		if (estimateMessagesTokens(result) <= budget) break;
		const msg = result[i];
		if (msg.role === "toolResult") {
			result[i] = { ...msg, content: [{ type: "text", text: BTW_STUB_TEXT }] };
			stubbed = true;
		}
	}
	return stubbed;
}

/** Phase 2 of {@link stubToFit}: terminal truncation toward the token gap. Operates in-place
 *  on `result` (does NOT copy). One block per iteration, re-estimated each pass; a pass that
 *  fails to shrink the estimate breaks the loop — the truncation marker keeps every rewritten
 *  block at a floor length, so a budget below that floor (e.g. negative) would otherwise
 *  rewrite the same block forever; `priorEstimate` is seeded at +∞ so the first pass always
 *  proceeds. Returns `true` iff at least one block was truncated. */
function truncateToFit(result: Message[], budget: number): boolean {
	let stubbed = false;
	// Terminal fallback: truncate the largest text block toward the token gap
	// (chars ≈ tokens×4, the inverse of estimateTokens' chars/4) with a marker. One block per
	// iteration; re-estimate each pass. A pass that fails to shrink the estimate breaks the
	// loop: the truncation marker keeps every rewritten block at a floor length, so a budget
	// below that floor (e.g. negative) would otherwise rewrite the same block forever.
	let priorEstimate = Number.POSITIVE_INFINITY;
	while (estimateMessagesTokens(result) > budget) {
		const estimate = estimateMessagesTokens(result);
		if (estimate >= priorEstimate) break; // no progress — budget below the marker floor
		priorEstimate = estimate;
		const overTokens = estimate - budget;
		const removeChars = Math.max(1, Math.ceil(overTokens * 4));

		// Locate the largest text content block (string content OR a {type:"text"} part).
		let target = { mi: -1, ci: -1, len: 0, isString: false };
		for (let i = 0; i < result.length; i++) {
			const content = result[i].content;
			if (typeof content === "string") {
				if (content.length > target.len) target = { mi: i, ci: -1, len: content.length, isString: true };
				continue;
			}
			if (Array.isArray(content)) {
				for (let j = 0; j < content.length; j++) {
					const part = content[j];
					if (part && part.type === "text" && part.text.length > target.len) {
						target = { mi: i, ci: j, len: part.text.length, isString: false };
					}
				}
			}
		}
		if (target.mi < 0 || target.len === 0) break; // nothing left to truncate — minimal result

		// Reserve room for the marker itself so the rewritten block lands at ~(len - removeChars)
		// chars total; without this the marker's own length leaks back into the estimate.
		const markerReserve = BTW_TRUNCATE_MARKER_FMT(removeChars).length;
		const keepChars = Math.max(0, target.len - removeChars - markerReserve);
		const truncatedChars = target.len - keepChars;
		const marker = BTW_TRUNCATE_MARKER_FMT(truncatedChars);
		const msg = result[target.mi];
		// Rebuild with role narrowing so each spread yields a valid Message variant
		// (Message is a discriminated union — spreading the union and overriding `content`
		// directly does not typecheck). Top-level branches are pure msg.role checks so
		// narrowing flows into each arm; the user arm narrows string-vs-array content.
		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				result[target.mi] = { ...msg, content: `${msg.content.slice(0, keepChars)}${marker}` };
			} else {
				const content = [...msg.content];
				const part = content[target.ci];
				if (part.type === "text") {
					content[target.ci] = { ...part, text: `${part.text.slice(0, keepChars)}${marker}` };
					result[target.mi] = { ...msg, content };
				}
			}
		} else if (msg.role === "system") {
			// Pi ≥ 1.1 passes system messages through convertToLlm; content is a string or text parts.
			if (typeof msg.content === "string") {
				result[target.mi] = { ...msg, content: `${msg.content.slice(0, keepChars)}${marker}` };
			} else {
				const content = [...msg.content];
				const part = content[target.ci];
				content[target.ci] = { ...part, text: `${part.text.slice(0, keepChars)}${marker}` };
				result[target.mi] = { ...msg, content };
			}
		} else if (msg.role === "assistant") {
			const content = [...msg.content];
			const part = content[target.ci];
			if (part.type === "text") {
				content[target.ci] = { ...part, text: `${part.text.slice(0, keepChars)}${marker}` };
				result[target.mi] = { ...msg, content };
			}
		} else {
			// toolResult (msg narrowed to ToolResultMessage)
			const content = [...msg.content];
			const part = content[target.ci];
			if (part.type === "text") {
				content[target.ci] = { ...part, text: `${part.text.slice(0, keepChars)}${marker}` };
				result[target.mi] = { ...msg, content };
			}
		}
		stubbed = true;
	}
	return stubbed;
}

/** Oversized-turn stubbing + terminal truncation. Operates on a SHALLOW copy
 *  (`messages.slice()`) — the copy lives HERE, in one place, and guards both phases —
 *  and replaces slots via object spread so the input array AND its message
 *  objects are never mutated. Phase 1 ({@link stubToolResultsToFit}) stubs toolResults
 *  oldest-first; phase 2 ({@link truncateToFit}) truncates the largest text block toward
 *  the token gap. Signature and return shape are unchanged. */
function stubToFit(messages: Message[], budget: number): { messages: Message[]; stubbed: boolean } {
	const result = messages.slice(); // shallow: new array, shared message objects — one place, guards both phases
	const stubbedTool = stubToolResultsToFit(result, budget);
	const stubbedTruncated = truncateToFit(result, budget);
	return { messages: result, stubbed: stubbedTool || stubbedTruncated };
}

/** Orchestrating pure branch-fit. Fast path returns the projected `messages` by reference
 *  (byte-identical prefix). Otherwise forward-scan trim, then stub/truncate. `keepBudget`
 *  is populated on every path. */
export function fitBranch(input: FitBranchInput): FitBranchResult {
	const { entries, messages, model, systemPrompt, question, admittedEstimate } = input;

	// --- Budget resolution ---
	let branchKeepBudget: number;
	if (input.keepBudget !== undefined) {
		// Retry path: skip the window formula AND the skip guard; trim/stub
		// directly to this many branch tokens.
		branchKeepBudget = input.keepBudget;
	} else {
		const available = model.contextWindow - model.maxTokens - BTW_CONTEXT_RESERVE;
		const windowBudget = available - estimateTextTokens(systemPrompt) - estimateTokens(question) - admittedEstimate;
		if (!isBudgetable(model)) {
			// Skip guard: window unusable → fast-path the projected messages, no trim.
			// keepBudget is still populated (the window-derived value, possibly negative on an
			// unusable window) so the caller's read never sees undefined — see Notes / Deferred.
			return {
				messages,
				branchWasTrimmed: false,
				stubbed: false,
				keepBudget: windowBudget,
				branchTokens: measuredBranchTokens(entries, messages),
			};
		}
		branchKeepBudget = windowBudget;
	}

	// --- Fast path: branch fits → return projected messages by reference (byte-identical prefix) ---
	const branchUsage = estimateBranchTokens(entries, messages);
	if (branchUsage <= branchKeepBudget) {
		return {
			messages,
			branchWasTrimmed: false,
			stubbed: false,
			keepBudget: branchKeepBudget,
			branchTokens: measuredBranchTokens(entries, messages),
		};
	}

	// --- Forward-scan trim ---
	const trimmed = trimBranch(messages, branchKeepBudget);
	if (trimmed) {
		return {
			messages: trimmed,
			branchWasTrimmed: true,
			stubbed: false,
			keepBudget: branchKeepBudget,
			branchTokens: estimateMessagesTokens(trimmed),
		};
	}

	// --- No-cut-possible fallback: no valid cut or no turn-start → stub the full
	//     projected messages (branchWasTrimmed FALSE — no whole turn fits).
	//     When stubbing changed nothing (anchor-metered usage over budget but the projected
	//     estimates already fit), return the ORIGINAL input array — best effort, and
	//     the reference-parity guarantee holds. ---
	const stubbed = stubToFit(messages, branchKeepBudget);
	return {
		messages: stubbed.stubbed ? stubbed.messages : messages,
		branchWasTrimmed: false,
		stubbed: stubbed.stubbed,
		keepBudget: branchKeepBudget,
		branchTokens: stubbed.stubbed
			? estimateMessagesTokens(stubbed.messages)
			: measuredBranchTokens(entries, messages),
	};
}
