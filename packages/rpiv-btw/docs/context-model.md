# What `/btw` sends to the model

Exactly what every `/btw` call puts in front of your primary model, where each
piece comes from, and what is guaranteed never to leave the panel.

## The request

Each `/btw` call is a single non-streaming completion against `ctx.model` — the
same primary model driving your session. There is no model picker and no
lighter-weight side model.

| Part | Value |
| --- | --- |
| Model | `ctx.model`, read once when the command starts; credentials resolve inside `ctx.modelRegistry.streamSimple` |
| System prompt | the bundled `prompts/btw-system.txt`, unchanged |
| Messages | `[...main-agent context clone, ...this-session /btw turns, your question]` |
| Tools | `[]` — none, always |
| Abort signal | a fresh `AbortController` owned by `/btw`, never `ctx.signal` |

Request-time context hooks of other extensions (`context` events) are not applied
to `/btw`: it sends the session context as Pi stores it.

## The request budget

Before anything is sent, `/btw` estimates the complete request (system prompt,
system sections, branch, history, and question) against the captured model's
`contextWindow - maxTokens`. Prior `/btw` turns are dropped first; when the
request still does not fit, the panel shows `/btw request (~N tokens) is too large
for …; nothing was sent.` After a provider overflow, `/btw` retries once with a
halved branch budget, and only when that request is smaller than the first.

## The context clone

The first block of messages is a read-only clone of the main agent's current
context, so you do not have to re-explain what you have been working on. It is the
same context Pi sends the main model: after a compaction, the compaction summary
plus the kept and newer messages, not the full history the summary replaced. On
Pi 1.0 and later it also reflects context edits.

- Each request build reads the current branch with
  `ctx.sessionManager.getBranch()`, serializes it with Pi's `buildSessionContext`
  and `convertToLlm`, and removes the main agent's tool declarations. Pi's
  `buildContextEntries` gives the matching entries that budgeting measures.
- Context is not cached: every `/btw` call reads it fresh, so compaction, branch
  switches, and the newest answer are always included.
- The branch can end in a tool-call state when you ask while the main agent works;
  the system prompt tells the side call not to continue it, and the call has no tools.

## The `/btw` history

After a complete answer (`stopReason: "stop"`), the turn is appended to this
session's `/btw` history, and every later `/btw` call in the same session replays
that history between the branch clone and your new question. Follow-ups therefore
work: the side thread has its own memory. An answer cut off by the output limit
(`length`) is shown marked incomplete and not stored; a tool call (`toolUse`) is
rejected and not stored.

History keeps the newest turns within `BTW_HISTORY_TOKEN_BUDGET`, and the stored
assistant message holds its text blocks only (thinking is dropped). At most
`BTW_MAX_SESSION_HISTORIES` session histories stay in memory; the least recently
asked session is dropped first. Stored turns are stable objects, so the prompt
prefix stays byte-identical across calls and provider-side prompt caching keeps
hitting.

Press `x` in the overlay to clear this session's history. It is also dropped when
the Pi process exits.

## The system prompt

`prompts/btw-system.txt` tells the side call to:

- treat the primary conversation as background, not as work to continue — the
  side question is self-contained, and it must not pick up a tool call mid-flight;
- answer directly and concisely, in compact bullets or short paragraphs;
- cite files, functions, and line numbers when grounding a claim in the context;
- say so briefly when the context is insufficient, rather than guessing;
- use no tools and reply in plain text only, even if prior assistant turns in the
  context demonstrate tool use.

## What never happens

- **No transcript entry.** The answer is rendered through `ctx.ui.custom` as an
  overlay component. It is never emitted as an agent message.
- **No disk writes.** Usage is shown in the panel footer only. Only the side-question history lives in memory, on `globalThis[Symbol.for("rpiv-btw")]`.
  The package's only filesystem access is one read of its own bundled prompt file
  at module init.
- **No tool use.** The call runs with `tools: []`, and the main agent's tool
  declarations are removed from the cloned context, so a side question cannot edit
  a file or run a command even if it wanted to.
- **No effect on the main session.** `Esc` aborts the `/btw` controller only; the
  main agent's signal is never touched.
