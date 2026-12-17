# Messages module design

- `backend.ts`: JSON-serialisable input/output types and the `MessagesBackend` interface. Tools depend only on this.
- `native.ts`: macOS backend. `createNativeBackend(config)` works without the MCP server. Reads `chat.db` read-only (dates are probed: nanoseconds or seconds), names come from `contacts.ts`, sending goes through `send.ts`.
- `decoder.ts`: extracts text from the `attributedBody` typedstream blob (`message.text` is often NULL on recent macOS). Search runs on decoded text, in batches, so `scanLimited` can be true on very large databases.
- `contacts.ts`: read-only AddressBook lookup (root + `Sources/*`), numbers matched on their last 10 digits, root database wins on duplicates.
- `send.ts`: constant AppleScript; recipient, text and attachment path are passed through argv only.
- `index.ts`: tool definitions and backend selection (`apps.messages.backend`, default `native`).

Notes: the Messages database holds 64-bit nanosecond dates that exceed JavaScript's safe integer range, so SQL divides them before they reach JS. Tapbacks (`associated_message_type` 1000-3999) are flagged and hidden by default. Errors never include message content.

Extras: `attachments.ts` exports an attachment (copy or sips JPEG conversion) into `apps.messages.exportDir` or a 0700 temp folder, and returns images as MCP image blocks (JPEG, 1568 px max, byte cap, lowered quality/size until it fits; `sips -Z` is only used to shrink). Source files must resolve (symlinks followed) inside `~/Library/Messages/Attachments` (`APPLE_MCP_MESSAGES_ATTACHMENTS_DIR` overrides it, for tests). Tapbacks are computed net of removals per sender+kind (`messages_get_tapbacks`, `includeTapbacks` on `messages_read`); groups: `messages_list_group_chats`. Items also carry `threadOriginatorGuid`, `effect`, `editedAt`, `retractedAt` when the columns exist.
