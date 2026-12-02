# rpiv-btw

[![npm version](https://img.shields.io/npm/v/@juicesharp/rpiv-btw.svg)](https://www.npmjs.com/package/@juicesharp/rpiv-btw)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

<div align="center">
  <a href="https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-btw">
    <img src="https://raw.githubusercontent.com/juicesharp/rpiv-mono/main/packages/rpiv-btw/docs/cover.png" alt="rpiv-btw cover art: a Pi transcript with a /btw side question answered below it, labelled ephemeral and never written" width="50%">
  </a>
</div>

Ask a side question without polluting the main conversation. `rpiv-btw` adds
`/btw <question>` to [Pi Agent](https://github.com/badlogic/pi-mono) — your same
primary model answers in a panel at the bottom of the terminal, using a read-only
clone of the current conversation as context. The answer never enters the
transcript and never touches disk.

## About this fork

This is [`ioanlucut/rpiv-mono`](https://github.com/ioanlucut/rpiv-mono), a fork of
[`juicesharp/rpiv-mono`](https://github.com/juicesharp/rpiv-mono). It changes
`rpiv-btw` only: retry of transient provider errors, request budgets, usage display,
caller cancellation, and terminal-control stripping. It drops the cross-session
question history. Load it from a local clone:

```json
{ "packages": ["/path/to/rpiv-mono/packages/rpiv-btw"] }
```

## Install (upstream)

```sh
pi install npm:@juicesharp/rpiv-btw
```

Restart your Pi session.

## Quick start

Type `/btw` followed by your question:

```
/btw why did we switch from sockets to SSE last week?
```

A panel opens at the bottom of the terminal with your question on a banner, a `…`
while the model works, and the answer when it arrives. Prior `/btw` questions from
this session are listed under the banner, so follow-ups have context.

`/btw` uses whatever model is already driving your session — there is nothing to
pick, but Pi needs an active model with working credentials (`/login`).

![The /btw panel at the bottom of a Pi Agent terminal, showing the echoed question, a multi-paragraph answer, and the key-hint footer](https://raw.githubusercontent.com/juicesharp/rpiv-mono/main/packages/rpiv-btw/docs/overlay.jpg)

| Key | Action |
| --- | --- |
| `↑` / `↓` | Scroll toward older / newer content whenever it overflows — the hint appears once the answer arrives |
| `x` | Clear this session's `/btw` history — hint shown only when you have prior entries |
| `Esc` | Dismiss the panel, cancelling the call if it is still running |

## What you get

- **Nothing leaks into the main chat** — the answer is drawn in an overlay, never
  emitted as an agent message, never written to the transcript, never written to disk.
- **The side question already knows your work** — it is handed a read-only clone
  of the main agent's current context, so you do not re-explain context.
- **Follow-ups have their own thread** — recent `/btw` turns of this session (within
  a token budget, answer text only) are replayed into the next one, so the side
  conversation remembers itself. Other sessions never see them.
- **Usage in the footer** — tokens and cost of the side call (retry included) show
  in the panel footer; they are not added to the session totals or written anywhere.
- **`Esc` cancels only the side question** — cancelling it never interrupts what
  the main session is doing.
- **Survives `/new`, `/fork`, `/resume`, `/reload`** — history is held in the
  running Pi process and clears when Pi exits.
- **Correct after compaction** — the clone is the compacted context the main
  agent sees, not the full history, and it is rebuilt whenever the conversation is
  compacted or re-branched, so a later `/btw` never answers off a stale view.
- **No tools, plain text** — a side question cannot edit a file or run a command.

## Reference

- [Context model](docs/context-model.md): what each local `/btw` call sends to the
  model: the fresh context read, history threading, the request budget, and the
  no-pollution guarantees.
- [Architecture](docs/architecture.md): inherited upstream reference, with notes on
  the local Pi host API.

## Requirements

- **An interactive terminal.** `/btw` refuses to run without a UI — it is not
  available under `pi --print` or RPC.
- **An active primary model with resolvable credentials.** Any provider works.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/btw requires interactive mode` | Running under `pi --print …` or RPC | Run Pi interactively |
| `/btw requires an active model` | No primary model configured | Set one with `/login`, or edit Pi's own `~/.pi/agent/models.json` |
| `/btw call to <provider>:<model> failed: …` naming credentials or configuration | Credentials for the active model do not resolve | Re-authenticate that provider (`/login`) |
| `/btw request (~N tokens) is too large for …; nothing was sent.` | The conversation context alone exceeds the model window | Compact the conversation, or switch to a larger-context model |
| `answer incomplete: output limit reached` | The model hit its output limit | Ask a narrower question; incomplete answers are not kept in history |
| `Usage: /btw <question>` | `/btw` ran with no argument | Put the question on the same line |
| Pressing `X` does nothing | Only lowercase `x` is bound to clear history | Press `x` |
| History gone after restarting Pi | By design — state is process-scoped, never written to disk | Nothing to fix; your main session is unaffected |

## Related

- [`@juicesharp/rpiv-pi`](https://www.npmjs.com/package/@juicesharp/rpiv-pi) — the
  umbrella package. It does not install `rpiv-btw`; install this one yourself when
  you want `/btw`.
- [juicesharp/rpiv-mono](https://github.com/juicesharp/rpiv-mono#readme) — the rest
  of the rpiv family.

## License

MIT — see [LICENSE](LICENSE).
