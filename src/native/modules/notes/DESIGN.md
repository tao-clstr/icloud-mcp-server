# Notes module design

- `backend.ts`: `NotesBackend` interface and JSON-serialisable input/output types. Tools only use this interface.
- `native.ts`: macOS backend, `createNativeBackend({ dbPath? })`, usable without the MCP server.
  - Reads: read-only SQLite on `NoteStore.sqlite` (`ZICCLOUDSYNCINGOBJECT`, `ZICNOTEDATA`). Schema is detected with `PRAGMA table_info` and `Z_PRIMARYKEY`; unknown schemas fail with a clear message.
  - Writes: AppleScript through `runAppleScript` (`scripts.ts`), data only in `argv`, JSON on stdout, `with timeout`.
- `protobuf.ts`: minimal protobuf decoder for note bodies (gzip or zlib wrapped). `render.ts`: plain text, markdown, and text to HTML.
- `index.ts`: tool definitions; picks the backend from `apps.notes.backend` (default `native`).

Notes identity: tools expose `ZIDENTIFIER` (UUID). For AppleScript the id `x-coredata://<Z_UUID>/ICNote/p<Z_PK>` is computed from the database.
Skipped on purpose: locked notes (no body, no unlock), Recently Deleted, attachment bytes, any delete tool.
Writes can take a few seconds to appear in the database (WAL).

## Read-only extras
- `extras.ts`: sharing (`ZSERVERSHAREDATA` is an NSKeyedArchiver bplist of a CKShare, read with `bplist.ts`; the share link is never returned), attachment file lookup (`Accounts/<account>/Media/<media id>/<generation>/<file>`, realpath must stay inside the Notes container), export (copy into `apps.notes.exportDir` or a private 0700 temp folder, plain names, never overwrite), JPEG view through `sips` (1568 px max, byte budget, temp files always removed), inline attachments (hashtags, mentions, calculation results: `ZICCLOUDSYNCINGOBJECT` entity ICInlineAttachment, linked by `ZNOTE1`, text in `ZALTTEXT`; `notes_read` shows them as text).
- `table.ts`: tables (`com.apple.notes.table`, `ZMERGEABLEDATA1`, gzip CRDT protobuf). Decoded only when the layout matches exactly; otherwise an error entry, never a guess.
- Tools: `notes_list_shared`, `notes_list_attachments`, `notes_export_attachment`, `notes_view_attachment`, `notes_read_table`, `notes_list_tags`, `notes_list_pinned`.
- Not done: smart folders (`ZSMARTFOLDERQUERYJSON` is readable but the query is not evaluated), attachments stored only inside the database (drawings, scans), any unlock of locked notes.
