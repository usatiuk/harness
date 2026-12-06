# Persistence subsystem

## Status

Harness persists production conversations in SQLite and uses an in-memory store
for deterministic tests. Both implement the same `Store` contract. The durable
model is an append-only item graph with a movable conversation head; resolved
configuration and live runtime state are not stored.

## Durable model

Schema 19 adds a nullable compaction basis to request usage rows. Older rows
have no recorded estimate/threshold; the desktop does not reconstruct either
from current settings or billing usage.

A conversation record stores:

- Its id and creation time.
- A nullable display title, updated independently of immutable history.
- A current workspace root, or `null` for a projectless conversation, and an optional
  original workspace root retained across switching, forks and children.
- A durable settings-override object.
- `head`, the current leaf item or `null` before the first append.

A plugin can publish an indexed child in one store operation: the conversation,
its scoped plugin state, and the parent’s index entry are written together or
not at all. Subagents use this for the spawn mark and permanent parent-local slug.
Ordinary empty-draft cleanup only deletes roots. If registration fails, the
creator can roll back its still-empty child and matching index together.

Appending an item assigns a monotonic conversation sequence, links `parent` to
the current head, and advances head atomically. Rewind moves head to an earlier
item. Continuing afterward appends another child while the abandoned tail remains
in the raw log. `listActiveItems` follows the selected head's ancestry; model
context and TUI resume use that active chain.

An append can explicitly group items that must share a branch boundary. They
remain flat rows with separate IDs, sequence numbers, types and visibility.
The store assigns each member the same inclusive `{first, last}` IDs in its JSON
body and commits the batch atomically. Ordinary batches do not imply grouping.
Rewind to any member retains the group through `last`; a fork before a grouped
user message starts at the parent of `first`. Neither operation depends on which
later branch is currently active. Group bounds are store metadata, not model
input or client presentation. Existing ungrouped rows need no SQLite migration.

Canonical item types are user/assistant messages, reasoning, tool calls, tool
results, display-only provider activity hints, compaction folds, and
plugin-injected context. Assistant messages retain optional phase strings/null.
Items are immutable after append. Streaming deltas stay in memory; finalization
appends once. Graceful interruption preserves partial readable content, while a
hard crash may lose an unfinalized preview.

Schema 18 allows an input saved between turns to have a null `turnId`. If that
input opens an empty conversation, its opening system instructions also have
no turn. Generated output, tool calls and results still belong to real turns.
These messages use the same item IDs, ancestry, and history reads as other
messages; there is no second inbox to replay on reopen.

Forks share immutable ancestry: `forkConversation` creates one independent record
whose head is the selected user message's parent, including null for a first
message. Its optional fork origin is provenance, separate from runtime children.
A child can likewise start at an existing head, inserted atomically with its
ownership record. That shared prefix is not local history for creation rollback.
Schema 9 adds nullable fork origin to existing databases. Item IDs are global;
`getItem` and bounded ancestor reads cross creating-conversation ownership. Head
updates accept any existing item. `listOwnedItems` reads a creating conversation's
raw log; `listActiveItems` orders the selected parent chain by traversal position,
never by owner-local sequence. New appends retain the fork as physical owner and
start above both the inherited head and the local log. Usage and turn ownership
remain local. Internal tool pairing uses creating conversation plus provider call
ID; provider IDs and opaque payloads remain unchanged.

## Related records

Tool calls and results may carry `parentCallId` linking a computed operation to
its evaluator, independently of the item's graph `parent`. Results retain
optional structured JSON and full-output references; structured JSON above
64 KiB is stored once in the blob store as `structuredRef`. Public RPC preserves
these fields, including a structured scalar `null`. SQLite range reads select
only requested blob bytes. Crash reconciliation pairs dangling descendants with
errors retaining their invocation association; no computation resumes.

- **Questions** retain bounded pending request batches and the first submitted
  response. An indexed conversation/pending lookup restores open questions and
  accepted, undelivered responses. Appending the answer as a user message and
  marking it consumed share one transaction; retries cannot duplicate canonical
  input. Accepted responses update conversation recency once. Unanswered requests
  survive turn cancellation. Orderly shutdown saves accepted answers as ordinary
  history without scheduling a reply; crash recovery still restores unresolved
  deliveries.
- **Turns** record running/completed/failed/aborted status. Runtime liveness stays
  in memory; persisted `running` exists for crash reconciliation only.
- **Provider payloads** preserve provider/model/type/version-bound opaque data
  such as encrypted reasoning and required finalized native search history,
  without contaminating canonical content. Display-only hints have no payload.
- **Context builds** record the exact stable instructions, selected items, tool
  roster, prompt, tool choice, output request, safe provider options and purpose
  for model invocations.
- **Model usage** records provider/model token usage, optional context-build link,
  calculated cost, optional provider billing counts/incomplete-cost flag, context
  checkpoint eligibility, turn
  ownership, optional request purpose and duration. A durable
  `null` usage distinguishes omitted/unobserved accounting from a real zero-token
  report, including interrupted and failed provider attempts. Retrying rows
  retain the final response's known usage; multiple provider calls
  make conversation/turn usage and cost lower bounds because prior calls are
  unaccounted. The known final input checkpoint remains usable. Agent request rows
  are recorded before tool dispatch. Model-backed approval accounting settles
  before terminal publication and activation teardown.
- **Plugin state** gives plugins durable namespaced metadata without widening
  conversation or item schemas.
- **Blobs** preserve complete tool output or binary data behind range-readable
  references.

## SQLite guarantees

The production schema uses foreign keys, one sequence per conversation, one
persisted running turn per conversation, and a partial unique index preventing
duplicate tool results for one call. Appends and head movement are transactional.
Crash reconciliation uses those constraints so repeated load/recovery cannot
create a second result or race a completed turn transition.

SQLite format 17 adds durable thread closure and indexed parentage, backfilling
existing delegated children from their stored spawn scope and closing previously
dismissed branches. Closing a subtree
does not remove its history. Version 16 introduced ordered conversation input.
Version 14's retry-count constraint is
replaced transactionally while preserving known counts and historical nulls;
zero means no provider call occurred. Version 13 receives a nullable
`model_usage.attempts` column; historical rows remain unknown. New engine records
count actual provider calls even when the invocation fails or is cancelled.
Version 12 receives the additive indexed
questions table; existing conversation history is preserved.
Version 11 receives an optional indexed
plugin-state scope and a latest-turn index. Existing subagent spawn marks are
scoped to their recorded parent, so historical inspection does not scan all
conversations. Updating a plugin-state value without supplying scope preserves
its existing scope. Latest-turn lookup uses insertion order, including when
clock timestamps tie. No conversation content or turn outcomes are rewritten.
Version 10 receives an expression index
on `coalesce(original_workspace_root, workspace_root)` and recency for bounded
project conversation pages. Project summaries group by that same expression;
exact workspace filtering remains available separately. No conversation paths
or history are rewritten. Version 9 receives an additive original
workspace column and indexed managed-worktree ownership table; existing workspace
selection/history stays intact. Managed ownership stores path/repository/creation
time only; Git remains authoritative for branch and registration facts.
Fresh databases receive the complete schema atomically. Version 3 receives an explicit additive upgrade for nullable
request purpose/duration and indexed latest-agent, terminal-turn and turn-usage
lookups. History and billing totals remain intact; unclassified purpose/timing cannot
establish historical throughput or an agent checkpoint. Versions 3/4 then receive
nullable provider billing JSON and a false incomplete-cost flag. Versions 3/4/5
receive context-checkpoint eligibility; historical billing totals remain intact,
but their unclassified input counts cannot establish prompt size. New ordinary
invocations default to eligible; native-search billing marks them ineligible.
Versions 3–6 also receive a nullable conversation title; existing titles remain
unset and history/accounting stay intact. Versions 3–7 then receive indexed
`last_used_at` metadata, initially backfilled from creation time. Historic user-role
messages also include plugin deliveries, so they cannot reliably establish
accepted user-input recency. A synchronous store write advances this value before
nonempty user input enters the inbox; failure rejects admission without starting
a turn. Recent chat and folder-summary queries apply exclusion/filtering before
bounded keyset pagination. Other versions and unversioned populated
databases fail with compatible-upgrade
guidance before persistent journal-mode changes. Regression checks compare original
database bytes after rejection under exclusive ownership.

The [release delivery plan](../../plans/cross-cutting/2026-10-10-release-installation-updates.md)
defines preservation from the first public baseline, without compatibility for
private/pre-release installs. Concrete forward migrations and backup/recovery
checks are required when later public releases change a format. The initial
settings-file baseline is numeric version 1; profiles and RPC fragments carry no
format marker. Unknown settings versions are rejected without changing their bytes.
Release upgrade/uninstall qualification remains open.

The usage summary retains conversation totals and adds the latest agent attempt's
model-bound checkpoint plus the latest terminal turn's aggregate. The checkpoint
reports unknown context usage for an ineligible latest agent row while preserving
its billing totals. New lookups use indexes and aggregate only that selected turn.
Terminal totals cover every
purpose; speed inputs cover known agent requests only and become unavailable if
any relevant accounting/timing or historical purpose is unknown.

## Configuration boundary

The shipped server opens SQLite in exclusive mode with no busy retry before
schema initialization or runtime/provider startup. A second server for the same database
fails with a safe ownership error. The owner keeps its connection for the whole
server lifetime and closes it after runtime shutdown; process exit/crash also
releases the OS-managed SQLite lock. No separate PID lock or stale-lock recovery
is needed. Direct store tests/tools may use the ordinary nonexclusive constructor;
they must not bypass a running shipped server's ownership. This coordinates GUI
and TUI database use, not arbitrary external credential/settings writers.

The store persists workspace identity and overrides, not a resolved
`ConversationConfig`. `HarnessService` re-runs the settings cascade on creation,
load, and configuration change against the original workspace (falling back to
current workspace for older records), so global/project settings can evolve without
rewriting stored conversations while explicit conversation overrides survive
resume.

## Accepted invariants

- Items and usage rows append; they are not rewritten to simulate editing.
- Head is the only mutable conversation-history pointer.
- The raw log preserves abandoned branches; active reads expose one selected
  lineage.
- Provider payloads never replace canonical content and are reused only for their
  bound provider/model/type/version.
- Runtime liveness, pending approvals, processes, and services are not durable.
- Store implementations satisfy shared observable behavior rather than mirror
  each other's private query sequences.

## Source map

- `packages/protocol/src/store.ts`: persistence contract.
- `packages/store`: in-memory implementation and defaults.
- `packages/store-sqlite`: current production schema and implementation.
- `packages/testkit`: shared store contract and fixtures.

## Verification

The shared store contract exercises conversation creation, append/head behavior,
active lineage, turns, payloads, usage, context builds, plugin state, blobs, and
range reads against both stores. SQLite-specific tests cover fresh-schema initialization, unsupported-format rejection,
constraints, transactions, reopen behavior, and reconciliation prerequisites.
Real stdio-server process tests establish exclusive contention, normal release,
and reopen after a crash; native desktop tests additionally exercise rejection
and retry through the UI.
