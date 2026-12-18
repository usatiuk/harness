# Core and plugin boundaries

Status: Implemented, reviewed and validated.

## What belongs where

Core owns the order and lifetime of work. Plugins own the meaning of their
notices, service implementations and storage formats. Keep the existing
plugin host. No new framework, separate conversation log or automatic
server restart.

## Cleanup

The four changes share the existing plugin host and engine lifecycle.

- [x] **Context and prompts.** In `core/src/engine.ts`, replace the plugin
      names in `scopedWindow` with a notice property such as `inherit: false`.
      Sandbox, MCP, context notices and the workspace notice opt out. Project
      rules inherit. Drop a notice and its grouped hidden state together only
      when selecting a new agent's opening. Preserve old records with the
      equivalent legacy defaults at the stored-item boundary. Keep this
      metadata out of provider input. Put the AGENTS.md update rule in the
      agents plugin's notices and remove the unconditional `activity_peek`
      recommendation in `core/src/code-mode.ts`. Verify old and new histories,
      child agents, ordinary forks, rewind and manual compaction. Check the
      request with those plugins absent.
- [x] **Service preparation.** `Engine.prepare` and `#commitWorkspace` both
      used to cast a service named `execution` to an optional bind/prepare interface.
      Add one optional preparation method to `ServiceProvider`, alongside
      cancel and dispose. Pass the service, scoped event emitter and signal.
      Execution providers share the bind/warm-up implementation. Only create
      services that opt in during preparation. Keep cancellation, event
      lifetime, commit and rollback in core. Verify a differently named
      service works and failed preparation leaves the previous workspace live.
- [x] **Tool output.** `core/src/policies.ts` assumed an execution backend
      implies output spilling. An isolated 50,000-character direct result
      returned 10,012 characters with no backend and all 50,000 with an
      execution service alone. The stock server installs both plugins.
      Select one output policy via the existing plugin policy mechanism,
      defaulting to truncation. The output plugin chooses spill or the same
      fallback when storage is unavailable. Preserve middleware ordering,
      already bounded results and the guest's original nested output.
      Check all four backend/output-plugin combinations.
- [x] **Feedback evidence.** Replace the existing capture switch with an
      optional recorder supplied by server composition. Keep attempt and
      item correlation in core. Move `model-evidence` keys, trace shape,
      limitation text and writes to feedback beside its readers. Verify
      disabled capture writes nothing, retries link the correct attempt,
      and existing evidence still exports and clears.

## Validation

- [x] Focused checks cover notice selection, stored legacy rows, public
      history projection, workspace rollback, all four output combinations
      and feedback recording across concurrent attempts.
- [x] Three reviewers checked the changes twice. A rendered notice digest
      refreshes old AGENTS.md guidance when rediscovered. Failed workspace
      replacement now drains all disposers and keeps both error causes.
- [x] `npm run check -- --maxWorkers=2` passed type checking, lint,
      formatting and 2,228 tests across 191 files. 82 tests were skipped.

## Scope limits

Keep question persistence and exactly-once answer delivery, workspace
switching, wait, eval and tool discovery in core. Keep generic Markdown and
math guidance independent of optional plugins. Workspace identity currently
drives boundary detection even without plugins, so moving its prompt alone
does not justify a new plugin.

After the context change, agent and compactor should still use the same
selection function. Reviewer adoption is a separate, paused change. Do not
replay plugin hooks during review or promote agent guidance to reviewer
instructions. Run focused regressions and `npm run check` before shipping.
