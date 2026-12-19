# Responsive desktop close and unattended servers

Status: Complete. The server owns the last-client decision; the desktop no
longer contacts hosts on exit.

Closing the window should give immediate visual feedback. Ordinary desktop
exit should not depend on a server finishing shutdown or an old SSH route
being reachable. Killing the GUI should not strand a server. Another connected
client must be able to keep using the same server.

## Lifetime rule

**When the last client disconnects, the shared server must begin orderly
shutdown unless that host has keep-alive enabled.** No idle check, wait for
work to finish, or reconnect grace period. Cancel running turns, subagents
and commands through normal shutdown and [save accepted pending input](2026-11-27-save-inbox-on-close.md).

The rule is identical for Local, WSL and SSH, desktop and TUI, normal close,
force-kill, manual Disconnect and detected transport loss. A dropped SSH
connection can therefore interrupt remote work. Switching views while still
connected does not count. `harness server --background` is not a second
keep-alive setting. Explicit Stop/Restart still works with keep-alive enabled.

Closing the last client and immediately reopening it should start a fresh
server when keep-alive is off. The new client may wait for database ownership
to transfer; the closing window must not. With keep-alive on or a second
client still connected, reopening should reuse the same server.

## Baseline

[Native close](../../../packages/desktop/src-tauri/src/main.rs) prevented the
window close, requested app exit and blocked on `Bridge::shutdown` during exit.
It cancelled and joined preparations and bridges, then ran `desktop.exit` helpers
**serially** for remembered owners, even disconnected ones. Each helper has a
25-second timeout. [Conditional release](../../../packages/connections/src/control.ts)
waited for connection closure when the owner agreed to stop. These were potential
waits, not measurements of the reported pause.

The [owner](../../../packages/server/src/background.ts) already tracked its sockets
and read the host's `desktop.keepServerRunning` setting on explicit release.
Socket close alone only removed the record. A killed desktop could not run its
release pass. This was [intentional](../interface/2026-10-19-desktop-host-settings-and-composer.md):
ordinary disconnect preserved work, whereas last-desktop exit could interrupt it.

## Ownership

- **Desktop:** dismiss the window on close acceptance, stop admitting work and
  join only its own helpers and bridges on ordinary exit. Do not reconnect to
  hosts to say goodbye. Keep failures observable. Hiding alone improves feedback
  but leaves both the serial wait and the crash case unresolved.
- **Shared server:** use existing connection tracking and the host's
  `desktop.keepServerRunning` preference (default false). Pause admission
  while reading the persisted policy on last disconnect. Later arrivals cannot
  cancel shutdown. No PID polling, heartbeat, or special Quit message.
  Isolated stdio and idle-gated upgrades are separate.

## Delivery gates

- [x] **Trace the wait.** Identify the old exit dependencies. Use a suspended
      owner to verify independence rather than a machine-specific latency goal.
- [x] **Window feedback** (after baseline). Verify the native window disappears
      while a controlled cleanup is still blocked, without skipping helper
      retirement, failure reporting or racing a second close.
- [x] **Server lifetime.** Bound the initial launch-to-attach handoff so an
      abandoned startup cannot strand an owner. Cover management probes,
      simultaneous exits, connections racing teardown, settings failures and
      live preference changes. With a deliberately blocked turn and a running
      command, prove last disconnect cancels both with keep-alive off and
      preserves both with it on. Verify orderly inbox persistence, discovery
      removal and database unlock. Reopen during blocked teardown and verify a
      new instance ID after handoff, versus the same ID with keep-alive enabled
      or another connected client. Also exercise rapid native close/reopen
      without waiting for the old server.
- [x] **Remove ordinary exit releases** (after server support). Resolve older
      owner compatibility before retiring native remembered-owner bookkeeping.
      Keep updater and cache cleanup waits where exclusive access requires them.
      Prove desktop process exit is independent of delayed server shutdown, not
      just that the window is hidden.
- [x] **Qualify and document** (after integration). Exercise real desktop close
      and force-kill, two desktops, a surviving TUI, SSH/WSL loss and reconnect,
      and explicit background start. Update the host setting label to describe
      last disconnect rather than desktop exit. Check process exit separately from
      window closure. Review lifecycle and simplicity, run `npm run check`, and
      update README, interface architecture and testing guidance with evidence
      and remaining platform gaps.

## Review and validation

- Version 26 removes both release RPCs. The existing strict handshake rejects
  older application peers; management inspect/Stop remains available. Installed
  release upgrades still use the idle gate. Restart stale source owners.
- The initial Windows run exposed 18 test failures relying on explicit Stop after
  disconnect or default survival. Tests now stop while connected or observe
  actual retirement; all 29 focused process, bridge and TUI cases passed.
  Windows named pipes require running outside MXC (`EPERM`).
- Ten Local Windows WebView2 cases passed in the rebuilt desktop, including
  desktop exit with a suspended server, GUI-only kill with PowerShell running,
  a second desktop and immediate reopen. Four browser cases and ten Rust
  desktop tests passed. A cold profile failed once before runtime installation;
  its cause is unknown. That case subsequently passed.
- Three independent reviews identified races during policy save, authentication
  EOF, cache deletion, Local Stop, managed startup and Docker provisioning.
  Reuse settings serialization before the lifetime read, verify discovery
  retirement on authentication EOF and bound SQLite contention separately from
  the startup deadline. Cancellation retires a pre-handoff candidate or stops
  waiting on a control, never kills an admitted owner. The server cancels
  pending Docker starts before joining requests; a blocked-start regression
  failed before the fix and now reopens SQLite. Real lease contention reproduced
  premature cleanup refusal at two seconds and passes with the maintenance-only
  wait. All twelve bootstrap tests passed.
- All 37 targeted process/IPC/settings tests passed, including SQLite contention
  and queued input saved on interruption. A separate CLI smoke observed
  `server --background` retire by default and accept attachment with keep-alive.
  The rebuilt Windows HWND disappeared while the desktop and suspended bridge
  remained live. Three suspended-process cases passed including in-flight Stop.
  Wry logged a failed post to an invalid window in one Stop run after window
  destruction; exact reply unknown. The GUI exited successfully.
- Follow-up review found that treating a connection reset as a missing owner
  could skip an upgrade. A competing-release regression reproduced the old
  instance being returned. Re-reading discovery and reattaching once on
  `ECONNRESET` now preserves the normal idle and version checks. Stop is not
  replayed. All four focused connection tests passed.
- The native Ubuntu WSL case restored the same approval, draft and server
  across desktop exit with keep-alive. Its original output check timed out:
  WebView2 showed a final timing group after the command, and the shell nested
  between eval steps. Selecting the shell in the command group verified the
  real output on a separate passing run, without extending the timeout.
  Desktop typecheck, lint and formatting passed after this test-only change.
- `npm run check` passed including typecheck, lint, formatting and **2,234
  tests** (82 skipped). Separate runs passed three Docker/OpenSSH cases and
  two Ubuntu WSL cases including rendered TUI approval reattachment. The native
  and remote builds predate the final reset handling change, covered by the
  source checks. Docker provisioning cancellation used a controlled CLI;
  no macOS/Linux desktop, updater or published artifact qualification.
