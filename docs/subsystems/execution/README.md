# Execution and safety subsystem

## Status

Harness owns every shipped file and command tool. Model providers declare the
preferred editing operation; `@harness/workspace` supplies the corresponding
Harness-executed tools over one `ExecutionContext`. The configured sandbox plugin
selects unconfined host, native MXC, or dev-container execution for each loaded
conversation.

Human approval, optional model-backed auto-approval, output preservation, and
background activity consumption wrap these tools through middleware. Provider-
owned execution tools are intentionally unsupported in the current composition.

## Execution boundary

`ExecutionContext` is a plugin-tier IO contract for:

- Reads, metadata, writes, removal, and glob listing, with every tool `path` resolved against
  the workspace root: relative paths join to the root, absolute paths inside the workspace are
  accepted, and `glob` errors on scopes outside it (file tools leave out-of-workspace paths to
  approval classification). A glob scope is a literal directory, not part of the caller's
  glob pattern; shared matching escapes its metacharacters. Scope containment is lexical,
  not a new symlink-isolation guarantee.
- Streaming process spawn in the workspace.
- Large-output storage under the active substrate.
- Relationship classification as in-workspace, out-of-workspace, or unknown.
- Registration of tools wholly mediated by the substrate.
- Optional explicitly approved access to an unconfined host context.

The kernel carries this context as the workspace-scoped `"execution"` service.
Activation explicitly prepares it; workspace, approval, agents, output and
activities resolve the same cached instance. Clients use the public RPC boundary.

The sandbox plugin contributes a context notice from that active instance,
separate from the workspace location and the system prompt.
Native instructions report workspace write/network settings and shared scratch,
and refer to tool documentation for approved host escape.
Docker reports the mapped container cwd and probes workspace writability as its
remote user on a fresh window or a new provisioned container. Unchanged requests
reuse the result. An explicitly stopped or removed environment is reported
without restarting it or blocking chat; unexpected probe failures still surface.
Docker temporary-file lifetime follows its container/mount configuration and
offers no host escape. Unconfined execution reports that no backend is active. Tool
schemas/descriptions remain the sole documentation for escalation syntax.

## Workspace tools and input encoding

The workspace plugin always contributes `read_file`, `write`, `glob`, and the
platform shell. `preferredEditTool: "patch"` adds V4A `apply_patch`; `"replace"`
adds unique string replacement `edit`. The former Anthropic-specific executable
editor is removed; existing editor calls retain transcript presentation.

Editing preference is independent of endpoint input support. Custom tools declare
one local parser, an optional grammar, and their JSON wrapper field. Core advertises
raw text when supported, attaches only supported grammar syntax, and otherwise
advertises a required string field (`patch` or eval's `code`). Both encodings reach
the same parser and executor. The execution wrapper's approved-escape header stays
inside patch text in either encoding. Middleware receives the normalized text,
while stored calls preserve the actual wire arguments. File target extraction and
historical edit presentation understand both patch encodings.

All tools execute through `ExecutionContext`; provider adapters only render schemas
and calls. Commands remain backgroundable activities. No changes to sandbox or
approval policy accompany the editing-interface cleanup.

Model-facing function parameters must fit the provider's object-schema contract.
`worktree_switch` advertises a flat strict object (`kind`, optional `branch` /
`path`) piped through the existing workspace-selection validator. The validator
still enforces variant-specific required/forbidden fields before execution;
the RPC discriminated union and valid call shapes are unchanged. This is a
tool-local parser pipeline, not lossy generic schema flattening in an adapter.

## Backends

### Shell startup and exported environment

After claiming database ownership, the executing server initializes its Unix
user environment once, before constructing plugins. Explicit target `SHELL`
selects an absolute Bash/zsh executable; otherwise account information supplies
the shell. Unsupported shells fail with a configuration error instead of silently
changing language. Windows retains its explicit noninteractive PowerShell
`-NoProfile` contract.

The Unix owner uses native interactive-login startup and captures exports over a
bounded private binary channel (one-minute default deadline, 1 MiB export limit). Bash
follows normal first-login-profile ordering: that profile must source `.bashrc`
if desired; Harness does not replay files or source them twice. zsh follows its
normal login/rc order and `ZDOTDIR`. When present, `BASH_ENV` is imported once by
Bash itself. Startup chatter is not RPC/environment data. Process failure,
timeout, cancellation and malformed export transport are reported; a startup
script may itself mask internal failed statements according to native semantics.

This is exported environment initialization, not a persistent terminal. Aliases,
functions, shell options and `cd` are not retained. Fresh model commands use
selected Bash `--norc -c` or zsh `-f -c`, omit `BASH_ENV`/`ENV` and exported Bash
functions/intrinsic identity-option state, and keep the existing confinement and
process-tree cancellation. Startup failure destroys the owned export pipe and
kills the original process group, with a one-second explicit physical-child
cleanup deadline; an escaped process cannot hold startup ownership by retaining
a descriptor. This does not claim termination of processes that deliberately
escape that group.
zsh's system `zshenv` remains an OS startup rule. Tool names/descriptions advertise
the actual command language. Native commands use the captured exports without
replaying startup scripts inside the sandbox.

Harness identity/selection variables and packaged AppImage loader sanitation are
preserved. New clients never import their environment into an existing owner;
restart that owner to refresh startup exports. SSH/WSL initialize on the target,
not the controlling client. Docker retains its declared Bash command dialect and
captures the remote user's supported default-shell exports inside each physical
container handle; handle recreation refreshes them. Its probe requires the
container's existing Bash/sh, `env`, GNU `timeout`, and `getent` account lookup to
establish the actual remote user's home even when inherited container `HOME`
names a different user. No host profile or environment is injected into the container.
Command environments travel over NUL-delimited stdin and are reconstructed with
the container's `env`, not shell assignments: valid OS names such as dotted keys
and multiline values remain data, and assignment diagnostics cannot expose them.

### None (unconfined host)

Runs directly against the host workspace. It is already unconfined and therefore
does not expose a separate host-escape context.

Configuration and RPC use `none`, `native` or `docker`. Saved configuration accepts
the former `local` spelling as an input alias for `none`, without rewriting files.
The server uses MXC discovery to decide whether its sandbox picker offers
Native. On Linux, it also probes the default outbound network policy before
choosing Native as the default for new conversations. Native can still be
selected with outbound networking disabled on hosts without the outbound
helpers. Explicit sandbox choices remain authoritative.

### Native

MXC chooses Bubblewrap, Seatbelt, or Windows ProcessContainer on the execution
host. Shell commands and file operations share one policy in the native
`ExecutionContext` and launch a fresh process for each call. The file entry
point reuses the Node file operations and passes arguments and bytes over
standard input. The OS applies the filesystem policy to the operation itself.
Routine confined calls need no approval. After approval, an explicit host escape
receives the local unconfined context for that invocation.

Host files are read-only outside configured workspace writes, linked Git metadata,
and shared scratch. The server sets `TMPDIR`, `TMP`, and `TEMP` to its scratch
directory. A restart creates a fresh directory. Networking defaults to outbound
access, with inbound connections and host loopback blocked. Set `native.network`
to `false` to block outbound IP traffic. Filesystem permissions govern access to
local Unix sockets. On macOS, the native backend leaves standard device access
to Seatbelt and grants the system DNS and Bonjour socket when outbound
networking is enabled.

#### Native sandbox prerequisites

Check prerequisites on the server host. Bundled servers include Node and MXC.
Source runs need Node 24 or later for the native backend.

| Execution host | Requirements                                                                                                                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Linux and WSL  | Bubblewrap and usable unprivileged user namespaces. Outbound mode also needs `slirp4netns`, `iptables` and `ip6tables` with their restore tools, and the helpers listed in [MXC's Linux requirements](https://github.com/microsoft/mxc/blob/v1.1.0/docs/backends/bwrap/bubblewrap-backend.md#prerequisites). |
| macOS          | macOS 15 or later with [Seatbelt support](https://github.com/microsoft/mxc/blob/v1.1.0/docs/backends/seatbelt/seatbelt-backend.md).                                                                                                                                                                          |
| Windows        | Windows 11 with [MXC ProcessContainer support](https://github.com/microsoft/mxc/blob/v1.1.0/docs/backends/process-container/os-version-support.md). Source runs need Node 24.21+ on the 24.x line or Node 26.8+.                                                                                             |

### Docker

Uses the project's dev-container configuration. The server composition owns an
environment pool keyed by canonical workspace and resolved recipe path. Compatible
conversations share the physical environment; each execution view retains its own
cwd mapping, processes, IO cancellation, output namespace and event channel.
The project may be an ancestor of the conversation cwd. There is no Docker-to-host
escape path.

Opening a Docker conversation prepares its environment. Closing a view drains only
its own IO/processes and releases its attachment; environments remain alive with
no views. Explicit Stop stops the primary container and Compose sidecars while
preserving container state. Reopening resumes it. Remove discards containers and
owned Compose networks; named volumes remain. Server shutdown stops all owned
environments. The former `idleTimeoutMinutes` input is accepted for saved-file
compatibility and discarded; there is no idle timer.

Stable server-home labels and workspace/recipe-derived Compose project names align
sharing, management and cleanup. Inventory queries Docker explicitly, including
sidecar-only and network-only remnants; there is no mirrored container registry or
polling. A home-local Docker metadata directory records whether this server has
used Docker, so deleting a local-only worktree does not require a Docker daemon.
`harness sandbox shell/stop` uses the same shared local server; the CLI owns only
the terminal attachment.

Before provisioning, a stop-only guardian container (`node:26.15.1-alpine`)
subscribes to Docker start events through the selected daemon socket and verifies
its daemon identity. Server stdin EOF triggers a stop sweep and continued stopping
of later owned starts, covering an in-flight devcontainer CLI after server SIGKILL.
A replacement same-home server establishes its subscriber before retiring the old
guardian. Existing SQLite ownership excludes two live servers for one home.
Guardian failure closes the server rather than continuing unguarded. Graceful
shutdown first prevents new starts and cancels pending provisioning, including
starts awaited by workspace RPCs. It then drains views, stops all owned
environments and retires the guardian. A client disconnect alone does not
cancel provisioning while the shared server remains running.
Rootless Unix sockets and Docker Desktop are supported; other remote Docker
endpoints fail clearly before provisioning. The guardian needs Docker socket access,
just like the server; it does not delete containers or volumes.

Shared Stop/Rebuild warns affected views and may interrupt their commands. Reload
and backend configuration changes dispose the conversation view before constructing
the next. Selection never silently falls back to a less confined backend.

## Worktrees and workspace switching

`@harness/worktrees` owns Git commands, managed-checkout ownership, the global
storage setting and agent tools. `HarnessService` owns conversation selection;
execution backends own their physical environments. No project records or generic
workspace-provider framework are introduced.

A managed worktree starts at current HEAD on a generated `harness/<uuid>` branch;
dirty and ignored files are not copied. Storage defaults to `~/.harness/worktrees`
on the selected server and accepts an absolute configured directory. Existing
locations remain valid after the setting changes. Git is authoritative for current
branches and registrations; the store keeps only managed path, repository and
creation time.

A conversation retains its original workspace for settings resolution and a mutable
current workspace for execution. Forks/children preserve that origin. Switching
moves no files/history. Only workspace-scoped services (execution and project
instructions) are replaced. User switches require an idle conversation tree;
background activities and subagents block switching and deletion. Agent-requested
switches reserve preparation/cancellation immediately but commit only after the
whole tool batch, including parallel/nested eval calls. Other calls in that batch
use the old directory. The next request rebuilds instructions/tools and receives a
workspace-change context item. New execution is prepared before durable selection
changes; failures preserve the old selection.

Deletion validates managed ownership and dirty-file permission, removes the Docker
environment, removes the Git checkout, then drops ownership. It retains branches
and history. Explicit confirmation permits discarding dirty/untracked files; locked
or primary checkouts remain protected. An ownership write failure after successful
Git removal can be retried. Running work or an in-flight switch blocks deletion.
Idle conversations pointing at a deleted checkout fail on open instead of recreating
it; the workspace control can switch back to the original checkout.

Native confinement exposes linked Git common metadata for writes when workspace
writes are enabled. POSIX Docker mounts preserve absolute Git metadata and checkout
paths. Windows Docker mounts translate the checkout's `.git` link without global
`GIT_DIR`/`GIT_WORK_TREE` overrides, preserving nested repository discovery.

## Approval

Approval tool middleware asks through the kernel's correlated request seam when
policy requires a decision. Classification is based on the execution substrate,
tool call, configured tool rules, and explicit sandbox escape. Denial returns one
canonical tool error and durable annotation.

The shared permission vocabulary is `allow`, `ask`, `ask-human`, and `deny`.
Native tools select by workspace scope; MCP selects in its own plugin. Both use
the approval-owned execution/prompting mechanism. Workspace relationship is
optional for scope-neutral tools. Ask follows auto-review; Ask human bypasses it.
`plugins.approval.humanApprovalTimeoutSeconds` defaults to 900, accepts positive
finite durations up to 2,147,483 seconds, and applies after request middleware
passes a prompt to the kernel. The pending-request owner enforces expiry with
zero clients, records denial, removes the prompt, and ignores late answers.
Human waiting remains within the active call, including code-mode child calls.

Auto-approval is request middleware: when enabled, it asks the configured model
for an allow/deny judgment and records the responder/model/reason. A malformed
judgment, model failure, or timeout fails closed as an automatic denial rather
than falling through to a human prompt. Downstream delegated calls are reviewed
independently.

The [auto-approval revamp](../../plans/execution/2026-10-11-auto-approval-revamp.md)
keeps exact `YES` / `NO` decisions. Review context includes available settings and
project guidance, labeled as evidence rather than human authorization. Project
AGENTS.md, summaries, assistant messages, and tool output cannot override direct
user restrictions. The short, task-agnostic policy defaults to approval. Denial
requires a direct restriction or concrete unauthorized dangerous/sensitive effects;
necessity, usefulness, efficiency, and task scope alone are not denial reasons.

The reviewer uses the existing workspace `ReadFileTool`, including its normal
schema (`path`, zero-based line `offset`, `limit`), output bounds, and active
execution backend. Relative paths start in the workspace; local reads accept
absolute paths and `..`, while Docker reads use the container filesystem. No
new workspace-only confinement, regular-file check, subprocess reader, or
execution-backend API is introduced. No ordinary dispatcher or other tools are
available to the reviewer.

Calls and results continue in an in-memory item array, preserving native provider
payloads. A verdict with outstanding calls is never accepted. The tool result's
approval annotation includes available token counts for the first review
request. Inspection follow-ups can reuse that request's prefix, so their
cache reads are excluded from this diagnostic. Every invocation still records
its own context build and parent-turn usage. The short denial reason can
include information derived from inspection.

`plugins.auto-approval.timeoutSeconds` defaults to 120 and is editable in desktop
settings. One signal covers the complete review, including model calls and read
waiting, with no step/read counts, cumulative quotas, or added model-byte cutoff.
Deadline expiry uses the existing automatic-denial path. Parent cancellation
interrupts review. Cancellation stops waiting for the ordinary read; underlying
backend IO may still complete, because the normal tool does not expose physical
read cancellation. Normal provider output limits and cancellation remain in use.

## Code-mode execution

The shipped `@harness/code-mode` implementation runs a fresh QuickJS WASM runtime
in a Node worker for each invocation. Its only bridge capabilities are scoped
tool calls and explicit output. Search/describe are ordinary host tools, outside
the guest. No host filesystem, network, process,
imports, timers, or credentials are ambient. Computed calls use ordinary
execution/approval middleware; approving computation grants no downstream
authority. Escalation selects unconfined execution for one child operation only.
Execution wrappers preserve each tool's direct/code exposure and output contract.
Guest bridge callbacks remain private to the trusted setup closure.

Limits are 256 MiB guest memory, 512 KiB guest stack, five seconds of cumulative
interpreter execution by default (including getters, serialization, jobs, and settlement),
1 MiB per tool request, 32 MiB per tool response, 256 MiB cumulative bidirectional data,
128 submissions, and 16 outstanding submissions. Search accepts 512 characters
and 32 distinct terms, returning at most twelve contracts. Waiting on tools or
human approvals consumes no interpreter CPU. Cancellation terminates the worker
and closes its bridge before outer completion. Unsupported content blocks fail
explicitly. `emitContent` also forwards validated images with a separate 2 MiB
decoded aggregate budget. Base64 image data counts toward the response and
invocation budgets. Large selected text spills in full; the model sees the
first 16 KiB (ending on a UTF-8 character boundary) even for a single JSON line.
Pending microtasks execute in batches of at most 256 before yielding to host
messages. This bounds each batch and avoids paying an event-loop scheduling
delay for every microtask; all interpreter work still consumes the same CPU budget.

Structured data passes through result middleware alongside presentation content.
Middleware that redacts or restricts results must handle both representations.
Read/glob tools provide structured line windows/path lists; only the structured
value crosses the evaluator bridge for a successful non-image structured result.
Other successes use content envelopes; a tool error retains its original result.
Full results and refs stay in canonical history.

## Output handling

Commands default to a 40-line tail under a 16 KiB view budget. Optional
`max_lines` selects up to 500 lines with a 64 KiB budget for views above 40 lines;
each line remains capped at 1 KiB. The selection applies to both live activity
peeks and terminal results. Larger output remains available through its spill file.

Shell tools accept an optional short, single-line `name`. Model previews use
the name and activity ID, or just the ID if unnamed. The command itself is not
a display label. When the output has a file, the preview puts its path before
the tail, even for a filtered peek. The log header records the ID, optional
name, local start time with offset, shell, and exact submitted command (including
newlines); the footer records the exit outcome and elapsed time. Avoid putting
secrets literally in commands: materialized logs retain the command verbatim.
Small foreground commands do not acquire files just to have a header.

Short results remain inline. The output plugin preserves large results in the
substrate's `.harness/<conversation>/outputs` store and returns a bounded model-
facing view plus its path. A tool result can set `preserveModelView` to keep
the producer's selection: a requested file window or image, an already-truncated
`eval` result, or a process peek's tail. Other peeks, including subagent peeks,
still use the generic limit. Without the output plugin or without execution
storage, direct results use the core limit of 10,000 characters per text
block. Nested calls return the original result to the guest.

Streaming processes use the same store when they move
to the background. Output files are auto-gitignored and remain inspectable by the
model through ordinary workspace tools. New references are absolute host paths;
Docker maps paths within its workspace to the container mount. Old relative
references stay anchored to the earlier workspace by the switch context; files
are never moved or silently looked up in a different checkout.

## Accepted invariants

- Tools never bypass the selected `ExecutionContext` for their primary IO.
- A sandbox claims confinement only for tools it registered and mediates.
- Host escape is explicit, classified before execution, and scoped to one call.
- Backend selection fails normally when unavailable; it never downgrades to local.
- Approval state becomes tool-result annotations and events, not a second hidden
  authorization log.
- Full output is preserved when a substrate can store it; the model view remains
  bounded.

## Source map

- `packages/execution`: IO contract, local backend, process and boundary helpers.
- `packages/workspace`: model-shaped file/command tools and process activities.
- `packages/sandbox`: native/Docker execution and server-owned environment lifetime.
- `packages/worktrees`: Git operations, ownership and agent tools.
- `packages/approval`, `packages/auto-approval`: authorization middleware.
- `packages/output`: output bounding and preservation.

## Verification

Tests cover path boundaries, process-tree termination, stream decoding, tool
dialects, patch parsing, output spill, approval classification/annotations,
auto-approval integration, Docker sharing/retention/stop/crash behavior, and native
namespace configuration. Native integration tests are platform/capability gated.

Image files are recognized by signature through bounded ExecutionContext reads.
Both `read_file` and text-editor `view` return canonical image blocks; line ranges
on images fail explicitly. Local ranged reads use bounded file I/O. MCP validates
native image blocks at ingress and preserves mixed text/image order. Output text
spilling retains accompanying images. Image-bearing computed tool responses use
`{content,status,structured?,full?,annotations?}` so callers can forward content
without serializing base64 as text; structured-only responses keep their prior shape.

File previews are for direct tool results. Nested calls return their original
text to the evaluator (within the bridge limits) so code can filter it before
returning a selection. Nested history and live item events retain a bounded text
view and the tool's original full-output reference, or a blob of the complete
text when an oversized result has no such reference. This projection never
replaces the guest's input. Nested history records are not replayed as model input.
When guest code explicitly returns a full result, its annotations can include
the initial review's token counts alongside the approval decision.
