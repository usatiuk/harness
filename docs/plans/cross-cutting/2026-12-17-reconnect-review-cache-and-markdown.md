# Conversation reconnect, reviewer prompt reuse and desktop Markdown

Status: Active

The user paused reviewer implementation during research. The other three
changes are independent of that decision.

## Design

### Reconnect

DesktopSession.attach anchors history at the attached member's head. Previously
a warm runtime exposed its load-time head while the root was read separately.
A null anchor requests latest history, so a new conversation or a server restart
could mask the bug.

Read committed records for the loaded tree in one indexed store snapshot after
the last await. Combine each record with its live configuration and reuse the
root member for both wire fields. This avoids tracking head changes on every
append, rewind and repair. Keep bounded paging and the existing event backlog.
Only persisted history and subsequent events are available on reconnect.

### Desktop Markdown

Share react-markdown, GFM, remark-math and rehype-katex between assistant
messages and expanded reasoning. Bundle fonts locally, disable trusted commands
and bound expansion and size. Use standard dollar delimiters and ask the model
to escape literal dollars. Existing Markdown is rendered as written.
Use the same clipboard feedback for whole messages and individual code blocks.
Copy the current block contents without the renderer's synthetic final newline.

### GPT review research (implementation paused)

The [OpenAI caching guide](https://developers.openai.com/api/docs/guides/prompt-caching)
describes explicit breakpoints. The ChatGPT Codex subscription endpoint rejected
both `prompt_cache_options` and a standalone `prompt_cache_breakpoint` on GPT-6 Luna
with HTTP 400. Do not send those fields on that transport.

With the current layout, the changing proposal is the final user message.
A synthetic serializer comparison confirmed the shared prefix stops before it.
An authorized live test used separate sessions, growing synthetic histories
and alternating permitted and forbidden actions. All six verdicts were correct.

| Final proposal role | First cached tokens | Second | Third | Reported writes |
| ------------------- | ------------------: | -----: | ----: | --------------: |
| User                |                   0 |      0 | 7,680 |               0 |
| Assistant           |                   0 |  7,269 | 7,839 |               0 |

One short comparison cannot establish reliable reuse or reproduce repeated
full writes. It did not use real conversation data or a Gemini session.
[Claude rejects assistant prefill on newer models](https://platform.claude.com/docs/en/api/errors).
Do not change the shared proposal role. No reviewer, routing or evidence
selection changes are included. A separate input limit for the reviewer
remains an independent question.

## Milestones

### Cache visibility follow-up

Keep the reviewer prompt unchanged. Diagnose the first request of each review
independently of follow-up file inspections. Reuse the existing approval
annotation and put agent warnings in display-only work history.

- [x] Preserve the reported cache count or its absence with the initial review
      token counts. Verify persisted decisions, missing counters and inspections.
- [x] Use one warning rule for both surfaces. Require more than 16,000 input
      tokens and reported cache reads below 80%. Verify hover and keyboard
      access, threshold boundaries and persistence across requests.
- [x] Inspect rendered output, review the diff and run full checks.
      Nested review, eval and assistant layout browser checks passed. The full check
      passed with 2,220 tests and 82 skips on Windows with two workers.
      The first preview bypassed RPC validation. Protocol 25 carries warning
      usage through live and history RPCs. The SQLite integration test now
      verifies both paths. All 35 preview items passed serialization and decoding.

### Reconnect, Markdown and cache research

- [x] Reproduce the stale anchor with seeded history and a warm owner. Verify
      root and child history, subsequent live items and a desktop session
      reconnecting during an active turn through in-process RPC.
- [x] Compare synthetic GPT requests and document subscription compatibility.
- [ ] Reviewer implementation paused by request. Before resuming, choose a
      compatible layout and validate reuse and verdict semantics independently.
- [x] Add per-block copy. Check actual clipboard text during and after streaming,
      intentional blank lines, keyboard operation, narrow widths and rejection.
- [x] Add math and inspect light and dark browser screenshots. Check escaped
      prices, code literals, tables, incomplete and malformed formulas, local
      fonts and wide display overflow. Desktop production build passed.
- [x] Review and document the active changes. Four server tests timed out
      under default parallelism, with a locked fixture database during cleanup.
      `npm run check -- --maxWorkers=2` passed on Windows with 2,219 tests
      passing and 82 skipped. The exact cause of the parallel timeouts is
      unconfirmed. Native Tauri reconnect, clipboard and font loading remain
      unverified.
