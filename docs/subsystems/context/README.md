# Context and compaction subsystem

## Status

The active branch supplies one ordered list of model input. Its opening items contain the base system prompt, workspace, and initial project instructions. Subsequent turns append items to that window.

Each new window starts with the conversation's instructions and stable Harness
rules. New stock CLI and desktop conversations use the same general-purpose
default; API callers can provide their own instructions. Neither plugins nor
runtime facts extend the system message. Existing windows keep their original opening.

Runtime guidance uses ordinary `context` items, including its first value.
Plugins use `contextItems` at window, turn, workspace, tool or logical agent
request boundaries. The transcript can show these notices without displaying
the system message. Each source reconciles its own facts; there is no shared
polling loop.

On the first logical agent request of a fresh window, the `context-notices`
plugin reports the configured provider/model and server-local date, minute,
and UTC offset. Later logical agent requests append only changes. After ten
minutes the clock notice contains just the time and offset; a local date or
offset change immediately includes the date again. A model change does not
reset the clock. This uses the model for the request, not an auxiliary model.

MCP compares the servers with discoverable tools in the actual request roster
(direct or callable through code) against its last notice in the active window.
An empty roster is reported explicitly. This is not a connection health check:
when configuration or scope takes effect for tool discovery, the notice follows
that same snapshot. It does not wait for a workspace switch.

The [subagents plugin](../orchestration/README.md#subagents) uses the requesting
conversation ID and scoped tools to report its own direct children and limits.
It compares the new text with the last roster notice in this window. A child
doesn't inherit the parent's notice; compaction gets a fresh snapshot on the
next agent request, independent of what the summary remembered.

Visible request notices count toward the compaction threshold before they are
appended. If a new notice would trigger a fold, the engine folds the existing
history and samples the fresh window instead. Hidden plugin bookkeeping is not
model input, and a transport retry reuses the captured request.

If the input estimate before adding request notices reaches 90% of the
**effective compaction threshold**, the plugin contributes one `Compaction soon`
context item per window. This is
not the percentage of the raw model window. No warning is added when the
threshold is unknown or already due. There is no extra model call, UI banner,
timer, or change to the compaction policy. Ordinary context inspection can
show the notice.

The plugin reads its hidden record from the active window. A notice and its
record are distinct history items in an explicit [history group](../persistence/README.md#durable-model).
Ordinary conversation forks and rewinds
therefore inherit what the model was actually told on that branch, compaction
starts a fresh snapshot, and transport retries replay the built request.
Any window without a record receives a snapshot on its next agent request rather
than rewriting its opening message. This includes pre-upgrade windows and a chat
whose base prompt and queued input were saved before its first turn.

## Context assembly

1. Select the active lineage from the latest compaction's `windowStart`, or from the root.
2. Project model-visible items, attaching their provider-owned replay payloads. Display hints, plugin data, and nested execution details stay in the log.
3. Attach the scoped tool schemas and record the ordered selection before invoking the adapter.

A forked subagent shares the preceding dialogue, not the parent's role. Its
request uses its own system opening and workspace. MCP availability, sandbox
facts, and model, clock and capacity notices are sampled for the child's agent
request, not embedded in its system message. Superseded parent notices stay in
the shared history but do not reach the child or suppress its first runtime
notices. Applicable `AGENTS.md` guidance still follows the inherited dialogue.

Notices inherit by default. A contributor sets `inherit: false` to exclude a
notice and its grouped hidden state from a new agent's opening. Ordinary forks
retain both. SQLite supplies the old per-key defaults for pre-flag records.
The flag stays out of model input and client transcripts. The agents plugin
hashes the rendered guidance so a changed instruction template refreshes on
rediscovery even when the file is unchanged.

Titles, approval reviews, and compaction use the same model interface. Their inline messages belong to the recorded invocation. SQLite stores canonical agent items by reference and auxiliary input by value.

Safe provider-owned request options are copied onto the request and recorded
with its existing context build. Model changes use the next turn's snapshot;
adapters omit foreign reasoning and render canonical text when native metadata
does not match. Required finalized native history remains adapter-owned metadata,
not a second conversation log or hosted-search continuation state.

## Programmatic context projection

Code-mode descendants stay in canonical history but are omitted from the main
agent and compactor windows. Outer source and explicitly selected output remain
ordinary tool pairs; structured payloads and full-output references are not
automatically sent. Opaque provider payloads are attached to selected items as
before. Auto-approval uses the same scoped, compacted history selection at
review time. It omits reasoning and labels guidance as evidence. All direct
calls stay in order, including the one under review. The reviewer receives
full recorded arguments and the same result blocks as the main model, including
images and any output limits or spill references already applied. Denial reasons
accompany the result. The final review request identifies the recorded call by
conversation and call ID. Arguments come from that record alone, including
fields consumed by middleware before approval.
Reviewing a window containing images requires an image-capable reviewer.

The reviewer reads nested calls in log order, including their parent IDs.
Nested result bodies stay private to the guest. Human decisions and actual
denials remain visible even if review failed or expired after a model verdict.

Each completed model review appends a single plugin data record with its call
ID, question and verdict. Later reviews replay it in place as a user question
and assistant answer. Arguments stay on the original call. File inspections
stay local to that review. The agent and compactor omit these exchanges.
Parallel reviews append in completion order, so prefix reuse is best effort.

## Global and hierarchical project instructions

The agents plugin reads the server home's AGENTS.md and the workspace's ancestor chain on a new window and before later turns. Each addition or edit appends a labeled context item and a model-hidden plugin data item containing the source path and content digest. Deletions append a removal notice. The plugin folds its own records from the active branch to determine what has already been supplied.

After a batch of validated, executed file tools, the plugin reconciles the targeted directories once. Confined paths remain inside the workspace after realpath resolution. Symlinked instruction files are skipped. A workspace switch retires files outside the new scope. A fork or rewind inherits the records in its ancestry.

Compaction rereads initial files and resets nested discovery. Plugins that retain state return data from `onCompact`; the engine appends those records after the summary in the same transaction. Reopening an existing window preserves its earlier input prefix.

V1 does not parse arbitrary shell commands, watch instruction files for changes,
or discover instruction trees that exist only inside a container.

## Compaction model

Ordinary tool search deduplicates against initially declared tools and successful
root search/describe result annotations after the latest active-branch compaction.
Only definitions actually delivered are annotated. A fold resets that discovered
set; rewind/reload restore the selected branch's current window. Explicit describe
remains repeatable and returns the current full definition. Discovery does not
change permissions or direct-call eligibility.

A compaction fold is an immutable item whose content represents the entire active
window before it. Model context begins at the fresh system item identified by the latest fold and includes its opening context, the summary, and subsequent items. Earlier items remain in the raw conversation graph and transcript lineage;
the fold changes model selection, not history.

Both modes ask for a self-contained session handoff: the continuing agent does not see the earlier conversation in its active context. The handoff preserves user intent and authorization, decisions and evidence, and open work. It also preserves preferences, project conventions, commands, environment details, and pitfalls that may matter on a later task, even if the current task no longer needs them.

The shipped model strategy supports:

- **Manual compaction:** one standalone summary-only call. Tools remain in the
  request for cache shape, but tool choice is disabled and emitted tool calls are
  rejected. Adapters forward `toolChoice: "none"` to the provider's native API.
- **Threshold compaction:** runs before an agent request when estimated input
  reaches the effective global threshold.
- **Overflow recovery:** one context-overflow path may compact and retry the agent
  request once.

Automatic compaction may emit tool calls after producing a complete summary; the
fold is appended first and calls then continue through ordinary dispatch. Manual
compaction never continues the task.

Display-only search hints are omitted from model and deterministic summaries.

Global `compaction.thresholdTokens` accepts a positive integer input-token count;
unset means automatic. The usable input limit is the smaller known bound from
`maxInputTokens` and `contextWindow - outputBudget`. Either bound alone is
sufficient; separate input/output limits do not imply a combined context window.
Use the advertised output maximum if known; otherwise budget the configured
`outputTokenCeiling` (128,000 by default). A transport that supports request caps
can also reduce a larger advertised maximum to that ceiling. An explicit
threshold overrides a provider's optional `defaultCompactionTokens`. Both
are bounded by the automatic safety ceiling, which is also the fallback when
neither is set. It is `inputLimit - ceil(0.02 * inputLimit)` with the usable input limit
floored at zero. Reserve output **once** in a shared window; an independent
input limit describes input alone and needs no output deduction. For example, a
400,000-token shared window with a 128,000-token reserve compacts at 266,560
estimated input tokens. An independent 400,000-token input limit without a
shared window instead compacts at 392,000. A zero
allowance triggers as early as possible rather than silently disabling compaction.
An explicit threshold can trigger earlier and remains usable with any missing
capacity metadata. Without a configured or provider threshold or enough metadata for
automatic calculation, proactive compaction is unavailable.

On capable transports, agent requests send the ceiling when the output maximum
is missing or larger, unless the shared window itself already enforces it.
A known combined window can further reduce the compaction allowance, using the
same 2% cushion. Transports without request-cap support use the budget for
estimation only. Providers can apply a smaller request default or preset.

Desktop Settings and TUI selected-host defaults expose the same nullable scalar
through `app.settings`. Clearing it removes the global setting. It cannot be set
by projects, profiles, or conversation overrides. New conversations resolve it
immediately; restart the server to apply changes to already-loaded conversations.
No compaction strategy interface or live-refresh machinery is added.

Capacity uses the latest compatible single-prompt usage checkpoint plus a local
estimate for appended items. Stable instructions, tools and provider options must
match. Cumulative hosted-search billing input cannot serve as a checkpoint; the
existing request estimate applies when no eligible checkpoint exists.
A reduced per-request compaction limit is advisory where the provider
transport cannot enforce it. The fixed 2% input cushion helps avoid waiting until the model
has no room left to summarize; local estimates and unusually large tool results
can still require the existing overflow recovery.

If automatic model compaction cannot run because context capacity is exhausted,
the engine appends a bounded deterministic fallback containing recent canonical
content. Other compaction failures are surfaced; they are not blindly retried.
An empty summary error includes the number of returned tool calls, without
exposing response text or tool arguments. The automatic prompt requires a complete
visible summary before any optional continuation tool calls; tool-only or
reasoning-only output is not a summary. No extra logger or retry is introduced.

## Cache and state invariants

- Stable instructions and tools do not change during ordinary turns merely to
  carry volatile diagnostics or nested project context.
- Context items are append-only and ordered after complete tool-result batches.
- One fold covers its complete preceding active window; the model never receives
  both that covered prefix and a separately retained copy.
- Compaction is materialized once and never re-derived during context assembly.
- Provider payloads remain attached only to selected original items.
- Manual compaction is summary-only; automatic compaction owns its single
  continuation path.

## Source map

- `packages/core/src/engine.ts`, `policies.ts`: assembly, capacity, folds, and
  model compaction.
- `packages/agents`: hierarchical project instruction source/middleware.
- `packages/context-notices`: server-local clock, active model and threshold heads-up policy.
- `packages/protocol/src/items.ts`, `policies.ts`: canonical context and
  compaction contracts.
- `packages/store*`: durable context builds, folds, payloads, and active lineage.

## Verification

Engine regressions cover manual/threshold/overflow paths, output allowance,
fallback, tool continuation, cancellation, rewind, context-build evidence, and
one-attempt overflow recovery. Agents tests cover hierarchy, realpaths, ordering,
deduplication, batch adjacency, cancellation, resume, compaction, and subagents.
TUI tests cover compact markers and verbose fold content.
