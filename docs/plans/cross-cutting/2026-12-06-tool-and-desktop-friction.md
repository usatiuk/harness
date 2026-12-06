# Tool and desktop friction

Scope: six reported behaviors; no read_file, CLI capacity, or input-schema changes.

- [x] Eval: preserve a 16 KiB preview, transport only guest-visible results, and exercise 32 MiB responses and sequential transfers under a 256 MiB budget.
- [x] MCP: accept usable results despite inaccurate advertised output schemas, with no replay or loss of real errors.
- [x] Activities: publish the terminal event for a dismissed nested turn without reopening its owner's inbox.
- [x] Tables: render both short course labels and prose-heavy decisions without breaking ordinary words; verify alignment, separators and horizontal overflow in the desktop renderer.
- [x] Context ring: carry the engine's estimate and effective compaction threshold through the existing request usage checkpoint; verify the rendered ring uses those values, not the catalog limit.
- [x] Validate focused changes, review the combined diff, then run `npm run check`.

The QuickJS regression consumed eight near-32 MiB Unicode responses; a ninth
hit the cumulative limit. Both the guest and worker heap needed headroom: a
mostly-ASCII response with one wide character exhausted the old worker heap.
MCP regressions used real stdio/HTTP, and the attached-client dismissal
regression reproduced the missing exit before the fix. Headless Edge rendered
both table examples at 1280 and 720 pixels and passed 11 context inspector
checks in light/dark themes. These were browser checks, not native WebView tests.

On Windows with Node 26.13.0 and two Vitest workers, `npm run check` passed
typechecking, lint, formatting and 2,219 tests (82 skipped).

## Patch follow-up

- [x] Derive the automatic threshold using one shared-window output reservation;
      use the configured output ceiling when the provider omits its maximum.
- [x] Shorten the inspector's cached-input label and utilization value and verify
      their rendered rows fit without wrapping.
- [x] Isolate the eval data-budget test from the independent CPU budget. On the
      previous commit, hosted Windows reached the five-second CPU limit first.

Windows `npm run check` passed (2,217 tests; 82 skipped), and 11 headless Edge
checks passed including measurements at 720×520. The 262,144-token shared-window
regression records a 131,461-token trigger with the default 128,000-token output
budget. Codex no longer pads its independent working input bounds to compensate
for the old subtraction. The release workflow checks and signs the patch draft;
verify its manifest and assets before publication.
