# Mail module design

## Split

| Direction | Mechanism | Why |
| --- | --- | --- |
| Read (folders, search, read) | Mail's `Envelope Index` SQLite database, opened read-only, plus the `.emlx` files on disk | Fast (a search over a mailbox is a few ms), works for every account Mail knows, no credentials, Mail does not have to run |
| Write (seen flag, move, draft, send) | AppleScript through `runAppleScript`, arguments in `argv` | The database is not writable by us and Mail owns sync; only Mail can change state that reaches the server |

Files: `native.ts` (backend, `createNativeBackend(config)` usable without MCP), `envelope.ts` (schema probe and queries), `emlx.ts` (file lookup and framing), `mime.ts` (header/MIME parser), `scripts.ts` (constant AppleScript sources), `queue.ts` (serial write queue and dry-run trace), `backend.ts` (pure JSON types and the `MailBackend` interface), `index.ts` (MCP tools and `status`).

## Identifiers

- `folder` is `<Account>/<Mailbox>[/<Sub>]`. The account name comes from the system accounts database (`ZACCOUNTDESCRIPTION`, matched on the account UUID found in the mailbox URL); if that is unreadable the name is `Account <first 8 id chars>`. Duplicate names get the id appended. Mailboxes stored under "On My Mac" use that name.
- `uid` is `messages.ROWID` of the Envelope Index. It is stable while Mail keeps the message in that database, but it is not a server UID: it changes if Mail rebuilds its index and after a move. It is also the `.emlx` file name, which is how bodies are found.
- Writes identify a message by its `Message-ID` header (from `message_global_data.message_id_header`, or the `.emlx` header), because scripts cannot address a row id. A message without a Message-ID cannot be changed.

## Reading

- The schema is probed with `PRAGMA table_info`. Required columns are listed in `envelope.ts`; a missing one fails with the column names. Optional tables (`summaries`, `attachments`, `recipients`, `message_global_data`) degrade features instead.
- Dates in this database are Unix seconds (`date_received`). `subject` is `subject_prefix || subjects.subject`; Mail normalises whitespace in stored subjects, so the file's Subject header can differ in spacing.
- `recipients.type` 0 is "To" (verified on a real database); 1 is read as Cc and 2 as Bcc (unverified). `read()` prefers the headers of the `.emlx` when present.
- Bodies: RFC 2047 headers, quoted-printable, base64, multipart (alternative prefers `text/plain`, otherwise HTML converted to text), charsets through `TextDecoder` (utf-8, iso-8859-1, windows-1252 and the rest of its table). Attachments are metadata only. At most 25 MiB of a file is read. The parser never throws: malformed input yields what could be read.
- `.partial.emlx`: Mail keeps headers and some parts. If no text part is present, `text` is `""`, `bodyAvailable` is `false`, `partial` is `true`, and `preview` carries Mail's own summary when it has one. If no file exists the same applies with `partial:false`.
- `text` search matches subject, sender, recipients and Mail's body preview using SQL `LIKE` (case-insensitive for ASCII only). `searchBody` additionally scans up to 300 recent downloaded bodies.

## Writing

- One process-wide FIFO queue with a 300 ms gap; one retry after 1.5 s on AppleEvent `-10000`/`-609`. Mail misbehaves under overlapping scripting requests.
- Scripts are constants (`scripts.ts`); subject, body, addresses, ids and mailbox names are `argv` items. Subjects have line breaks collapsed; addresses must be plain `local@domain`.
- Limits of Mail's scripting interface: plain text only (`html` ignored), no `In-Reply-To` (ignored), no Message-ID of a just-sent message (`messageId` is `""`), `accepted` means "handed to Mail", not "accepted by SMTP". These are returned as `warnings`. A moved message's new `uid` is unknown until Mail re-indexes.
- `mail_send` is registered only when `apps.mail.allowSend` is true and the handler checks it again.
- Dry run (`APPLE_MCP_DRY_RUN=1`) returns `{dryRun:{scripts:[{script,args}]}}` and executes nothing.

## Native Mail.app vs IMAP/SMTP with an iCloud app password

Better:
- Every account configured in Mail (iCloud, Gmail, Exchange, IMAP, On My Mac) through one interface, each identified by `account`. IMAP/SMTP covers one server per credential.
- No app-specific password and no OAuth: Mail already holds the credentials.
- Offline reads of everything Mail has synced; local queries do not hit a server or its rate limits.
- Sent mail goes through the account's own SMTP settings and lands in Sent as Mail normally does.

Worse:
- macOS only, and only on a Mac where Mail is set up and signed in.
- Full Disk Access is required for reads (`~/Library/Mail` is TCC-protected); Automation > Mail is required for writes.
- Messages Mail has not downloaded (`.partial.emlx`, or no file) have no body; IMAP can fetch them on demand.
- The Envelope Index is a private, versioned format (`V*` folder, currently `V10`). A macOS update can change tables or columns; the probe then fails loudly. IMAP is a stable standard.
- `uid` is a local row id, not an IMAP UID, so it does not carry over to other clients.
- Writes launch Mail if it is not running and are slower and less precise than IMAP: no HTML body, no reply threading headers, no returned Message-ID, no delivery-level result.
- Search is a substring match over headers and preview, not server-side full-text search.

## Extras: rules, VIPs, attachments

- `mail_list_rules` reads `SyncedRules.plist` / `UnsyncedRules.plist` (in `V*/MailData`, and in the iCloud copy under `Mobile Documents/com~apple~mail/Data/V*`). `mail_list_vips` reads `VIPSenders.plist` / `VIPMailboxes.plist` from the same folders. Binary plists go through `plutil -convert xml1` on stdin (`plist.ts`); `plutil -convert json` is not used because it refuses dates and data. Both are read-only on purpose: Mail owns these files, iCloud syncs them and Mail rewrites them, so an outside write would be lost or corrupt them. The rule layout follows Apple's documented keys but was not verified on a populated file (none existed on the development Mac); unknown keys are listed by name. The VIP layout is undocumented: entries are collected from any recognisable name/address structure.
- `mail_list_attachments`: per message it parses the `.emlx` (`mime.ts`, same parser as `mail_read`, parts numbered in order); without `uid` it queries the Envelope Index `attachments` table (stored file names only, so type/size need the per-message call). `mail_export_attachment` decodes one part and writes `<uid>-<index>-<sanitised name>` into `apps.mail.exportDir` (default: private 0700 folder under the temp dir), `O_EXCL|O_NOFOLLOW`, mode 0600, never overwriting. `mail_view_attachment` converts one image to JPEG with `/usr/bin/sips` in a private temp folder that is always removed; longest side at most 1568 px, output at most `maxBytes`.
- Limits: at most 25 MiB of a message file is read (a larger file makes export/view refuse rather than risk a cut attachment); a `.partial.emlx` part Mail has not downloaded is refused with a clear message; only base64, quoted-printable and 7bit/8bit bodies are decoded (uuencode is returned as is).
- `mail_search` gained `flaggedOnly` and `hasAttachments`. Not done: a VIP-only filter (VIP data is unverified), flag colours, smart mailboxes as search scopes.
