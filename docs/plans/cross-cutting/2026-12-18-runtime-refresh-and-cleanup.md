# Runtime refresh and desktop cleanup

- [x] Verify Node 26 LTS downloads for all payload targets and the guardian image.
- [x] Refresh npm, Rust and CI dependencies together. Check clean installs, payload builds and supported versions.
- [x] Use the bootstrap cache layout and leases to preview and remove superseded installs. Test retention and deletion in temporary homes.
- [x] Connect desktop settings to the same operation. Inspect preview, confirmation and failure in Edge.
- [x] Review deletion safety, architecture and compatibility independently. Resolve findings and run repository checks before releasing.

The desktop must finish its normal shutdown before exclusive cleanup. Another
cache user blocks deletion. The preview reports logical file sizes and grants no
authority to delete paths.

Windows x64 with Node 26.15.1 and Rust 1.100 passed the clean installation,
release payload build, packaged CLI help, native bootstrap and packaged Tauri
tests. Edge exercised the settings flow with mocked commands. An installed
cleanup and restart remains a manual check. Linux remote payload testing runs
on the ARM64 runner.

TypeScript 6 stays within typescript-eslint's peer range. Tauri 2.12 and
dialog 2.8 share GTK 0.18 with the window decoration plugin. The KaTeX override
keeps Markdown rendering and its styles on one patched version. Both npm audits
reported zero vulnerabilities.

Review found a missing native command permission and a race with server exit.
The rebuilt ACL includes the command. Cleanup waits briefly for lock contention
and refuses deletion if a holder remains. `npm run check` passed on Windows
with 2,236 tests passing and 82 skipped.
