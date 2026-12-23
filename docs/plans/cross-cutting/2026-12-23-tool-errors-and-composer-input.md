# Tool argument errors and desktop composer input

Status: Complete

The JSON Schema failure originated before execution: the adapter dropped the
SDK diagnostic and core caught the replacement error. Keep the existing
parser/result boundary. Use the SDK's AJV error text and Zod's issue paths,
not a second validator. Output schemas remain advisory.

A trusted GTK paste probe reproduced readable code in `getData("text/plain")`
with **no** advertised types. Preserve browser editing when text is available;
accept exposed text-only markup literally, not as DOM. Use existing browser
and Tauri file paths, the draft owner and shared dialog. Only explicit native
paths can become path text; never infer a path from a browser filename.

- [x] Report bounded, tool-specific argument diagnostics. Check nested fields,
      custom inputs and real MCP validation through eval without dispatch.
- [x] Preserve text paste, insert non-image paths alongside attachments and
      show dismissible failures. Check limits, draft safety, actual keyboard
      paste and mixed drops in the desktop, plus browser selection and dismissal.
- [x] Reproduce Escape with the shared close tooltip visible in Connections
      and MCP settings; remove the viewer-only workaround and verify all three.
- [x] Update owning docs, run full validation, review behavior, boundaries,
      simplicity and evidence independently, resolve and recheck findings.

## Evidence

`npm run check` passed typechecking, lint, formatting and 2,265 tests (67
skipped) with the running app's `HARNESS_*` launch settings unset. Inherited
managed-server selection had made fresh test homes fail startup; all 33 tests
in the seven affected files passed independently in the clean environment.

The focused tool and clipboard tests, three Rust reader tests and 22 Chromium
cases pass. The isolated Linux X11/WebKitGTK app passed real keyboard paste
(code with RTF, HTML only, mixed HTML/PNG/text and copied folders), Escape and focus
return, mixed native drop, picker and send with five images verified against
the fixture model and SQLite. An initial close-icon tooltip consumed Escape;
the visible Dismiss action gets focus instead. An old browser test expected
pending attachments to stay in the cleared draft; it now verifies the captured
send, empty editor, next attachment and acknowledgement separately.

Three independent reviews and follow-up checks covered behavior, scope,
architecture and simplicity. Tool names and details have separate bounds.
The SDK provides the containing object, not the offending extra key, for
`additionalProperties`; keep its dialect support rather than revalidate.
Tauri's MIME helper accepts even `GIF notes` as GIF, so native routing checks
the same 12-byte prefix as protocol validation. The mixed drop includes such
a document. Native text can be visible only at `beforeinput`, so the literal
markup fallback applies only to an empty edit from the current paste.

## Prevention

- **Tool errors:** negative tests that only check `status` missed a useless
  model result. Check the actual recovery information (tool, path and reason)
  after each encoding and nested evaluation, and assert no rejected dispatch.
- **Paste errors:** render the failure with an existing draft and exercise
  dismissal, keyboard focus and the next edit, not just error visibility.
- **Shared close button:** the viewer fixed a shared interaction locally.
  Reproduce in a second dialog before choosing the owner. Connections hover
  and MCP keyboard focus both failed with the tooltip open before the shared fix.
- **Paths:** design a drop around mixed selections, not just image ingestion.
  Test real folders and large, misleading non-images alongside an image.
- **Formatted paste:** MIME lists alone are not evidence of editor behavior.
  Compare default textarea editing to the actual handler with trusted paste
  gestures, including multiple representations from one clipboard owner.

## Platform limits

No native Windows, macOS or Wayland run. The WebKitGTK probe did not expose raw
RTF/Markdown without a text representation and exposed only the first URI of
a multi-file clipboard in this environment. No OS-specific clipboard reader.
