# Harness

A local-first, model/provider-agnostic coding-agent harness. It combines a
durable conversation core with Harness-owned tools, sandboxed execution,
approvals, project instructions, compaction, background activities, and
subagents through a typed plugin surface.

See `PLAN.md` for product direction and current subsystem status.

## Install

Download the desktop installer from [the latest release](https://github.com/usatiuk/harness/releases/latest).
For the Linux x64 CLI:

```sh
mkdir -p ~/.local/bin
curl -fL https://github.com/usatiuk/harness/releases/latest/download/harness-linux-x64 -o ~/.local/bin/harness
chmod +x ~/.local/bin/harness
```

Linux ARM64 glibc uses `harness-linux-arm64` (from 0.9.0) at the same
latest-release URL. Keep `~/.local/bin` on PATH. Apple Silicon macOS uses `harness-macos-arm64`
at the same latest-release URL; Windows uses
`harness-windows-x64.exe`. Install the Windows executable as `harness.exe` in a
directory on PATH. System Node is unnecessary. `harness update` replaces the CLI
with a newer published version, including its native launcher.
New releases target Windows x64, Linux x64/ARM64 glibc and Apple Silicon macOS.
Intel macOS release builds are discontinued.

**0.9.0 upgrade notice:** The release-signing key was rotated. Install 0.9.0 or
later manually from GitHub Releases if upgrading from an older trust root; those
installations cannot authenticate the automatic update. Do not disable signature verification.
Subsequent updates use the new signing key.

Prior attempts (reference only, not tracked here) live under `old/`.

## Development

Source development uses ordinary Node/npm (Node 26 in `.nvmrc`) and requires
Rust 1.90 or newer for the native binding. The
monorepo uses npm workspaces; cross-package
imports resolve to TypeScript **source** in dev via the `development` export
condition. No TypeScript compilation step is needed to run or test.
`npm ci` builds the native binding. `npm run desktop:dev` rebuilds it before
launching Tauri, restores a missing addon and leaves identical builds in place.
Changed builds publish a fresh file atomically. Windows locks loaded modules,
so stop source clients, servers and tests using the addon before replacing it.
Installed apps use their own immutable copies.

After a protocol version change, restart any running source server and the
clients that connect to it. A server left running from an earlier checkout
can reject initialization even when the desktop has rebuilt successfully.

Use the same Node major version for dependency installation and development.
Run `npm ci` after switching majors to refresh native dependencies.

```sh
npm ci               # install dependencies and build the native binding
npm run dev          # run the CLI from source (tsx --conditions=development)
npm run desktop:dev  # Tauri desktop development
npm run desktop:build # development desktop build and installer
npm test             # vitest
npm run typecheck    # tsc --noEmit
npm run lint         # eslint
npm run format       # prettier --write
npm run check        # typecheck + lint + format:check + test (also runs in CI)
```

## Personal and project instructions

Put personal rules in `$HARNESS_HOME/AGENTS.md` (normally
`~/.harness/AGENTS.md`). The executing server loads this file for main agents and
subagents, including conversations without a workspace, before applicable project
`AGENTS.md` files. It supplements role prompts rather than replacing them.
SSH/WSL servers use their own Harness home; client files are not uploaded.
Edit the selected host’s file in Settings → Instructions, or with a text editor.
Saving writes that file, not a second instructions setting. Instruction files are
snapshotted for the loaded runtime; new or reloaded conversations pick up edits.
Symlinked instruction files are not followed.

## Client/server modes

The desktop client uses Tauri 2, React, React Router data routes, Radix Primitives,
Tailwind v4, and Lucide. Shared typed controls use neutral surfaces, shallow
button bases, customizable pastel accents, and light/dark/system appearance.
The sidebar uses native Mica on supported Windows 11 versions and AppKit Sidebar
material on macOS, with solid themed surfaces elsewhere. A shared Terminal-branded
header uses library-managed Windows controls and native macOS traffic lights;
Linux retains its native frame. Dialogs dim the shared header and content together.
The same theme choice applies to content and window
chrome, including startup; custom accents remain independent.
It shows one selected conversation with live status for other open conversations,
streaming history, approvals, tool output and edit diffs. An icon-only right-sidebar
control opens Changes and Subagents tabs: scroll continuously through Git diffs,
jump from the changed-file tree, or inspect a live read-only subagent transcript.
The conversation tree stays rooted at the main parent. New conversations save a
first-message excerpt and receive one model-generated title in the background.
Naming defaults to the conversation model; select another in Settings → Defaults.
Conversations keep independent turns and drafts while you navigate. Settings provide provider
sign-in, per-provider web search, model and sandbox defaults, approval policy,
auto-approver enablement, reviewer and naming model/preset, and light/dark appearance.
Leave the reviewer model unset
to use each conversation's current model.
Native web search is enabled by default for supported direct providers. Change
it in Settings → Providers and restart the server to apply it; explicit
`providers.<id>.config.webSearch: false` settings remain disabled.
Model/preset and sandbox controls open from compact composer chips. Enter sends;
Shift+Enter inserts a newline; composer settings can swap those two. While working,
Steer is the default and Ctrl/Cmd+Enter queues. One primary button shows Send when
idle, Stop when working with an empty draft, and Steer when working with text.
With pending input, Stop is labeled Interrupt: it interrupts the current turn and
pending messages run next. Escape in the message box interrupts while
retaining the draft.
Web-search hints and background messages appear inside Working alongside tools
and thinking. Pending background input collapses into an expandable message count;
your queued messages keep their text. Delivery behavior is unchanged.
Transient model failures (rate limits, overload, network drops) retry
automatically — five attempts by default, with capped exponential backoff and the
provider's requested wait honored — and are configurable in Settings. Progress
appears inside Working ("Retrying — attempt 2 of 5 after rate limit, waiting
12s") for conversation and compaction calls; title naming and auto-approval
review retries stay quiet. Recognized deterministic failures (invalid requests,
machine-identifiable exhausted billing) surface immediately without retry.
The context ring opens reported request accounting. Optional last-turn token
counts and request throughput share the current-status row above the floating
composer. A full-height conversation scrollbar supports reading earlier output;
three dots return to latest while working. Appearance and composer
preferences stay on the client, across hosts and restarts.

Windows desktop development requires Rust, Visual Studio C++ build tools, and
WebView2. `desktop:build` carries the complete development server payload;
native bootstrap downloads the pinned Node distribution into the shared cache.
The release build entry uses on-demand verified server and Node payloads without
requiring system Node. Installers are published; installation and update qualification remain in progress
under the [release plan](docs/plans/cross-cutting/2026-10-10-release-installation-updates.md).
Release desktops expose an explicit update check and install/restart action in
Settings → Application. Source and development builds update by rebuilding.
Installed CLIs update with `harness update`: it verifies one signed latest release,
prepares that release's CLI and Node, and replaces the native launcher for the next
invocation. It only accepts a release newer than the running CLI and leaves the
server running. Windows keeps one
`harness.exe.previous` beside the installation until the next update; close older
CLI processes before updating again. Manual CLI uninstall removes those two files
and retains the shared home/data/cache.
Completed hosted checks verify signed CLI updates on the three release targets and Windows desktop
update installation/restart. macOS/Linux desktop updater execution remains unqualified.
Source and release downloads share the public `usatiuk/harness` repository.
Installed launchers expose `harness cache prune` to preview cached downloads and
`harness cache prune --apply` to remove them. Stop installed CLI, desktop and server
processes first; cleanup refuses while any consumer is running. Conversations,
settings, credentials and the saved server selection remain. The next launch
downloads missing payloads again, so it requires internet after pruning.
Pruned development server builds need redeployment from their source checkout.
Docker remains
an external requirement for devcontainers, and execution tools use the host's
installed shell/programs. Hosted release packaging passes on Windows x64,
Linux x64 (Ubuntu 22.04), macOS x64 and macOS arm64. Native desktop interaction
qualification targets Windows. Published SSH deployment and upgrades pass;
published WSL2 deployment remains unverified.

Desktop and TUI attach to the same background server for each execution
environment and OS account. Switching hosts keeps existing connections open.
Installed clients prepare the newer of their required server release and the
saved selection on connect. They reuse newer owners and never downgrade. An older
idle server is replaced automatically; active turns or background work leave it
running and show a warning to finish/stop the work and reconnect. No separate server
update action is needed.

**By default the last disconnect shuts down the server and interrupts running
work.** This includes quitting the desktop or TUI, a crash, manual Disconnect,
or a lost SSH or WSL connection once the host detects it. The desktop closes
without waiting for servers to finish. Reopening starts a fresh server unless
another client stayed connected or keep-alive is on.

To leave work running without clients, select the host and enable **Keep this
server running after the last client disconnects** in Settings → Application.
This sets `desktop.keepServerRunning` in that host's `$HARNESS_HOME/settings.json`
for all its clients. Explicit Stop/Restart still interrupts work. Provider credential changes require an
explicit server restart. There is no tray or login autostart.
The exclusive database lock protects the server in its normal `~/.harness`
directory. Connections do not select alternative homes or profiles.

Both clients initially show Local. Desktop has a host switcher above conversations
and an agent command center for adding WSL/SSH routes and managing servers.
TUI opens its command center with Ctrl+G or `/hosts`; `--host` selects a saved route
and `--ssh` adds/selects a destination. Switching hosts leaves other hosts running.
SSH uses non-interactive OpenSSH authentication and host verification; configure
custom ports, keys and aliases in `.ssh/config`. WSL discovers installed distros.
The TUI uses the public bidirectional JSON-RPC protocol:

```sh
harness --connect-stdio
harness --ssh user@host --cwd /remote/project
harness resume --ssh user@host
harness --host saved-host-id
```

`harness server --background` starts the shared server and disconnects; enable
keep-alive first to run it without clients. `harness server --bridge`
ensures it is ready and attaches stdin/stdout. Bridge EOF is a disconnect.
The launchers reuse this owner. New Harness homes are user-private;
background connections reject existing homes writable by other OS users.
`harness server --stdio` remains an isolated connection-owned entry point. It emits only NDJSON
protocol frames on stdout and diagnostics on stderr. The server owns its host's
store, settings, credentials, workspace, execution, activities, approvals, and
subagents; the SSH destination is therefore a trusted account boundary, not an
unauthenticated service. See the [client protocol](docs/protocol/client.md) and
[generated JSON Schema](docs/protocol/client.schema.json).

The controlling machine's `client.json` sits alongside global settings and stores
host routes and client preferences. Provider/model/tool settings
and credentials remain on the selected server. Remote deployment supports Linux
x64 glibc. SSH/WSL transfers a small verified bootstrap; the target downloads its server
and shared pinned Node runtime on demand. It needs internet for first installation,
but no installed Node, npm or compiler.
Released clients use signed release artifacts. Development uses a Linux payload
built with `npm run prepare:remote`; set `HARNESS_DEVELOPMENT_REMOTE_PAYLOAD` to
its output directory on the controlling machine. Upload stages code; restart
activates a rebuilt source payload. Existing released server selections are
preserved. Local offers browser
and device-code ChatGPT sign-in; WSL/SSH use device codes. Qualification evidence
is recorded in
[the release plan](docs/plans/cross-cutting/2026-10-10-release-installation-updates.md).

Repository guidance lives in `AGENTS.md`. See `docs/README.md` for the roles of
subsystem architecture, roadmaps, decisions, research, delivery plans, testing
guidance, and deferred-work records.

Public installation and updates are documented in the
[release delivery plan](docs/plans/cross-cutting/2026-10-10-release-installation-updates.md).
`npm run release:payloads` builds separate CLI/server payloads. Source development
uses this checkout's `.harness-dev/source` home by default, keeping data and settings
separate from ordinary app use. A manual GitHub workflow bumps the version,
builds the platform artifacts, signs them and creates a draft release.
If a run pushed the tag but failed before creating the draft, dispatch
`Release` from main with `rebuild` to build the current version from its
existing tag without bumping it again.
The [v0.1.5 release](https://github.com/usatiuk/harness/releases/tag/v0.1.5) contains
Windows x64, Linux x64 glibc and Apple Silicon macOS CLI/server payloads,
installers and verified update signatures. Hosted v0.1.3 → v0.1.5 checks qualify CLI
updates, Windows desktop update/restart and SSH deployment; published WSL2 and
macOS/Linux desktop updater execution remain unqualified. License collection
and custom publication tooling are removed.

On Windows, local command execution is exposed to models as `powershell`; Linux,
macOS, and Linux dev containers expose `bash`. Windows sign-in uses DPAPI-encrypted
credentials; plaintext file storage is intentionally unsupported. Tool allowlists
that target both local Windows and dev-container sessions should include both
`powershell` and `bash`.

### Named provider connections

Add connections to the machine-global `settings.json` under your Harness home:

```json
{
  "version": 1,
  "providers": {
    "work": {
      "type": "litellm",
      "label": "Work gateway",
      "config": {
        "baseUrl": "https://llm.example.com/team",
        "apiKey": { "stored": true },
        "models": {
          "coding": { "transport": "openai-responses", "preferredEditTool": "patch" },
          "claude": { "transport": "anthropic-messages", "requestMaxOutputTokens": 8192 }
        }
      }
    },
    "personal": {
      "type": "openai-api",
      "label": "Personal OpenAI",
      "config": { "apiKey": { "env": "PERSONAL_OPENAI_KEY" } }
    },
    "subscription": { "type": "openai-codex", "config": {} }
  },
  "model": { "provider": "work", "model": "coding" }
}
```

Every connection accepts `config.models.<model-id>` entries to add models or
override catalog metadata. Shared optional fields are `label`, `supportsImages`,
`contextWindow`, `maxInputTokens`, `maxOutputTokens`, `reasoning`,
`preferredEditTool` (`patch` or `replace`), and `customToolInput`:

```json
{
  "models": {
    "my-model": {
      "contextWindow": 200000,
      "maxOutputTokens": 32000,
      "preferredEditTool": "patch",
      "customToolInput": { "supported": true, "grammars": ["lark"] }
    }
  }
}
```

Configured fields win over discovered or maintained metadata. New models retain
unknown limits unless configured. Custom input defaults to JSON and editing to
replacement for unknown endpoints/models. Known direct OpenAI models use plaintext
with Lark/regex and patches; known Codex models use Lark and patches. OpenCode Go
uses plaintext with Lark/regex for its known GPT entries on Responses, and JSON
for other entries. Known GPT entries prefer patches. JSON-only adapters
reject enabled custom input; choosing patches works with either encoding. New
OpenCode Go IDs also require `transport` (`chat`, `responses`, or `messages`).
Generation controls remain provider-owned: OpenAI/Codex accept `presets` (effort
names) and `defaultPreset`; Anthropic also accepts native `thinking`. Go accepts
its native preset controls plus `defaultPreset`; Mistral accepts `temperature` and
uses configured `reasoning.effortLevels` as its offered effort choices. Compatible
providers and LiteLLM retain their existing richer preset maps. Gemini adds no new
generation controls. An explicit replacement preset list clears an inherited
default when that choice is no longer offered; explicitly invalid defaults fail.

Codex uses a built-in model list without startup catalog requests. To add a model,
add this connection entry under `providers` in global settings, replacing the
placeholder with its actual ID:

```json
{
  "openai-codex": {
    "type": "openai-codex",
    "config": { "models": { "your-model-id": {} } }
  }
}
```

The same `models` map can override built-in metadata or configure the new model's
limits, tool-input support, editing preference, `presets` and `defaultPreset`.
Restart the server after changing settings. Unknown limits and effort controls
remain unset unless configured.

Built-in types are `openai-api`, `anthropic-api`, `gemini-api`, `opencode-go`,
`openai-codex`, `mistral-api`, and `mistral-vibe`; default connections use IDs
`openai`, `anthropic`, `opencode-go`, `openai-codex`, `mistral-api`, and
`mistral-vibe`. Each named connection has
isolated credentials. Sign in through desktop Settings or
`harness auth login --provider work`. Additional named sign-ins preserve the
global model selection. Labels are editable; instance IDs identify saved
selections and credential slots.

OpenAI Chat/Responses connections normally use the conversation ID as
`prompt_cache_key`. Codex uses the root conversation ID for both `prompt_cache_key`
and `session-id`, and the current conversation ID for `thread-id`.
Compatible connections may also set
`config.sessionIdHeader: "x-session-id"` for gateways such as OpenRouter; Harness
fills its value per request. Go, Mistral, and LiteLLM use their native session
header names through the same helper. See [conversation routing](docs/subsystems/models/README.md#conversation-routing).

OpenAI API, Codex OAuth, Anthropic, Gemini and Mistral API/Vibe connections accept
`"webSearch": true` in their provider config; the default is false. Search runs
inside the provider request. Clients show simple activity hints and unchanged
assistant Markdown, with exposed reasoning and assistant phases kept separate.
Harness owns local tool execution and conversation history; provider metadata
preserves required finalized native context. Tool declarations follow provider
configuration; `toolChoice` is forwarded to the native API for provider behavior.

API-key configuration defaults to secure storage. An `{env: "VARIABLE"}` source
uses only that variable; `{env: "VARIABLE", stored: true}` gives the environment
precedence over storage. OAuth instances own independent sessions and refresh
tokens. Every connection, including the defaults, uses instance-scoped slots in
the machine secret backend. This pre-release format has no migration: older
stored credentials require signing in again.

Mistral API and Vibe use API-key sign-in through the same settings/auth controls.
The default instances read `MISTRAL_API_KEY` and `MISTRAL_VIBE_API_KEY`
respectively, with secure storage as a fallback. Additional named instances use
secure storage unless you select an explicit environment source. Both stream
through stateless `https://api.mistral.ai/v1/responses` with local function tools.
API discovery uses
`/v1/models` and Vibe discovery uses `/v1/model-catalog?surface=vibe-code`.
Discovery runs at server boot. The experimental Vibe catalog surface does not
establish subscription eligibility or billing behavior. Available context limits
and verified Vibe reasoning controls come from the catalog; unadvertised output
limits remain unknown unless configured, and unadvertised prices remain unknown.

Mistral API/Vibe connections also accept `config.models` to declare missing model
IDs or override discovered labels and capacity. For example, inside a
`mistral-vibe` connection's config:

```json
{
  "apiKey": { "env": "MISTRAL_VIBE_API_KEY", "stored": true },
  "models": {
    "your-exact-model-id": {
      "label": "My model",
      "contextWindow": 262144,
      "maxOutputTokens": 8192
    }
  }
}
```

The ID and limits above are illustrative; use the exact upstream ID and verified
limits for your model. Every metadata field is optional; `{}` declares an ID with
unknown capacity. Explicit fields win for that exact ID, without changing its
aliases or discovered reasoning presets. Configured models remain selectable if
catalog discovery fails, with the failure shown in provider status; credentials
are still required and generation errors remain visible. Manual-only entries use
the existing native Mistral transport and expose no reasoning presets. Both
capacity limits support automatic compaction; an explicit threshold works even
without capacity metadata. These describe model limits, not a generation preset. Restart the server after editing connection config.

Every model call has the calling conversation's stable identity, including
subagents, compaction and auto-approval. OpenCode Go sends it as
`x-opencode-session` on all three transports; Mistral sends it as `x-affinity`.
Each child keeps its own identity. Retries and resume retain the conversation ID,
and both providers identify Harness with `User-Agent: Harness/<product version>`.

Compatible types are `openai-responses-compatible`,
`openai-completions-compatible`, and `anthropic-compatible`. They accept the same
secure key references and may supply a literal key for a local compatible
server. All connections use `providers.<id>`; `customProviders` is rejected.

LiteLLM refreshes its model catalog at server boot. `baseUrl` is the gateway root,
including any reverse proxy prefix. Models use exact gateway aliases; optional
entries override discovery or declare hidden aliases. Other models default to
Chat Completions and neutral file tools. Discovery failures appear in provider
status and preserve your saved selection. Configuration and credential changes
take effect after an explicit server restart.

The catalog carries explicit context, input/output limits, reasoning support,
thinking modes, advertised effort levels/defaults, and configured gateway prices.
The pickers show available limits and reasoning support. Unknown or conflicting
metadata stays unknown; LiteLLM's legacy `max_tokens` does not establish a context
window. Informational reasoning support does not invent generation presets.

Harness uses a 128,000-token output ceiling for agent calls and compaction when
the model advertises a higher maximum and the transport supports request caps.
Models with smaller limits or unknown output capacity keep their request defaults.
Set `outputTokenCeiling` to another positive integer in global `settings.json`
and restart the server to change the ceiling.

### Execution backends

The `sandbox` plugin selects one execution backend per loaded conversation:

- `none` runs workspace tools directly on the host without a sandbox.
- `native` runs shell and file tools with MXC on supported Linux, WSL, macOS, and Windows hosts.
  Host files are read-only outside the writable workspace, shared temp directory, and linked Git
  metadata. Workspace writes and outbound network access are independently configurable.
- `docker` runs execution-backed tools in the workspace's dev container.

When no backend is configured, the server selects `native` on hosts with MXC
process sandbox support. Linux also checks the default network policy. Other
hosts default to `none`. Explicit choices take precedence. Saved
`local` values are accepted as the old name for `none`; new settings/API values
use `none`, and reading old settings does not rewrite them. `TMPDIR`, `TMP`, and
`TEMP` point to the same writable directory for commands on that server. See the
[native sandbox prerequisites](docs/subsystems/execution/README.md#native-sandbox-prerequisites).

The global setting (also configurable with `/sandbox`) is:

```json
{
  "plugins": {
    "sandbox": {
      "backend": "native",
      "native": { "workspaceWrite": true, "network": true },
      "docker": {
        "configPath": ".devcontainer/devcontainer.json"
      }
    }
  }
}
```

Sandbox configuration changes are saved globally and in the current conversation override, then
Harness reloads that conversation so backend, workspace-write, and network changes apply
immediately. A running foreground turn must finish or be interrupted first; live background work is
confirmed and stopped by the reload. An unavailable native sandbox reports its
setup or launch error. `/reload` performs the same clean reactivation without changing settings.

The headless service supports independent concurrent conversations; the TUI
continues to show one conversation. Model/preset choices are pinned at creation,
while an explicit selection also sets the global default for new conversations.
Docker conversations using the same project/devcontainer recipe share an
environment. Closing a conversation releases its own work while the environment
stays alive. Stop retains containers and state; reopening starts them. Server exit
stops owned containers, including Compose sidecars. A guardian also stops them if
the server is killed. Remove discards containers/networks and retains volumes.
Shared stop/rebuild warns affected conversations and proceeds.

New conversations can start in a Git worktree; the branch control beside the title
refreshes from Git when opened, reflecting external branch renames. Generated
branches use readable names such as `harness/quiet-otter`, with numeric suffixes
for collisions. Agents can supply an explicit `branch` with `worktree_switch`
and `kind: "new"`; desktop and CLI creation keep automatic naming. The control
switches idle conversations between worktrees and their original checkout. No dirty
files or history are copied. Worktree conversations stay under their original project
in the sidebar. The picker keeps the current checkout visible, shows five recent
linked worktrees, and offers Show all for older entries, with Original/New actions
separate. Settings → Worktrees lists managed checkouts and Docker
environments. Deleting a checkout retains its branch/history and requires explicit
confirmation to discard dirty files. The global worktree directory lives in Settings
→ Defaults (`plugins.worktrees.directory`); unset uses `~/.harness/worktrees` on the
selected server. TUI offers `--worktree`, `/worktree` and `/docker` commands and the
same directory in selected-host Settings. Agent tools switch only at the user's
request and apply after the current tool batch. See the
[execution architecture](docs/subsystems/execution/README.md#worktrees-and-workspace-switching)
for lifecycle and recovery details.

Routine native calls run inside MXC without approval. Harness-executed function tools can
opt into explicit host escape with `executionFunctionTool`; their schema then exposes
`sandbox_permissions: "require_escalated"` plus a required `justification`. The existing approval
middleware classifies that call as outside the workspace before execution. After approval, only
that tool invocation receives the host execution context. The Harness-owned Anthropic editor and
the OpenAI-style freeform `apply_patch` tool implement the same behavior in their own wire formats.
Native web search is the only provider-owned tool enabled by the shipped
composition. File and command execution remains controlled by Harness.

### MCP servers and tool permissions

Desktop **Settings → MCP** and the TUI's **Ctrl+G → MCP settings** edit the selected
Harness host's global `plugins.mcp` configuration. Add local stdio processes or
hosted Streamable HTTP endpoints, then use **Test** to connect and discover tools
without executing one. Restart that host to activate saved configuration or
manually replaced credentials. MCP executes on the Harness host; its process and
network access are separate from conversation sandbox settings.

Environment variables and HTTP headers have explicit sources: plaintext literals,
host environment references, or stored credential slots. Bearer tokens and OAuth
client secrets use environment references or stored slots. Credentials use the
existing host credential backend and separate masked replace/delete controls;
settings contain references, and read responses contain presence/status only.
Stored slots are scoped to a server and bound to its configured endpoint or
stdio command. Changing that target requires re-entering credentials.

HTTP OAuth supports discovery, authorization code with PKCE, pre-registered
clients, supplied HTTPS Client ID Metadata Document URLs, DCR, and refresh.
Start sign-in explicitly in settings. The host owns the loopback callback and
token exchange; remote/headless clients can paste the full redirected URL.
Sign-in belongs to the initiating client connection and is cancelled on detach.
Tokens and registered client records remain on the host and survive restart.
Startup, Test, and tool calls never initiate interactive sign-in.

Permission choices are `allow`, `ask`, `ask-human`, and `deny`. Ask follows the
existing auto-review settings; Ask human always requests a human decision.
MCP resolves global MCP defaults, server defaults, then exact raw tool-name rules.
Read-only declarations default to Allow; other, unknown, or contradictory behavior
defaults to Ask. Enabling a server accepts its behavior declarations under these
defaults; configure overrides when appropriate. MCP calls use the ordinary
permission path through `eval`. Tool names are `mcp_<serverId>_<rawToolName>`;
discover them with `tool_search` or inspect them with `tool_describe`.
Existing explicit allowlists using the former hashed names must be updated to the
new names; scopes are never broadened automatically.

`plugins.approval.humanApprovalTimeoutSeconds` defaults to 900 and accepts a positive
duration up to 2,147,483 seconds. Desktop **Settings → Defaults** and TUI **Host
defaults** expose this shared approval setting. A human prompt waits within the
active call; expiry denies it, removes the prompt, and lets the agent continue.
There is no later execution of an expired call.

### Code mode and tool discovery

Set `"tools": {"mode": "hybrid"}` or `"code-only"` in settings or conversation
overrides; `hybrid` is the default. Legacy `direct` settings and conversation
overrides load as `hybrid`. Desktop creation also offers a Tool interface
selector. `tool_search` and `tool_describe` are ordinary, immediately available
tools in both modes. Hybrid directly declares all Harness tools and `eval`;
deferred tools, including all MCP tools, run through `eval`. Both modes offer a direct `wait` within the tool allowlist. It pauses once after all calls in a batch finish and resumes for steering, background completion, subagent messages, or timeout. Saved tool allowlists (including existing forks) and explicit approval overrides that name `activity_wait` need to name `wait` for the replacement. Code-only runs ordinary capabilities through `eval`, which accepts an async
JavaScript function body:

```javascript
const { paths } = await tools.call("glob", { pattern: "src/*.ts" });
return await Promise.all(
  paths.map(async (path) => ({
    path,
    first: (await tools.call("read_file", { path })).text.slice(0, 100),
  })),
);
```

Deferred tool names are listed upfront in eval instructions by default, within the
conversation's tool scope. Use `tool_describe` to inspect arguments, then call
through eval. Disable the list with `"tools": {"showNames": false}` in global
settings, **Settings → Defaults → Show deferred tool names**, or TUI Host defaults
(`showToolNames`). This global choice applies to new or reloaded conversations;
project, profile and conversation settings cannot override it.

Call `tool_search` with `{queries: ["read file"]}` to discover definitions, including
descriptions and input/output schemas. Search excludes tools already declared or
discovered in the current context; compaction resets discovery tracking. Call
`tool_describe` with `{name: "read_file"}` for an explicit current definition,
including the output schema omitted by ordinary input declarations. The JavaScript
environment exposes only `tools.call`. Plugins declare direct/code
exposure independently of permission: ordinary tools default to both, deferred
tools use `{direct: false, code: true}`, and entry points can be direct-only.
Discovery never makes a deferred tool directly callable. Responses contain
complete definitions under a 64-KiB limit; oversized definitions are reported
without being marked discovered.
Tool allowlists, approvals, execution backends, activities, and subagent scopes
still govern each computed operation. Children inherit the parent's tool mode.

Calls return structured JSON when supplied, otherwise a content/status envelope;
custom tools accept raw strings. Errors and denials throw with `error.result`.
JavaScript controls child-call order: sequential `await` orders operations;
concurrent submissions such as `Promise.all` overlap, including foreground commands.
Adjacent direct shell commands, `read_file`, `glob`, and `wait` calls can overlap. Other
direct calls run exclusively in batch order. A scheduled wait starts after the batch finishes.
Only explicit `emit`, `emitContent`, and the returned JSON reach the
main agent. Nested calls return their data to JavaScript before file previews are
applied; large text returned by eval uses the ordinary output preview and file.
Nested calls remain visible in history. Auto-approval sees the five most
recent other nested calls in the current window and their approval decisions. Completed
effects and emitted output survive later failures; scripts never replay or roll
back automatically. Each invocation uses a fresh bounded QuickJS worker without
ambient filesystem, network, imports, process, or credentials. Await all work;
ending the body cancels outstanding calls. Ordinary background activities retain
their own lifecycle and must be explicitly waited on when completion is needed.

### Project instructions

The standalone `agents` plugin loads hierarchical `AGENTS.md` guidance for every conversation,
including subagents. At session load it snapshots files from the host filesystem root through the
conversation cwd into the cache-stable instruction prefix, ordered broadest to most specific.
Because outside-workspace instruction reads share the approval boundary, compositions register
`approval` before `agents`; the plugin host rejects the unsafe reverse order.

When a Harness-owned structured file tool accesses a deeper or approved outside-cwd path, the
plugin appends newly applicable `AGENTS.md` files as keyed context items after the tool-call batch's
results.
Those keys deduplicate within the active context and follow the conversation branch automatically:
rewind restores the selected branch's loaded set, while compaction drops older nested markers so a
later file access reloads current instructions. V1 does not parse shell commands, watch files for
changes, or discover container-only instruction trees.

Harness's own `.harness` output persistence is trusted internal IO. Large or
background command output may update `.harness` even when `workspaceWrite` is
disabled. MXC enforces the native filesystem policy during built-in file writes
and removals.

### Layout

Packages under `packages/*`, layered one-directionally:
`protocol → store → core → service → server`, with CLI and desktop clients over
the public client boundary. Tools and model providers are plugin contributions
wired in at the `server` composition root. Providers declare
which file-tool dialect a model expects; `workspace` owns and executes every concrete file tool,
while `agents` independently supplies hierarchical project instructions around those calls.

## Optional learning feedback

The source checkout includes `@harness/feedback`. In Settings → Feedback, enter
your MAI endpoint and token, then enable it. The token goes into Harness’s normal
credential store, scoped to the endpoint; it is never saved in settings JSON.
Thumbs up/down sit beside Copy on completed assistant messages. Optional comments
create feedback cases; votes do not start training or switch models. Delivery is
durable and retries when MAI becomes available.

See [feedback integration](docs/subsystems/feedback/README.md) and the sibling
[MAI setup](../mai/README.md) for the separate review/training web app.

### Agent questions

The `ask_questions` tool posts a batch of questions and returns immediately. The
agent can continue independent work or end its turn until you answer. Desktop
shows one question at a time beside the composer, with Back/Next navigation.
Hide questions collapses the form without dismissing it or losing entered answers;
Show questions restores it. Skip leaves an individual question unanswered while
allowing the remaining batch to be submitted. The TUI opens pending requests with
`/questions`; Ctrl+S skips the current question.
Choose an option, select several when offered, write a comment without selecting
anything, or add a comment to your selection. Submit the batch or explicitly
dismiss it. Closing the panel leaves it pending.

Questions belong to their conversation and survive stopping a turn, disconnecting
a client, and restarting the server. Reconnecting restores pending questions;
accepted answers are delivered once as conversation input. After a server restart,
open a child conversation to restore questions owned by that child.

### Image input

Use the paperclip beside the model control, paste copied image files/screenshots,
or drop PNG, JPEG, GIF or WebP images into the desktop chat. Dropping folders
or other files adds their local paths as editable text instead of attaching
their contents. Pasting copied files does the same when the system exposes
local file URIs. Check those paths before sending to a remote host.
Formatted text pastes as plain text when available. Images may
be sent alone or with text, and stay inline in the conversation log. Click a
message or tool-result preview to open the darkened full-app viewer; close it
with the top-right button. Unsent image drafts remain in memory while
navigating conversations and are lost on app restart; accepted images replay on
reconnect. Image attachments have a combined 2 MiB decoded limit per message.

`read_file` and text-editor `view` return images through the active execution
backend; line ranges apply only to text. MCP image results use the same content.
In code mode, forward them with `emitContent(result.content)`, including when
structured metadata is also available on `result.structured`.

Existing provider adapters project images into their supported request format.
The selected model must support vision. Explicit model metadata saying images are
unsupported rejects image input; missing metadata remains unknown and the vendor
validates the request. Model switching stays allowed: incompatible active image
context fails clearly at the next request without changing history. Ordinary
compaction can summarize images; no special image policy is applied.
No image resizing or generated captions are applied.
