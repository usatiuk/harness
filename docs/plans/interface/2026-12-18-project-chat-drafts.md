# Project chat drafts

Status — Complete

- [x] Open the existing chat canvas and composer from home and both new-chat
      shortcuts. Remove the standalone form, submission action and styles.
- [x] Create on first send. Transfer pending input before publishing the new
      conversation so delivery retries reuse its ID.
- [x] Verify folder and worktree changes, first-send preferences, duplicate
      submission and failure recovery in the browser. The final 13-case
      Chromium run included first send with full local storage. Reviewed the
      empty chat and folder popover at 1280 × 720. Native WebView2 execution
      remains unverified.
- [x] Verify desktop session creation still refreshes recent and project lists
      through the server RPC integration suite. The full Vitest run passed
      2,236 tests with 82 skipped. Type checking and lint passed. Repository
      formatting flagged an unrelated, previously modified plan.
