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
