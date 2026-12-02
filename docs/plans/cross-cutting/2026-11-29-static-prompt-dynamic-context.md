# Static system prompt and dynamic context

Status: Complete

## Outcome

For a given set of conversation instructions, the system message stays the same
regardless of clock, model, workspace, sandbox or MCP state. Keep caller-supplied
instructions and stable Harness rules. Share a general-purpose default between
the stock clients rather than changing existing conversations.

All runtime guidance, including its first value, uses ordinary ordered context
items. One delivery mechanism does not imply one polling schedule: use the
logical request for request facts and the relevant workspace, turn or tool
boundary for file-scoped guidance. Do not move tool schemas, user input, provider
payloads or compaction summaries into notices.

## Delivery checklist

- [x] **1. Simplify opening and clock delivery.** Use `contextItems` for the
      first model/clock snapshot and later changes. Delete `systemContext` and
      the engine's special opening-contribution and bookkeeping path. Verify the
      initial notice reaches the first request, fixed instructions survive, and
      unchanged facts are not repeated. Preserve clock and capacity-warning policy.
- [x] **2. Move workspace, sandbox and MCP to the same notice path.** Preserve
      workspace transition guidance, including previous output locations. Keep
      sandbox facts owned by the execution backend; avoid repeating expensive
      backend work on unchanged requests. Derive MCP server IDs from tools
      actually discoverable by this conversation, not settings or health alone.
      Compare that set at logical request boundaries; report additions, removals
      and the transition to empty, independent of workspace changes. Verify
      request guidance agrees with tool discovery after scope or catalog changes
      take effect. Delete `windowInstructions`, its context type and the bundled
      workspace guidance builder once consumers are migrated.
- [x] **3. Verify history and ordering** after 1–2: new and queued chats, tool
      continuations, workspace switches, global/nested AGENTS.md changes and
      removals, compaction, resume, forks and rewinds. Do not rewrite history or
      add migration handling; transport retries reuse the captured request. Reuse
      existing grouped notice bookkeeping where needed, not a second state store.
- [x] **4. Validate and document** after 1–3: check provider-visible requests
      and the rendered transcript (initial facts visible as context, not chat
      or duplicate rows). Update subsystem/testing guidance, review the diff
      independently for correctness and unnecessary machinery, and run focused
      regressions plus `npm run check`.

## Evidence

Clock/client/server focused tests passed (34 tests), including a demo adapter
continuation and fresh snapshot after compaction. A real Edge browser rendered
a separate opening notice from a history fixture. Core and protocol tests
passed (301), including workspace switches, forks, rewinds, retry replay,
and capacity accounting for staged model-visible notices.

Independent reviews identified three behavior gaps: the initial rootless
workspace fact, a Docker rebuild replacing the underlying container without
replacing its execution view, and a stopped environment blocking plain chat.
The changes now retain the rootless fact, tie Docker probes to the actual
provisioned handle, and report explicit stops without restarting it. Sandbox
context and lifecycle tests passed; Docker command execution was mocked.

The RPC and provider replay tests now account for the initial rootless workspace
notice, including exact Mistral replay after SQLite reopen. During the full
check, a feedback test enumerated an outbox `.tmp` file during its atomic
rename. It now drains the already-scheduled delivery before measuring bytes.
Feedback status also enumerates then stats files; if live status reads race
outbox writes, address snapshot consistency in the feedback subsystem. This
refactor does not change feedback delivery.

Final Windows/Node 26.13.0 `npm run check` passed typecheck, lint, formatting
and all enabled tests (2,209 passed, 82 skipped). The new Edge transcript test
passed separately. No live external model calls or live Docker qualification.

Three fresh reviewers inspected the final diff for behavior, simplicity and
validation evidence. None found a blocker. The only follow-up clarified how
the capacity warning is estimated; no runtime changes resulted. All 182 tests
in the engine, clock notice and sandbox context suites passed again.

See the [context architecture](../../subsystems/context/README.md) for the
contract and the [previous delivery](2026-11-27-context-notices-and-process-previews.md)
for why retries and grouped rewind/fork behavior matter.
