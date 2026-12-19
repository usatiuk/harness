# Remind agents who they have already delegated to

Status: Complete. Implemented in the subagents plugin, reviewed and validated.

An agent should be able to answer **who did I start, who is still working,
and can I start another?** on its first model request, including after
compaction. It should not need a speculative spawn or a list call to find
out in the common case.

## What the model should see

Illustrative empty and occupied snapshots:

```text
Subagents: 0/3 direct slots used. Finished children keep their slots until dismissed.
```

```text
Subagents: 2/3 direct slots used (0 running, 1 free).
- review-api — Review API changes (completed)
- test-windows — Check Windows behavior (completed)
Reuse a child with subagent_send. Only subagent_dismiss frees a slot; it closes the subtree.
```

Show the current snapshot on the first agent request of each window, even
when empty. Then append **only changed snapshots** at the next agent request.
For example, three parallel starts produce one update, not three. A child
finishing changes its status, not the available slots. Dismissing the last
child produces an empty snapshot again. Don't wake the model for updates.

## Findings and design

- [Spawn admission](../../../packages/subagents/src/spawn.ts) checks direct,
  undismissed children per parent, not running turns or the desktop's recursive
  running count. [Defaults](../../../packages/subagents/src/config.ts) are three
  slots and depth two, both configurable. [Messaging](../../../packages/subagents/src/messages.ts)
  can wake a finished child. Killing a turn does not dismiss the child;
  dismissal is permanent and doesn't make its slug reusable.
- The [subagents plugin](../../../packages/subagents/src/plugin.ts) already owns
  the catalog and admission. Its tool description gives profiles, not current
  capacity. `subagent_list` requires the model to remember to ask. Use this
  plugin's `contextItems` hook, not a second plugin, prompt rewrite, or extra
  completion message. Opening-only counts would go stale on the first spawn.
  Do not auto-dismiss finished children to make the numbers simpler: that
  would break follow-up messages and could stop work in their subtrees.
- Follow the [MCP notice](../../../packages/mcp/src/index.ts) and
  [request boundary](../../subsystems/context/README.md): compare deterministic
  text with the latest same-key context item in `ctx.active()`. Append a
  `subagents` notice with `inherit: false`. No separate snapshot store,
  timers, event subscriptions, compactor instructions or tool-schema churn.
  The current roster wins over old dialogue or a summary. Reconciliation
  observes state; it neither reserves slots nor changes admission.
- [AgentRequestContext](../../../packages/protocol/src/plugin.ts) now carries
  the current `conversationId` alongside scoped tools from
  the [engine](../../../packages/core/src/engine.ts) on this boundary. Do not
  infer it from inherited history or introduce a service just to hold an ID.
  No new client RPC, schema migration or UI control.

## Scope and bounds

Use the effective `ConfigReader` values, `depthOf` and the existing
[family queries](../../../packages/subagents/src/family.ts). Scope to **my
direct children**. A child gets its own limits, not its parent's roster.
At the depth limit say spawning is unavailable instead of advertising free
slots. If a limit was lowered below occupancy, show usage and zero free.
Use actual request tool visibility, including code mode: no names without
`subagent_list`, no suggestion to call an unavailable tool. When spawn is
unavailable, don't advertise slots; keep visible existing children manageable.
Skip irrelevant notices, correcting a previous availability claim if needed.

Use one bounded roster page like `subagent_list` (20 rows plus lookahead).
For overflow identify a partial page and the configured limit, not a made-up
exact total or free count. Refer to the paged tool when available. Use the
stored slug, short task name and current turn status; label names as data,
keep them on one line and omit task bodies, results, histories and sibling
enumeration. These are labels, not guaranteed unambiguous addresses; the
list tool already handles reference disambiguation and legacy IDs.
Use page records for closed state and share status logic with the existing
tools rather than resolving every child's settings on every model step.

## Delivery checks

- [x] **Ground the policy.** Confirm the distinction between running and
      occupied in the [service tests](../../../packages/service/src/subagent-messaging.test.ts)
      and trace the existing notice, inheritance and retry paths.
- [x] **Expose request identity.** Add the typed ID and verify the requesting
      conversation is correct for independent roots and forked children.
- [x] **Add the plugin notice** after identity is available. Use the same
      occupied-slot terminology in the full-roster rejection. Exercise empty,
      parallel spawn, completion, wake, interruption, dismissal, full and
      reduced limits, depth, scoped tools and overflow. Check the resulting
      slots against real spawn outcomes, not a copy of the proposed wording.
- [x] **Verify captured requests** through the [composed server](../../../packages/server/src/shared-server.test.ts).
      Force compaction with an occupied roster; check fresh facts even if the
      summary omits them. Verify unchanged continuations add nothing, retries
      replay the same request, and fresh/forked children, ordinary forks,
      rewind and reopen reconcile their own state. Confirm unchanged system
      and tool prefixes and no duplicate completion delivery.
- [x] **Review and document** after integration. Check notice volume and
      request-path reads with empty and full rosters. Update
      [orchestration](../../subsystems/orchestration/README.md),
      [context](../../subsystems/context/README.md) and [testing](../../TESTING.md).
      Run focused regressions and `npm run check`. Captured requests prove
      delivery, not whether a particular model will act on the reminder.

## Validation

- 247 focused tests passed. The first reopen test tried to send into a
  deactivated root. It now reopens with `prepare` and verifies the new input
  reached the right model request and the turn succeeded.
- Three independent reviewers checked behavior, simplicity and evidence.
  Running status now uses one runtime lookup instead of projecting the
  conversation tree per child. Closed but not yet dismissed rows retain
  their slots without a reuse suggestion. Tests also cover disappearing
  tool access and a final dismissal returning the count to zero.
- In a separate in-memory SQLite service probe, a simulated rate-limit retry
  replayed identical items. Three real spawn calls in one scripted batch
  produced one update with all three running. With the default limits, the
  notice hook made four store reads for an empty root and ten for three
  completed children. Repeated unchanged samples appended zero bytes.
- Follow-up review found no remaining runtime or test issues. `npm run check`
  passed typecheck, lint, formatting and 2,236 tests (82 skipped). No live
  model behavior was measured.
