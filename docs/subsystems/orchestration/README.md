# Orchestration subsystem

## Status

Harness can run commands in the foreground or background. Activities are
process-local handles owned by one conversation. Background command completion
is delivered back through the ordinary conversation input seam.
Subagents run as durable child conversations through the same service and engine
as their parent, with independent context, configuration, tools, and usage.

Local stdio and hosted Streamable HTTP MCP tools, env/header/OAuth configuration,
scoped credentials, and desktop/TUI settings are implemented in `@harness/mcp`.
Qualification and delivery evidence are in the
[MCP delivery plan](../../plans/cross-cutting/2026-10-10-mcp-tools-and-settings.md).

## MCP

Server composition injects the existing host `SecretStore`, awaits bounded MCP
initialization, and then installs the plugin's synchronous tool contributor.
One SDK transport/client belongs to each enabled server for the server lifetime.
Classified unavailable/auth-required servers contribute no tools; independent
servers remain usable. Discovery snapshots the catalog until explicit restart.
Connection Test discovers into a temporary connection and closes it without
changing the catalog or executing tools. Settings → MCP → Timeouts sets elapsed limits
for startup and discovery (five minutes total per server) and tool execution (15 minutes per call).
Server editors inherit these limits unless overridden. The stdio protocol probe defaults to
15 seconds, bounded by half the startup window to allow legacy initialization.
HTTP negotiation uses the startup window. Limits are finite and manual cancellation remains available.

The MCP package validates transport/value-source configuration and retains remote
JSON Schema through the generic tool input boundary with an SDK AJV validator.
Invalid inputs preserve the SDK's diagnostic, including the instance path when
available, through the nested tool result and eval. They never reach the server.
Tool identities are `mcp_<serverId>_<rawName>`; MCP tools are code-exposure only,
discovered through `tool_search` (or inspected with `tool_describe`) and called
through `eval` in both tool modes. Their scoped names appear upfront unless global
`tools.showNames` is disabled. Raw names retain punctuation and length;
catalog name collisions reject the affected server atomically. Explicit legacy
allowlists using hashed identities require updating; no scope is widened.
Text, structured JSON, and `isError` map to ordinary tool results. Unsupported
content fails explicitly. Calls preserve allowlists, code mode, subagent scope,
history, cancellation, and output handling. Ambiguous connection failures fail
without replay. Shutdown closes transports and stdio children.

MCP selects permissions from its global read-only/other defaults, server defaults,
and exact raw-name overrides. It delegates the resulting ordinary permission to
`@harness/approval`; server composition excludes MCP tools from the native scope
selector so each call has one gate. Read-only requires `readOnlyHint: true`
without `destructiveHint: true`. No names or other hints imply read-only behavior.

Saved configuration, user credential aliases, and internal OAuth records are
separate. MCP scopes keys by server and namespace and binds records to the target.
OAuth client/token identity also includes client authentication and normalized
scopes. Credentials resolve only on the executing host. Resource headers are
injected only at the configured MCP URL; OAuth fetches carry none, and redirects
are rejected. SDK OAuth implements discovery, PKCE, supplied/pre-registered
clients, DCR, token exchange, and refresh. One owner per server serializes
login/refresh/logout mutations. Explicit sign-in has a five-minute bound;
logout cancels login and drains refresh before deleting tokens/client records.
The initiating RPC session may complete/cancel its attempt; disconnect cancels
it. The host listener also accepts callbacks, with full-URL paste for remote use.

## Activities

The activities plugin owns one `ActivityManager` per loaded conversation and
contributes:

- Tool middleware that claims activities minted by backgroundable tools.
- Contract resolution that injects a uniform `background` argument into eligible
  function schemas.
- `activity_peek`, `activity_list`, and `activity_kill` tools.
- A service used by tools and the TUI activities overlay.

A foreground activity waits for up to ten seconds. If still running it moves to
the background, preserves output, and returns control to the model. An explicit
`background: true` returns immediately. On exit, the manager delivers one plugin-
sourced completion notice using `steer`; the current turn consumes it at the next
after-tool-result boundary or a new turn starts when idle. The core direct `wait` tool pauses the conversation after a tool batch when required results are outstanding. Persistent servers and watchers use `activity_peek` to check readiness.

Activity ids identify work independently of its originating tool call. Output can be inspected while
running, regex-filtered by line, or killed as a
complete process tree. Command activities render a 40-line tail by default; `max_lines` (up to 500
lines / 64 KiB) widens one command's view without changing the default. The manager belongs to one loaded runtime and suppresses
completion delivery, kills, and awaits live work when that root scope is
deactivated. Runtime handles are not durable across switch, reload, or process
exit.

Process activities use their canonical ID for control, even when named. Display
names need not be unique. Subagent activities may also carry an immutable
owner-local reference from the existing task slug. Their controls accept a
unique tracked reference/title as before, falling back to the canonical ID for
ambiguity. Structured results retain `activityId` and expose `activityRef`.
Peek, list and kill act on tracked activities in the caller's manager. Kill
does not resolve a thread from the subagent roster.

Foreground cancellation still kills the activity. The foreground consumer retains the handle while formatting a result or registering its background notice, including when completion races collection. Interrupting a conversation wait leaves background work under its existing owner.

## Subagents

The subagents plugin contributes `subagent({agent, name, slug, task, context?})`,
`subagent_list`, `subagent_send` and `subagent_dismiss`, plus a shared
contract resolver that enriches its schema from the per-conversation catalog.
When no agents are configured, the tool is withheld. Otherwise the `agent`
argument is constrained to configured names and the model sees their descriptions.
Shipped guidance favors doing small, tightly coupled work directly and delegating
meaningful independent work for parallelism, specialization or review. A child
owns its deliverable instead of relaying the same assignment unchanged to another
child. Existing configurable depth/roster limits remain the enforcement boundary;
guidance is not a guarantee of live-model behavior.
The parent also supplies a readable task `name` (up to 100 characters) and a
kebab-case `slug` (up to 64 characters). The name identifies the activity and
inspection view; the configured agent remains the execution profile. A durable
parent-scoped slug index rejects reuse, including concurrent calls and later
sessions. Slugs identify one delegation within its parent, not a new global
conversation identifier. Existing children display their configured agent and
use their conversation id as the inspection slug.

Each agent definition contains:

- A parent-facing name and delegation description.
- A child system prompt.
- An optional Harness tool allowlist.
- An optional model override; absent inherits the parent's resolved model.

The shipped catalog includes `general` and `explore`, neither with a tool
allowlist. Explore investigates by default and can leave research notes in temp
or a parent-designated directory. Its parent can explicitly reassign it without
changing tool access or approval policy. Setting an agent array replaces the defaults. Maximum recursion
depth defaults to two (root, child, grandchild).
Each parent defaults to three active direct children; finished children count
until dismissed. Both limits are positive integer settings (`maxDepth`,
`maxChildren`) exposed in the desktop and TUI host defaults. The tool and
programmatic callers use the same configured plugin's `spawn` operation. It
serializes eligibility, roster and slug checks with child creation per parent,
so concurrent callers cannot take the same slot. It publishes the child, spawn
mark and slug atomically, then releases the lock before sending the initial
task. If that send fails, the error identifies the child already on the roster.

On the first model request of each context window and when the snapshot
changes, the plugin reports occupied direct slots, free capacity and depth.
It distinguishes running turns from retained children. At the depth limit
it reports that spawning is unavailable instead of offering free slots.
When `subagent_list` is in scope, the notice includes the first page of
direct children with task names, slugs and statuses. Larger rosters are
labeled partial, without an exact total or free count. This is a snapshot,
not a reservation. The [request boundary](../context/README.md) does not
wake agents or replace completion delivery.

A successful spawn acknowledges admission, not a completed turn. A child runs
in its own durable conversation, inherits the parent's workspace root, and
checks the applicable `AGENTS.md` instructions. By default (`context: "fork"`), its
initial head points to the history that the parent model saw before it requested
the spawn. The delegated task and subsequent items belong to the child; later
writes on either branch do not advance the other. With `context: "fresh"`, the
child starts with no inherited history.

When a historical child is reopened or woken, its open ancestors are prepared
before its turn starts. That lets the direct parent receive even a completion
from a turn interrupted immediately by shutdown. Closed ancestors remain history.

HarnessService inherits the parent's effective model and configuration slices
whose plugin definitions set `inheritConfig`. Sandbox opts in, preserving a
parent's execution selection. Explicit child selections win; other policies use
their ordinary configuration cascade. The kernel and subagents package do not
import sandbox implementations.

Children also inherit the parent's tool mode unless explicitly overridden. Their
own allowlist governs declarations, discovery, descriptions, and nested dispatch.
Activity/subagent enrichment is identical through direct tools and evaluator
discovery. A backgroundable call returns structured running/completed state and
an activity id alongside presentation text. Evaluator code can return the running state to the model, which can request a direct batch wait for completion.

Children receive a short task/profile/name/slug and direct-parent briefing from
existing spawn metadata, followed by the assigned task. Forking shares immutable
items; it does not copy a transcript or grant the parent's tool permissions.

`subagent_list({relation, cursor?})` pages the caller's parent, siblings or direct
children with readable names/slugs and a preferred reference. Structured results
retain canonical conversation IDs. `subagent_send` accepts explicit `parent`, a
unique visible-family slug/name, or canonical ID fallback, checks the durable
family relationship, derives sender
identity from its tool context and delivers ordinary plugin input with `steer`.
Running recipients consume it at the normal safe boundary; idle recipients start
another turn, including after finishing. Submission acknowledges acceptance,
not a reply. No activity or separate lifecycle is created for a message.

If input is consumed as steering, the current run keeps its activity. If input
starts a new turn, that run has a new activity in its direct parent's manager,
regardless of who sent the message. `activity_kill` interrupts just that run.
The child stays on the roster and can receive later work.

`subagent_dismiss({to})` resolves a direct child by ID or unambiguous name/slug,
permanently closes its subtree (including owned background work), hides the
branch and frees the roster slot. Queued messages, activity completions and later
sends do not restart a dismissed branch. Attached clients still receive activity
exits during teardown, including a grandchild turn tracked by its dismissed parent.
GUI navigation omits dismissed branches before paging, including running counts
and child expanders; completed-but-not-dismissed work remains. History and direct
inspection/attachment remain available. The attached-root-scoped
`plugin.subagents.event` notification (`subagents.changed`, contract version 4)
refreshes navigation immediately; a selected dismissed side branch closes back
to the root. Configured tool allowlists still govern communication.

Spawn returns the new child's ID, name and slug after launch. It does not wait
for a reply or return an activity ID. Each child turn reports its result to its
direct parent through the normal activity completion notice. Peek is a bounded
preview; the notice carries the final assistant output, not the preview.
`subagent_send` is for additional messages. Parent/child metadata is stored in namespaced
plugin state. Thread closure uses indexed durable parentage, not live activity handles.
The desktop header opens a paged tree of durable children, with nested
branches expanded and no collapse controls, grouped into Running and Finished.
Keep each branch in Running while any descendant runs, preserving each row's own outcome. Each level keeps bounded paging. Rows show Running, Completed, Failed or Stopped, and remain
available after work ends or the server restarts. Running means a matching live
runtime and persisted running turn; unowned stale running turns display Stopped
without starting work. Opening such a child uses ordinary crash reconciliation,
which records the interrupted turn as Failed without resuming it.
Names and parent links come from durable spawn metadata;
status reuses the ordinary turn record. No orchestration handles are recreated
merely to list children. Opening or messaging a historical child prepares its
open ancestors from root to direct parent before the child can run, so even a
turn interrupted at startup has a live owner for its result. Attachment includes
closed ancestors as history only; it does not activate siblings or descendants.

Spawned conversation inspection uses the ordinary attach/history path, with a
full clickable ancestor chain and no composer, rename, worktree or Fork controls. The RPC
write boundary rejects mutations of marked children, including delivery,
reconfiguration and direct close/reload. Parent-owned task seeding and stop still
use the internal runner. Sidebar and Recents continue to exclude spawn marks.

Subagent activity peeks include a bounded in-progress assistant-text preview,
including commentary, alongside finalized assistant messages and tool entries.
Tool lines render `→ name argsPreview` and rewrite in place to `— ok` or
`— fail: contentPreview` (both previews ~100 chars, matched by callId).
Finalizing a message replaces its transient preview rather than duplicating it;
the terminal result still uses the finalized assistant message.

Closing/reloading a root deactivates its complete loaded conversation tree and
clears that tree's ephemeral parent/child index. Other roots remain independent;
connection shutdown closes all roots owned by that connection.

## Ownership and isolation

- A conversation can observe/control only activities registered with its manager.
- A child receives only its configured tool roster; withheld tools cannot be
  invoked through dispatch.
- Recursion is bounded structurally by depth and the absence of the subagent tool
  at the floor.
- Activity controls, subagent tools and `worktree_list` default to allow without
  approval prompts. Explicit per-tool policies still apply. Delegated filesystem,
  command and other tool calls retain their own approval policies.
- Child conversations persist for inspection even though live orchestration does
  not resume after a process restart.

## Source map

- `packages/activities`: activity handles, manager, middleware, tools, and events.
- `packages/subagents`: catalog schema, child lifecycle, registry, and tool.
- `packages/workspace/src/process-activity.ts`: command-backed activities.
- `packages/protocol/src/runner.ts`, `delivery.ts`: child runner and plugin input
  seams.

## Verification

Activities tests cover foreground/background transitions, completion delivery,
peek/list/kill, output, schema injection, and cancellation. Subagent tests
cover catalogs, inheritance, tool scopes, model overrides, recursion, launch
and message admission, parent metadata, turn interruption, and cascade
shutdown.
