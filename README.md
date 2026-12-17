<p align="center">
  <img alt="icloud-mcp-server banner: a 1970s risograph poster of a patched hot-air balloon carrying a motorcycle sidecar loaded with folders and photo prints, floating between the words ICLOUD and MCP-SERVER, with the lines &quot;iCloud for Claude, Cursor &amp; ChatGPT&quot; and &quot;npx icloud-mcp-server setup&quot;" src="docs/icloud-mcp-server-banner.png" width="100%">
</p>

# iCloud MCP server: connect iCloud, Apple Notes and iMessage to Claude

Apple MCP server for Claude, Cursor and ChatGPT: connect iCloud Mail, Calendar, Contacts, Reminders, Apple Notes, iMessage, Photos (Claude can look at your photos), Music, iCloud Drive, Safari, Voice Memos, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote and Maps. On a Mac it reads your Apple apps directly (every account, no app password); a free Cloudflare Worker or a Docker container on your own server keeps iCloud always on.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/tao-clstr/icloud-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/tao-clstr/icloud-mcp-server/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/tao-clstr/icloud-mcp-server.svg?style=flat)](https://github.com/tao-clstr/icloud-mcp-server/stargazers)
[![icloud-mcp-server on Glama](https://glama.ai/mcp/servers/tao-clstr/icloud-mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/tao-clstr/icloud-mcp-server)
[![npm version](https://img.shields.io/npm/v/icloud-mcp-server.svg)](https://www.npmjs.com/package/icloud-mcp-server)
[![npm downloads](https://img.shields.io/npm/dm/icloud-mcp-server.svg)](https://www.npmjs.com/package/icloud-mcp-server)

[Quick start](#quick-start) · [Modes](#choose-how-to-run-it) · [VPS](#vps-mode-docker) · [Tools](#tools) · [Photos](#photos) · [Not possible](#not-possible-and-why) · [Permissions](#permissions) · [Clients](#clients) · [Security](#security--privacy) · [FAQ](#faq)

<!-- Demo: add docs/demo.gif (Claude listing iCloud calendars) here. -->

## Quick start

```bash
npx -y icloud-mcp-server setup
```

On a Mac, the wizard shows what the native backend gives you, triggers the macOS permission prompts, tells you what to accept, prints the config for Claude Desktop, Claude Code and Cursor, then offers the always-on Cloudflare option. No Apple ID and no app-specific password are needed for the Mac: those are asked only for the Cloudflare mode (or with `--backend icloud`), where you need an [app-specific password](https://support.apple.com/102654) (appleid.apple.com, Sign-In and Security, App-Specific Passwords; your normal Apple ID password does not work).

What to accept on a Mac:

- **Full Disk Access** for Mail, Notes, Messages, Safari, Voice Memos, Books, Podcasts, Maps and iCloud Drive, and for the extra Photos and Reminders reads (System Settings, Privacy & Security; give it to the app that launches the server, such as Terminal or Claude Desktop, then reopen it). Details per app in [Permissions](#permissions).
- **Calendars, Reminders, Contacts, Photos**: a prompt each, once.
- **Automation**: a prompt on the first AppleScript write (Mail, Notes, Messages, Music) and on iWork export.

Then ask your assistant: "What is on my calendar tomorrow?" or "Find my note about the trip."

Requires Node 22.13+. No Mac, or you want Notes, Photos and iCloud Drive with the computer off? See [VPS mode (Docker)](#vps-mode-docker). Already know what you want? One command per client is in [Clients](#clients). An AI agent can install it alone: see [`llms.txt`](llms.txt) and [`AGENTS.md`](AGENTS.md).

## Choose how to run it

| Mode | What you get | Computer must be on? | Where your data and credentials stay |
|---|---|---|---|
| **Mac native** (default on a Mac) | Mail, Calendar, Contacts, Reminders of **all** accounts in the apps (iCloud, Gmail, Exchange, local), plus Notes, Messages, Photos, Music, iCloud Drive, Safari, Voice Memos, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote, Maps | Yes | Nothing to store: macOS permissions |
| **VPS (Docker)** (Linux server, no Mac) | iCloud only: Mail, Calendar, Contacts (app-specific password), plus Reminders, Notes, Photos and iCloud Drive through the iCloud web services (up to 50 tools) in claude.ai and any remote MCP client | No, always on (your server) | An encrypted volume on **your own** server. Needs your real Apple ID password and a 2FA code about every 1 to 2 months: [read this first](#vps-mode-docker) |
| **Cloudflare Worker** (any OS) | iCloud only (Mail, Calendar, Contacts, Reminders: 18 tools) in claude.ai and any remote MCP client | No, always on | Secrets of **your own** free Cloudflare account |
| **Local stdio, Windows and Linux** | The same iCloud tools in Claude Desktop, Claude Code, Cursor, VS Code, Codex | Yes | Environment variables |
| **Mac + tunnel for claude.ai** (`serve`) | The Mac tools (native by default) in claude.ai, served from your Mac | Yes | macOS permissions (native) or Keychain (iCloud) |

The native backend is chosen automatically on a Mac; force either one with `--backend apple-native` or `--backend icloud`. The iCloud backend talks to Apple's standard protocols (IMAP/SMTP, CalDAV, CardDAV): it is what the Cloudflare Worker and Windows/Linux use. Windows and Linux do not have the native backend. The VPS mode uses that same protocol backend for Mail, Calendar and Contacts and adds a Python sidecar for the rest, see [VPS mode (Docker)](#vps-mode-docker).

### What each mode reaches, app by app

| App | Mac native | VPS (Docker) | Cloudflare Worker | Local stdio (Windows, Linux) |
|---|---|---|---|---|
| Mail | All accounts in Mail | iCloud mailbox; needs an app-specific password | iCloud mailbox (app-specific password) | iCloud mailbox (app-specific password) |
| Calendar | All accounts | iCloud; needs an app-specific password | iCloud (app-specific password) | iCloud (app-specific password) |
| Contacts | All accounts | iCloud; needs an app-specific password | iCloud (app-specific password) | iCloud (app-specific password) |
| Reminders | All accounts, full set | iCloud, through the web services: lists, read, create, update, complete; extras for sub-tasks, tags, delete | iCloud over CalDAV: lists and read only; lists upgraded to Apple's newer format are not exposed | Same as the Worker |
| Notes | Yes (16 tools) | Yes: list, search, read, create; extras: folders, replace text, move to Recently Deleted | No | No |
| Photos | Yes (19 tools, OCR, people, Memories) | Yes: albums, search, metadata, view (Claude sees the image), signed download links, import. No OCR, people or Memories | No | No |
| iCloud Drive | Yes (9 tools) | Yes: browse, search, read text, info, download links; writes off by default | No | No |
| Messages | Yes (reads the local database) | No: needs a real Mac | No | No |
| Voice Memos | Yes (recordings synced to the Mac) | No: not on icloud.com, no access known | No | No |
| Other apps | Music, Safari, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote, Maps | None | None | None |

## What you can ask

- "What is on my calendar tomorrow?" / "Add lunch with Sam on Friday at 12:30."
- "Find the email from the landlord and summarize it." (any account in Mail on a Mac)
- "What is Sam's phone number?"
- "Which reminders are due this week?" / "Add a reminder to call the bank at 5pm." (Mac)
- "Find my Apple Note about the trip and add the flight number." (Mac)
- "What did Alex text me last night?" / "Search my iMessages for the door code." (Mac)
- "Play my 'Focus' playlist." / "What is playing?" (Mac)
- "Show me the photos of the beach trip in August." / "Find the receipt photo with 'Total'." (Mac)
- "What did I save in Safari's reading list?" / "Read the transcript of my last voice memo." (Mac)
- "List my Shortcuts." (Mac; running one is off by default)
- "Draft a reply to the last message from the school."

## Tools

The server has 159 tools on a Mac: 18 common to both backends (same names and snake_case arguments), 138 that exist only on the native backend, and 3 that manage the rest (`apple_status`, `toolsets_list`, `toolsets_enable`). That is too many to hand to an assistant at once, so on a Mac **only a core of 39 loads by default**; the others are grouped in [toolsets](#choosing-what-gets-loaded) that you, or the assistant, load on demand. Eight tools are also listed only when you switch them on. Counts by configuration (checked on the running server, `tools/list` over stdio):

| Configuration | Tools |
|---|---|
| Mac native, default (the core) | 39 |
| Mac native with `--allow-send` | 41 (adds `mail_send`, `messages_send`) |
| Mac native, `--toolsets all` | 151 (the 8 gated tools below are not listed) |
| Mac native, `--toolsets all` and every switch on | 159 |
| Mac native, default, `--read-only` | 26 |
| Mac native, `--toolsets all --read-only` | 117 |
| Cloudflare Worker, local iCloud backend | 18 (9 with read-only) |
| VPS (Docker), default, app-specific password stored | 33 (18 common + 15 VPS core) |
| VPS, default, no app-specific password | 17 (Mail, Calendar and Contacts tools are hidden) |
| VPS, default, `ICLOUD_MCP_ALLOW_SEND=0` | 32 (no `mail_send`) |
| VPS, `ICLOUD_MCP_TOOLSETS=all` | 48 |
| VPS, `ICLOUD_MCP_TOOLSETS=all` and `ICLOUD_MCP_ALLOW_FILES_WRITE=1` | 50 |
| VPS, `ICLOUD_MCP_TOOLSETS=all`, `ICLOUD_MCP_READ_ONLY=1` | 30 |

Gated tools (never listed by default): `mail_send` and `messages_send` (`--allow-send`), `photos_trash` (`--allow-photos-delete`), `files_write_text`, `files_make_folder` and `files_copy_in` (`--allow-files-write`), `shortcuts_run` (`--allow-shortcut-run`), `iwork_export` (`--allow-iwork-export`). See [Optional switches](#optional-switches).

**Common tools (both backends)**

| Tool | What it does | Read / write |
|---|---|---|
| `mail_list_folders` | List mailboxes with unread counts | read |
| `mail_search` | Search by sender, subject, text, date, unread | read |
| `mail_read` | Read one message (does not mark it read) | read |
| `mail_mark_read` | Mark read or unread | write |
| `mail_move` | Move messages to another folder | write |
| `mail_create_draft` | Save a draft | write |
| `mail_send` | Send an email (native: only with `--allow-send`) | write |
| `calendar_list_calendars` | List calendars | read |
| `calendar_list_events` | Events in a window, recurrences expanded | read |
| `calendar_create_event` | Create an event | write |
| `calendar_update_event` | Change an event | write |
| `calendar_delete_event` | Delete an event | write |
| `contacts_search` | Search contacts | read |
| `contacts_get` | Full contact card | read |
| `contacts_create` | Create a contact | write |
| `contacts_update` | Change a contact | write |
| `reminders_list_lists` | List reminder lists | read |
| `reminders_list` | List reminders in a list | read |

**Native only (138 tools, Mac only)**. Most of them load on demand: see [Choosing what gets loaded](#choosing-what-gets-loaded).

| App | Tools (read / write) | Status |
|---|---|---|
| Mail (6) | `mail_status`, `mail_list_rules`, `mail_list_vips`, `mail_list_attachments`, `mail_view_attachment` / `mail_export_attachment` | Rules, VIPs and attachments not checked on real data (none on the test Mac). Rules and VIPs are read-only. |
| Messages (11) | `messages_list_chats`, `messages_get_chat`, `messages_read`, `messages_search`, `messages_get_attachments`, `messages_get_tapbacks`, `messages_list_group_chats`, `messages_view_attachment`, `messages_status` / `messages_export_attachment` (copies a file), `messages_send` (gated) | Checked on real data |
| Notes (16) | `notes_list_folders`, `notes_list`, `notes_read`, `notes_search`, `notes_list_shared`, `notes_list_attachments`, `notes_view_attachment`, `notes_read_table`, `notes_list_tags`, `notes_list_pinned`, `notes_status` / `notes_create`, `notes_update`, `notes_append`, `notes_move`, `notes_export_attachment` (copies a file) | Tags not checked on real data; smart folders not done |
| Photos (19) | `photos_list_albums`, `photos_search`, `photos_get_asset`, `photos_view`, `photos_search_text`, `photos_read_text`, `photos_list_people`, `photos_list_folders`, `photos_list_memories`, `photos_find_duplicates`, `photos_library_stats`, `photos_status` / `photos_export`, `photos_create_album`, `photos_add_to_album`, `photos_remove_from_album`, `photos_set_favorite`, `photos_import`, `photos_trash` (gated) | See [Photos](#photos) |
| Music (9) | `music_now_playing`, `music_search_library`, `music_list_playlists`, `music_playlist_tracks`, `music_status` / `music_playback`, `music_play`, `music_create_playlist`, `music_add_to_playlist` | Reads can launch Music in the background |
| Reminders (17) | `reminders_get`, `reminders_list_subtasks`, `reminders_list_tags`, `reminders_list_by_tag`, `reminders_list_smart_lists`, `reminders_get_smart_list_items`, `reminders_list_flagged`, `reminders_list_sections`, `reminders_list_with_attachments`, `reminders_list_shared`, `reminders_database_info`, `reminders_status` / `reminders_create`, `reminders_update`, `reminders_complete`, `reminders_delete`, `reminders_create_list` | Tags and assignments not checked on real data; custom smart lists are not evaluated (built-in ones are) |
| Calendar (4) | `calendar_get_event` (attendees), `calendar_search_events`, `calendar_find_free_time`, `calendar_status` | Not tested on a real account (permission not granted on the test Mac) |
| Contacts (6) | `contacts_list_groups`, `contacts_list_group_members`, `contacts_get_photo`, `contacts_status` / `contacts_add_to_group`, `contacts_set_photo` | Never run on a real account (permission not granted on the test Mac) |
| iCloud Drive (9) | `files_list`, `files_search` (Spotlight), `files_get_info`, `files_read_text`, `files_status` / `files_download`, `files_write_text`, `files_make_folder`, `files_copy_in` (the last three gated) | `files_download` (`brctl download`) never run on real files. No delete tool. |
| Safari (8) | `safari_list_bookmarks`, `safari_search_bookmarks`, `safari_list_reading_list`, `safari_search_history`, `safari_top_sites`, `safari_list_icloud_tabs`, `safari_list_tab_groups`, `safari_status` | Read-only. Tab groups are experimental. |
| Voice Memos (5) | `voicememos_list`, `voicememos_search`, `voicememos_get_transcript`, `voicememos_status` / `voicememos_export` (copies the audio) | A transcript exists only if macOS stored one; nothing is transcribed here |
| Shortcuts (4) | `shortcuts_list`, `shortcuts_list_folders`, `shortcuts_status` / `shortcuts_run` (gated) | `shortcuts_run` never run on a real shortcut |
| Books (6) | `books_list_library`, `books_get_book`, `books_list_collections`, `books_get_highlights`, `books_search_highlights`, `books_status` | Read-only |
| Podcasts (6) | `podcasts_list_shows`, `podcasts_list_episodes`, `podcasts_search`, `podcasts_get_queue`, `podcasts_get_episode`, `podcasts_status` | Not validated on real data (empty library on the test Mac); the order of "Up Next" is not guaranteed |
| Pages, Numbers, Keynote (6) | `iwork_find`, `iwork_get_info`, `iwork_read_text`, `iwork_get_preview`, `iwork_status` / `iwork_export` (gated) | Reading checked on a real document; export only on a fake `osascript`. Numbers: text of cells only, not the grid. |
| Maps (6) | `maps_list_favorites`, `maps_list_guides`, `maps_get_guide`, `maps_list_recents`, `maps_search_places`, `maps_status` | Read-only; details of recent items are not decoded |

Every tool carries MCP annotations. With `--read-only`, only tools with `readOnlyHint: true` are offered (so the export tools, which write a file, disappear too).

### Native backend limits

- macOS only; Node 22.13+ (`node:sqlite`).
- Mail identifies messages by local ids, not IMAP UIDs; sends are plain text only; a message Mail has not downloaded has no body.
- Calendar: no attendees when writing an event.
- Contacts: no notes field and no delete.
- Mail, Notes, Messages, Photos, Safari, Voice Memos, Books, Podcasts and Maps read private databases of Apple's apps. They are versioned, so a macOS update can change them; the check then fails loudly instead of returning wrong data.
- Tested on a real Mac (macOS 26) for the apps marked above, on synthetic data (fixture databases, the helper's synthetic store, fake `osascript`) for the rest. Report what you see on your Mac.

## Photos

Claude can look at your photos, not only list them. Photos is read through PhotoKit (a small Swift helper) and, read-only, through the library's own databases (`Photos.sqlite`, `psi.sqlite`).

- **See**: `photos_view` returns 1 to 6 photos as image blocks (JPEG, longest side 1568 px by default, 4 MiB budget); Claude sees them in the conversation. iCloud-only originals are downloaded when needed (`allowNetwork`, on by default for `photos_view`).
- **Search** (`photos_search`): by date range, album or folder, favorites, media type (photo, video, screenshot) and subtype (selfie, live, portrait, panorama, burst...), place name or a point and radius, people by name (all or any), Memories (`memoryId`), and words matched against keywords, captions, titles, file names, places and scenes. Paged, with `hasMore` and a count-only mode. Candidate lists are capped at 20 000 ids (`idsCapped` says so).
- **Text inside images**: `photos_search_text` first returns the images whose text Photos itself has already recognised (its own search index, instant, approximate: indexed words, `source: photos_index`), then continues with Apple Vision OCR on your Mac (no network) for the rest of the scope. `photos_search` with `text` also looks in that indexed text. `photos_read_text` returns the exact Vision text of 1 to 10 images. The Vision part needs a scope (dates, album, ids or a `text` pre-filter) and reads at most 40 new images per call by default (200 max); results are cached in `~/Library/Caches/icloud-mcp-server/photos-ocr.sqlite` (turn off with `ocrCache: false`). Originals that exist only in iCloud are skipped by the search and downloaded by `photos_read_text` only with `allow_network`.
- **Details**: `photos_get_asset` gives dates, size, location, edited flag and EXIF (read from the local file; an iCloud-only original needs `allowNetwork`), plus people, keywords, caption, places and scenes.
- **Library**: `photos_list_albums`, `photos_list_folders`, `photos_list_people` (named people only), `photos_list_memories`, `photos_find_duplicates` (groups Photos flags itself, plus files with the same signature; it never deletes), `photos_library_stats`.
- **Export**: `photos_export` copies the original or edited version, or a resized JPEG, into a private temporary export folder.
- **Writes**: `photos_create_album`, `photos_add_to_album`, `photos_remove_from_album` (user albums, up to 500 photos), `photos_set_favorite`, `photos_import` (one file). `photos_trash` moves up to 100 items to Recently Deleted only, needs `--allow-photos-delete` and `confirm: true`, and is not listed otherwise. Nothing is permanently deleted.

Measured on the test Mac (library of 25 518 items): 75 to 340 ms per search, 130 to 180 ms for `photos_view` on a JPEG at 1568 px. Not measured: OCR over thousands of images (it is on demand and batched, so the first search over a wide scope takes several calls).

Memories are read from the library database (`photos_list_memories`, `memoryId`). "Moments" are not available: macOS PhotoKit does not expose them and the database has no reliable table.

## Choosing what gets loaded

Listing 159 tools to an assistant costs context and makes it choose worse. This server groups its tools in **toolsets**, the model of [github/github-mcp-server](https://github.com/github/github-mcp-server) (its `--toolsets` flag, `GITHUB_TOOLSETS` variable, `default` and `all` toolsets, and its dynamic tool discovery). Code here is our own.

- `default` is the core: always loaded, 39 tools (41 with `--allow-send`). It holds mail (search, read, draft, mark read, folders, move), calendar (list, search, read, create, update, delete, free time), contacts (search, read, create, update), reminders (lists, list, read, create, update, complete), notes (list, search, read, create, append), messages (chats, read, search), photos (albums, search, read an asset, `photos_view`), `apple_status` (state of every app in one call) and `toolsets_list` / `toolsets_enable`. It contains the 18 common tools in every mode, so the Cloudflare Worker and the iCloud protocol are unchanged.
- `all` loads every toolset.
- Anything else is a name from the table: kebab-case, listed in `toolsets_list`.

| Toolset | Tools | What it adds | Main tools | Apps / permission | Switch |
|---|---|---|---|---|---|
| `default` | 39 (41) | The core above | see above | Mail, Calendar, Contacts, Reminders, Notes, Messages, Photos | `--allow-send` for `mail_send`, `messages_send` |
| `status` | 16 | One status and permission check per app | `notes_status`, `photos_status`, ... | all | |
| `mail-extras` | 5 | Rules, VIP senders, attachments | `mail_list_rules`, `mail_list_vips`, `mail_list_attachments`, `mail_view_attachment` | Mail (Full Disk Access) | |
| `messages-extras` | 6 | Chat details, groups, tapbacks, attachments | `messages_get_tapbacks`, `messages_list_group_chats`, `messages_view_attachment` | Messages (Full Disk Access) | |
| `notes-extras` | 10 | Folders, replace and move, shared notes, attachments, tables, tags, pinned | `notes_list_folders`, `notes_update`, `notes_read_table`, `notes_list_tags` | Notes (Full Disk Access; Automation for writes) | |
| `reminders-extras` | 12 | Delete, new lists, sub-tasks, tags, smart lists, flagged, sections, attachments | `reminders_delete`, `reminders_list_subtasks`, `reminders_list_by_tag` | Reminders (prompt; Full Disk Access for the extras) | |
| `contacts-extras` | 5 | Groups and contact photos | `contacts_list_groups`, `contacts_get_photo`, `contacts_set_photo` | Contacts (prompt) | |
| `photos-advanced` | 14 | OCR text search, people, folders, memories, duplicates, stats, export, import, album and favorite edits, trash | `photos_search_text`, `photos_read_text`, `photos_list_people`, `photos_find_duplicates`, `photos_import` | Photos (prompt; Full Disk Access for the database) | `--allow-photos-delete` for `photos_trash` |
| `music` | 8 | Now playing, library, playlists, playback | `music_now_playing`, `music_play`, `music_search_library` | Music (Automation) | |
| `files` | 8 | iCloud Drive: browse, search, read, download, write | `files_list`, `files_search`, `files_read_text` | Files (Full Disk Access) | `--allow-files-write` for the 3 write tools |
| `safari` | 7 | Bookmarks, reading list, history, iCloud tabs, tab groups | `safari_search_history`, `safari_list_bookmarks` | Safari (Full Disk Access) | |
| `voice-memos` | 4 | Recordings, stored transcripts, audio export | `voicememos_list`, `voicememos_get_transcript` | Voice Memos (Full Disk Access) | |
| `shortcuts` | 3 | List shortcuts, run them | `shortcuts_list`, `shortcuts_run` | Shortcuts | `--allow-shortcut-run` for `shortcuts_run` |
| `books` | 5 | Library, collections, highlights | `books_list_library`, `books_get_highlights` | Books (Full Disk Access) | |
| `podcasts` | 5 | Shows, episodes, Up Next | `podcasts_list_episodes`, `podcasts_get_queue` | Podcasts (Full Disk Access) | |
| `iwork` | 5 | Pages, Numbers, Keynote: find, text, preview, export | `iwork_find`, `iwork_read_text`, `iwork_export` | iWork (none to read; Automation to export) | `--allow-iwork-export` for `iwork_export` |
| `maps` | 5 | Favorites, guides, recents | `maps_list_favorites`, `maps_search_places` | Maps (Full Disk Access) | |

Every tool is in exactly one toolset (a test checks all 159). There is no `messages-send` toolset: sending stays an [optional switch](#optional-switches). **A gated tool needs its toolset loaded and its switch on.** `--read-only` still hides every write of a loaded toolset, and `--apps` / `--disable-apps` still filter by app: a tool must pass both. The direct commands (`icloud-mcp-server calendar events`, ...) are not affected by toolsets.

### The three ways

In order of priority (the first one set wins, like `--apps`):

1. **Flag**: `--toolsets files,safari` after `stdio` or `serve`. `--toolsets all`, `--toolsets default,music` (`default` is accepted and changes nothing). It adds to the core; there is no way to drop the core (use `--apps` to narrow the apps). Valid names are checked and listed on error.
2. **Environment**: `ICLOUD_MCP_TOOLSETS=files,safari`.
3. **Config file**: `"toolsets": ["files", "safari"]` in `~/.config/icloud-mcp-server/config.json`. `setup` offers the list and writes this key only if you pick something (`setup --yes` asks nothing and keeps the core).

Then, during a session, the assistant can call **`toolsets_list`** (every toolset, loaded or not, with its tool count under your settings; with `toolset` it lists that toolset's tools and says why one is unavailable) and **`toolsets_enable`** (`{"toolset": "photos-advanced"}`): the server registers the tools and sends `notifications/tools/list_changed`; the answer lists the tools added and the ones that stay absent with the flag that would enable them (read-only mode, app switched off, `--allow-*` missing). `toolsets_enable` changes none of your data and stays available with `--read-only`, because it only loads tools your configuration already allows. What it loads is **not persisted**: after a restart only the flag, the variable or the config key apply. With `serve` (a new MCP server per request) the loaded set lives in the process and is shared by all connections until it restarts.

Tested with the MCP TypeScript SDK (1.32.2) client over an in-memory transport: after `toolsets_enable`, the client receives `notifications/tools/list_changed` and `tools/list` contains the new tools (`test/toolsets.test.ts`).

### Does your client refresh its tool list?

Loading a toolset during a session only helps if the client re-reads `tools/list` when told. What we could check, and what we could not:

| Client | `list_changed` | Source |
|---|---|---|
| Claude Code | Yes: in an interactive session it fetches the updated list without reconnecting; with `-p` and in the Agent SDK it refreshes the tool list only. Third-party issue reports from earlier versions say otherwise; not re-tested here. | [Claude Code docs, "Dynamic tool updates"](https://code.claude.com/docs/en/mcp) |
| Claude Desktop | Not verified. No official documentation found. A user report on version 1.3109.0 says the app receives and discards the notification until restart. | [issue report (third party mirror)](https://claudeissues.com/issue/50339-claude-desktop-ignores-notifications-tools-list-changed-spec-non-compliance-in-d) |
| claude.ai connector | Not verified. No official documentation found. User reports say the apps cache the tool list from when the connector was added. | search results only, no primary source read |
| Cursor | Not verified; a community report (May 2026) says Cursor CLI ignores it mid-session, no staff answer. | [Cursor forum](https://forum.cursor.com/t/mcp-notifications-tools-list-changed-not-acted-on-mid-session/161459) |
| VS Code, Codex, ChatGPT | Not verified (no source consulted). | |

If your client does not refresh, do not rely on `toolsets_enable`: start with `--toolsets`, `ICLOUD_MCP_TOOLSETS` or the config key, and restart the client. The assistant's answer from `toolsets_enable` says so too. Over the `serve` connector the server is stateless (a new MCP server per request, no stream kept open), so it has nothing to push the notification on; the new tools should appear the next time the client lists tools (reconnect the connector). Not tested with claude.ai.

## Optional switches

Everything that sends, deletes, runs or writes outside the app is off by default, and its tool is not listed until you switch it on (and, for all but the sending tools, its [toolset](#choosing-what-gets-loaded) is loaded). A flag applies to that launch only and is never saved; the matching key in `~/.config/icloud-mcp-server/config.json` is the persistent switch. Flags go after `stdio` or `serve`.

| Flag (config key) | Effect when on |
|---|---|
| `--allow-send` (`allowSend`) | Lists `mail_send` and `messages_send` |
| `--allow-shortcut-run` or `--allow-shortcut-run=Name1,Name2` (`allowShortcutRun`, `allowedShortcuts`) | Lists `shortcuts_run`: any shortcut, or only the named ones. Each run needs `confirm: true`. Use `=` to give names. |
| `--allow-photos-delete` (`allowPhotosDelete`) | Lists `photos_trash`: moves to Recently Deleted only, `confirm: true` required |
| `--allow-files-write` (`allowFilesWrite`) | Lists `files_write_text`, `files_make_folder`, `files_copy_in`: new items in iCloud Drive, never delete |
| `--allow-iwork-export` (`allowIworkExport`) | Lists `iwork_export` (pdf, docx, xlsx, pptx, csv, epub through the app; needs Automation and the app opens on screen) |
| `--toolsets a,b` (`toolsets`, env `ICLOUD_MCP_TOOLSETS`) | Load these toolsets besides the core, or `all`. See [Choosing what gets loaded](#choosing-what-gets-loaded). A tool above needs its toolset loaded too |
| `--apps a,b,c` (`apps`, env `ICLOUD_MCP_APPS`) | Serve only these native apps |
| `--disable-apps a,b` (`disableApps`) | Switch these apps off |
| `--read-only` (`readOnly`, env `ICLOUD_MCP_READ_ONLY=1`) | Hides every tool that writes |
| `--export-dir`, `--files-root`, `--ocr-cache`, `--db-path` | Paths and cache, see [Paths and cache](#paths-and-cache) below |

App ids: `mail`, `calendar`, `contacts`, `reminders`, `notes`, `messages`, `photos`, `music`, `files`, `safari`, `voicememos`, `shortcuts`, `books`, `podcasts`, `iwork`, `maps`. Exported copies (`photos_export`, `*_export_attachment`, `voicememos_export`, `iwork_export`) go to a private temporary folder, unless you set `exportDir` below.

### Paths and cache

Where things are read from and written to. Same priority as `--apps` and `--toolsets`: launch flag, then environment variable, then config key (a source replaces the next; `dbPaths` is merged app by app). A flag is never saved. Every path is absolute or starts with `~/` (a relative, empty or `~user` path is refused, in the flag, the variable and the config file alike).

| Flag | Environment | Config key | Effect | Default |
|---|---|---|---|---|
| `--export-dir PATH` | `ICLOUD_MCP_EXPORT_DIR` | `exportDir` | Folder where every export goes: `photos_export`, `mail_export_attachment`, `messages_export_attachment`, `notes_export_attachment`, `voicememos_export`, `iwork_export`. Created with mode 0700 if missing; existing files are never overwritten. Shortcuts and Files do not export there | A private temporary folder per app |
| `--files-root PATH` | `ICLOUD_MCP_FILES_ROOT` | `filesRoot` | Root of the `files_*` tools (they cannot leave it) | iCloud Drive |
| `--ocr-cache` / `--no-ocr-cache` | `ICLOUD_MCP_OCR_CACHE=1` / `0` | `ocrCache` (boolean) | Remember `photos_search_text` and `photos_read_text` OCR results on disk | on |
| `--db-path app=PATH` (repeatable) | `ICLOUD_MCP_DB_PATH_<APP>`, for example `ICLOUD_MCP_DB_PATH_SAFARI` | `dbPaths` (`{"app": "path"}`) | The database of one app, for a copy of it or a backup. Apps: `messages`, `notes`, `mail`, `reminders`, `safari`, `voicememos`, `books`, `podcasts`, `maps`, `photos` (`Photos.sqlite`) | The app's standard location |

Notes: a database is always opened read-only, wherever it is. `safari` has several files: `dbPath` is `History.db` only; bookmarks, iCloud tabs and tab groups keep their own overrides, the variables `APPLE_MCP_SAFARI_BOOKMARKS`, `APPLE_MCP_SAFARI_CLOUDTABS_DB` and `APPLE_MCP_SAFARI_TABS_DB`. `voicememos` accepts the `.db` file or the `Recordings` folder; `books` the library file, the annotation file or the container's `Documents` folder; `reminders` a store file or the `Stores` folder; `mail` the `Envelope Index` file (its folder tree is found from it). `setup` and `status` show the settings in force (config file and environment). Example: `icloud-mcp-server stdio --export-dir ~/Exports --db-path safari=~/Backups/History.db`.

## Not possible, and why

- **Find My**: its data is in encrypted, non-SQLite stores; there is no public API and no Shortcuts action.
- **Journal**: no readable local data. Journal has write actions in Shortcuts only (through your own shortcuts).
- **Freeform**: `boards.db` holds a proprietary CRDT; only counts and dates are readable, so there is no module. Writing is possible only through Shortcuts actions you build yourself.
- **Writing to Safari, Books or Podcasts**: Safari and iCloud rewrite those files; there is no safe write path. They are read-only.
- **Mail rules and VIPs**: readable, not writable.
- **Reminders sub-tasks and tags**: readable, not writable (no public API).
- **Other people's availability in Calendar**: EventKit does not give it; `calendar_find_free_time` uses your own calendars only.
- **Photos Memories and Moments through PhotoKit**: on macOS PhotoKit lists only folders and smart folders, not Memories or Moments. Memories are read from the library database instead; Moments are not available.
- **Permanent deletion of files or photos**: no tool does it. iCloud Drive has no delete tool; Photos only moves items to Recently Deleted, and only when you allow it.

## VPS mode (Docker)

**For whom.** You have a Linux server (a small VPS is enough) and no Mac that stays on, and you want Claude, in claude.ai or any remote MCP client, to reach iCloud Reminders, Notes, Photos and iCloud Drive, plus Mail, Calendar and Contacts. If you have a Mac, the [native mode](#choose-how-to-run-it) is simpler and needs no password. If you only need Mail, Calendar, Contacts and Reminders over CalDAV, the Cloudflare Worker is lighter and uses official protocols only.

**What it is.** One container runs the Node server and a Python sidecar that embeds [pyicloud](https://github.com/timlaing/pyicloud) (MIT, pinned to 2026.12.3, its dependencies pinned with hashes in `sidecar/requirements.lock`). The server calls the sidecar with JSON-RPC over stdio. Reminders, Notes, Photos and iCloud Drive go through pyicloud, that is through the iCloud web services. Mail, Calendar and Contacts do not: they use the official protocols (IMAP/SMTP, CalDAV, CardDAV) with an optional [app-specific password](https://support.apple.com/102654). Without that password those tools are hidden.

### Read this before you start

1. **It needs your real Apple ID password.** The iCloud web services refuse app-specific passwords (rclone's iCloud Drive backend says so explicitly). The password is stored encrypted on your server's volume. The app-specific password is separate and optional, for Mail, Calendar and Contacts only.
2. **Apple asks for a 2FA code again every so often.** The first sign-in needs a code from a trusted device or by SMS, then the session is trusted. Apple publishes no duration. icloudpd observes about 2 months and rclone documents 30 days, so plan to reconfirm every 1 to 2 months. The expiry that `account_status` shows is an estimate (60 days after the last code), not a date from Apple.
3. **The endpoints are not official.** Apple can change or break them without notice (a 503 on `signin/init` was seen on 2026-12-11, and a `KeyError: 'salt'` has been reported). The pyicloud version is pinned and regression tests run against a fake Apple, but a change on Apple's side can still break a tool until the pin is updated.
4. **Advanced Data Protection.** If it is on, turn on "Access iCloud Data on the Web" (iPhone: Settings, your name, iCloud) and approve the request that appears on the iPhone, or sign-in stops at an approval step.
5. **iCloud+ custom domain.** An Apple ID that is a custom iCloud+ domain is sometimes refused by the web services ([pyicloud #605](https://github.com/timlaing/pyicloud/issues/605)). Use the account's `@icloud.com` or `@me.com` address.

### Start

You need Docker with Compose v2.24+ on the server, and Node 22.13+ for the command that writes the files. `deploy vps` only writes a folder; it deploys nothing and calls no network.

```bash
git clone https://github.com/tao-clstr/icloud-mcp-server.git && cd icloud-mcp-server
npm ci && npm run build
node dist/index.js deploy vps --domain mcp.example.com    # or --proxy tailscale | cloudflare | none
cd icloud-mcp-vps
docker compose up -d --build
docker compose exec -it icloud-mcp node dist/index.js setup --mode vps
```

- `deploy vps` writes `docker-compose.yml`, the proxy overlay you chose and a `.env` (mode 0600) with a fresh `ICLOUD_MCP_DATA_KEY`. Back that key up: without it the stored session cannot be read. Flags: `--out DIR`, `--proxy caddy|tailscale|cloudflare|none`, `--domain D`, `--image NAME` (a published image instead of a local build), `--force`, `--print` (show everything, write nothing).
- Open `.env` and fill what the command says: `ICLOUD_MCP_PUBLIC_URL` (the https address clients reach), plus `TS_AUTHKEY` for Tailscale or `TUNNEL_TOKEN` for Cloudflare. The folder was written with `COMPOSE_FILE`, so plain `docker compose` uses the overlay.
- `setup --mode vps` runs in the container's console (`-it` hides the password as you type). It asks for the Apple ID, the password, optionally the app-specific password, then the 6-digit code: type it, or type `sms` for a text message.
- The connector URL is `<ICLOUD_MCP_PUBLIC_URL>/mcp`. Setup prints it with the pairing code; `docker compose exec icloud-mcp node dist/index.js vps pairing-code` prints the code again. In claude.ai: Settings, Connectors, Add custom connector, paste the URL, type the pairing code. Check with `docker compose ps` (healthy) and `curl https://<your url>/healthz`.
- Without `deploy vps`, the same files are in [`docker/`](docker/README.md) (`cp .env.example .env`, then `docker compose up -d --build`).

HTTPS is up to you; the container itself listens on `127.0.0.1:3000` of the host only:

| Option | Needs | Overlay |
|---|---|---|
| Caddy (Let's Encrypt) | A domain pointing at the server, ports 80 and 443 | `docker/compose.caddy.yml` |
| Tailscale Funnel | A Tailscale auth key; no domain, no open port | `docker/compose.tailscale.yml` |
| Cloudflare Tunnel | A tunnel token; no open port | `docker/compose.cloudflared.yml` |

The image is built for `linux/amd64` and `linux/arm64` (`docker/Dockerfile`). It has not been built on the development machine (no Docker there), so its size is not measured.

### Signing in again: the `/auth` page and `account_status`

When Apple asks for a new code, the tools answer that the session needs a person, with the link to `<ICLOUD_MCP_PUBLIC_URL>/auth`. That page asks for the pairing code first. It then shows the state of the session and a button, **Send a code to my iPhone** (with a link to get it by SMS instead), and a field for the 6-digit code. You can also run `setup --mode vps` again in the console. The server checks the session every 6 hours (`ICLOUD_MCP_KEEPALIVE_HOURS`). If Apple answers 401 or 421, the state becomes `needs_login` and the server stops calling Apple until you sign in: no retry loop, so it does not provoke a lock.

The `account_status` tool tells the assistant, and you, where things stand: state, masked Apple ID, when the session was trusted, the estimated expiry, whether Mail, Calendar and Contacts are on, and the `/auth` link when someone must act. It never sends a code and never signs in. `icloud-mcp-server vps status` shows the same in a terminal.

### Settings (environment)

| Variable | Default | Effect |
|---|---|---|
| `ICLOUD_MCP_DATA_KEY` | none, required | 32 random bytes as 64 hex characters or base64 (`openssl rand -hex 32`). Encrypts everything in the volume |
| `ICLOUD_MCP_PUBLIC_URL` | none | The https address clients reach; used for the connector URL, the `/auth` link and download links |
| `ICLOUD_MCP_DATA_DIR` | `/data` | The data volume (created with mode 0700) |
| `ICLOUD_MCP_HOST`, `ICLOUD_MCP_PORT` | `0.0.0.0`, `3000` | Listen address inside the container |
| `ICLOUD_MCP_READ_ONLY` | off | `1` hides every tool that writes |
| `ICLOUD_MCP_TOOLSETS` | none | Toolsets loaded besides the core: `a,b` or `all` |
| `ICLOUD_MCP_ALLOW_SEND` | on | `0` hides `mail_send` |
| `ICLOUD_MCP_ALLOW_FILES_WRITE` | off | `1` lists `files_write_text` and `files_make_folder` |
| `ICLOUD_MCP_KEEPALIVE_HOURS` | `6` | Session check period; `0` turns it off |
| `ICLOUD_MCP_SIDECAR_PYTHON` | `python3` (the image sets `/opt/sidecar/bin/python`) | Python executable of the sidecar |

Unlike the Mac mode, `mail_send` is listed by default here, as it is on the Cloudflare Worker. Set `ICLOUD_MCP_ALLOW_SEND=0` to hide it.

### Toolsets and tools

The toolset ids are the same as in the Mac mode and work the same way (`toolsets_list`, `toolsets_enable`, [client support](#does-your-client-refresh-its-tool-list)); only five exist here.

| Toolset | Tools | What it adds | Switch |
|---|---|---|---|
| `default` | 33 (17 without an app-specific password, 32 with `ICLOUD_MCP_ALLOW_SEND=0`) | The 18 common tools plus the 15 VPS core tools below | `ICLOUD_MCP_ALLOW_SEND=0` hides `mail_send` |
| `notes-extras` | 3 | Folders, replace a note's text, move to Recently Deleted | |
| `reminders-extras` | 5 | Sub-tasks, tags, delete, new lists | |
| `photos-advanced` | 2 | Signed download links, import | |
| `files` | 7 | iCloud Drive: browse, search, read, info, download links, write | `ICLOUD_MCP_ALLOW_FILES_WRITE=1` for the 2 write tools |

Counts, checked by a test of the tool list: default 33; default without an app-specific password 17; default with `ICLOUD_MCP_ALLOW_SEND=0` 32; `ICLOUD_MCP_TOOLSETS=all` 48; `all` plus `ICLOUD_MCP_ALLOW_FILES_WRITE=1` 50; read-only with everything loaded 30. The same table is in [Tools](#tools).

| Tool | What it does | Read / write | Toolset |
|---|---|---|---|
| `account_status` | State of the iCloud session, estimated expiry, `/auth` link | read | `default` |
| `toolsets_list`, `toolsets_enable` | Show and load toolsets | read, changes no data | `default` |
| `photos_list_albums`, `photos_search`, `photos_get_asset` | Albums, search by album, dates, media type, favorites, file name; metadata and available versions | read | `default` |
| `photos_view` | 1 to 6 photos as images Claude can see | read | `default` |
| `notes_list`, `notes_search`, `notes_read` | List, search by title or text, read (locked notes cannot be read) | read | `default` |
| `notes_create` | New plain-text note | write | `default` |
| `reminders_get` | One reminder with notes, due date, tags, alerts | read | `default` |
| `reminders_create`, `reminders_update`, `reminders_complete` | Create (or add a sub-task), change, complete | write | `default` |
| `notes_list_folders` | Folders | read | `notes-extras` |
| `notes_update` | Replace the text of a note (overwrites; refuses shared and locked notes) | write | `notes-extras` |
| `notes_trash` | Move a note to Recently Deleted | write | `notes-extras` |
| `reminders_list_subtasks`, `reminders_list_tags`, `reminders_list_by_tag` | Sub-tasks and tags | read | `reminders-extras` |
| `reminders_delete`, `reminders_create_list` | Delete a reminder, create a list | write | `reminders-extras` |
| `photos_download` | Signed link (15 minutes) to an original, medium or thumbnail | read | `photos-advanced` |
| `photos_import` | Upload one photo or video (25 MB at most) | write | `photos-advanced` |
| `files_list`, `files_search`, `files_get_info`, `files_read_text`, `files_download` | Browse, search by name, info, read UTF-8 text, signed link (15 minutes) | read | `files` |
| `files_write_text`, `files_make_folder` | Create or replace a text file, create a folder (gated) | write | `files` |

The 18 common tools (Mail, Calendar, Contacts, `reminders_list_lists`, `reminders_list`) are in [Tools](#tools). Reminders here come from the web services, so lists in Apple's newer format are visible, unlike over CalDAV. `notes_update` refuses shared notes, locked notes and notes that hold an attachment.

### Security in this mode

- **Encrypted at rest.** The Apple password, the app-specific password, the session cookies and the server's own secrets are stored in the data volume as AES-256-GCM files (a separate key per file, derived from `ICLOUD_MCP_DATA_KEY`; files 0600 in a 0700 folder). A wrong key is reported as such, never read as empty. The key is in your `.env`, not in the image and not in a log.
- **Container.** Non-root user (uid 10001), read-only root file system (only `/data`, `/tmp` and `/dev/shm` are writable), all Linux capabilities dropped, `no-new-privileges`, memory and process limits. Python wheels are installed from hashes only.
- **Network.** The service is published on `127.0.0.1:3000` only. The only way in from outside is the HTTPS proxy or tunnel you choose.
- **Owner only.** Connecting a client needs the pairing code, as in the other modes (OAuth 2.1 with PKCE); `/auth` needs it too, and repeated wrong codes are locked out. Download links for photos and files are signed and expire after 15 minutes; anyone holding a link can fetch that one file until then.
- **Logs and secrets.** The sidecar does not log passwords, codes, cookies or the content of notes, mail and files.
- **Untrusted content.** Notes, reminders and files can contain text written to steer your assistant; the tool descriptions tell it to treat that text as data. Use `ICLOUD_MCP_READ_ONLY=1` if you let it read content you do not control.
- **Terms.** This mode signs in to Apple's web services the way a browser does. It is not an Apple product and Apple publishes no API for these services. Apple can lock an account after failed sign-ins (state `locked`, unlock it at iforgot.apple.com); the server never retries in a loop.

### What stays Mac only, and why

- **Voice Memos.** Recordings are not on icloud.com and not in iCloud for Windows, and no access from a server is known. They are readable only from the Mac that syncs them (the `voice-memos` toolset of the native mode).
- **Messages.** The history lives in a local database on a real Mac; there is no server-side access.
- **Mail, Calendar and Contacts of accounts that are not iCloud** (Gmail, Exchange, local), **Music, Safari, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote and Maps** read the Apple apps on a Mac, which a server does not have.
- In the VPS mode the Photos tools do not do OCR, people, Memories or duplicates, and there is no Notes append, attachment export or note tag tool (see [Photos](#photos) for the native Photos set).

## Permissions

| App | Authorization |
|---|---|
| Mail | Full Disk Access (reads); Automation on the first write (set read state, move, draft, send) |
| Notes | Full Disk Access (reads); Automation on the first write |
| Messages | Full Disk Access (reads); Automation on the first send |
| Calendar | Calendars (prompt) |
| Contacts | Contacts (prompt) |
| Reminders | Reminders (prompt); Full Disk Access for tags, sub-tasks, sections, attachments and sharing |
| Photos | Photos (prompt); Full Disk Access for people names, keywords, captions, places, memories and duplicates |
| Music | Automation (prompt on first use) |
| iCloud Drive | Full Disk Access (or the "Files & Folders" access to iCloud Drive) |
| Safari, Voice Memos, Books, Podcasts, Maps | Full Disk Access |
| Shortcuts | None to list. A shortcut you run may ask for its own permissions (Health, Home...) |
| Pages, Numbers, Keynote | None to read (text, info, first-page preview). Automation to export (the app opens) |

Each permission belongs to the app that launches the server (Terminal, Claude Desktop, Cursor). With no permission at all you can already list Shortcuts and read iWork documents. `status` tools never open an app and never trigger a prompt; a tool that lacks a permission answers with the exact steps.

## Clients

<details>
<summary><b>claude.ai (always on, free): Cloudflare Worker (iCloud only)</b></summary>

```bash
npx -y icloud-mcp-server deploy cloudflare
```

The command logs you in to Cloudflare (once, in your browser), checks your Apple credentials, uploads them as Worker secrets, deploys, and prints the connector URL and a pairing code. In claude.ai: Settings, Connectors, Add custom connector, paste the URL, then type the pairing code on the page that opens. Free plan, `*.workers.dev` address, nothing to host. Typical CPU per tool call is 4 to 6 ms, under the free plan's 10 ms limit. Contact search by name is filtered by iCloud itself; contact search by phone number uses an index kept in the Worker's Durable Object (digits of each number, display name, href and ETag; no credentials), built on the first number search and refreshed with one `sync-collection` request per search, so a number is found whatever its formatting (`5678` finds `+33 6 12 34 56 78`) at about 1 ms of Worker CPU on 2 000 contacts. The index deduces the address book's default country (the calling code most frequent among its numbers written with `+` or `00`; on a tie the longest code, then the smallest; none if the book has no international number) and also indexes each national number under it, so `+33 6 12` finds `06 12 34 56 78` and `0612` finds `+33 6 12 …`, while a `+1` number is not confused with them; a query never sets a country, and the forms are recomputed when the default changes. Limits: the first number search (and the first one after a contact is created or changed through this server) builds the index in the Durable Object (about 20 to 30 ms of CPU there, 2 requests, outside the Worker's 10 ms); name search by a very short or vowel-heavy word (such as `zoe`) cannot be filtered by iCloud and reads the whole book, which can exceed 10 ms on a few thousand contacts; letters outside Latin-1 and Latin Extended-A (Vietnamese, Greek, Cyrillic accents) are only matched when the whole book is read. Remove it any time with `npx wrangler delete`. The Worker accepts sign-ins from claude.ai, ChatGPT and local clients; for any other client, pass its exact redirect URI with `deploy cloudflare --extra-redirect-uri <uri>` (repeatable; sets the `EXTRA_REDIRECT_URIS` variable, comma or space separated).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tao-clstr/icloud-mcp-server)

The button creates the Worker from this repository; add the secrets `ICLOUD_APPLE_ID`, `ICLOUD_APP_PASSWORD` and `OWNER_CODE` afterwards (the CLI above does it for you).
</details>

<details>
<summary><b>claude.ai from your Mac (tunnel)</b></summary>

```bash
npx -y icloud-mcp-server serve --tunnel tailscale
```

Serves the connector (native backend by default on a Mac) behind a stable HTTPS address (Tailscale Funnel by default, a named Cloudflare tunnel with `--tunnel cloudflare`). Add the URL in Settings, Connectors, with the pairing code shown in the terminal. `install-service` keeps it running at login; `status` prints the URL.
</details>

<details>
<summary><b>claude.ai from your own server (VPS, Docker)</b></summary>

```bash
git clone https://github.com/tao-clstr/icloud-mcp-server.git && cd icloud-mcp-server
npm ci && npm run build && node dist/index.js deploy vps --domain mcp.example.com
cd icloud-mcp-vps && docker compose up -d --build
docker compose exec -it icloud-mcp node dist/index.js setup --mode vps
```

Then add `https://mcp.example.com/mcp` in Settings, Connectors, with the pairing code. It needs your real Apple ID password and a new 2FA code about every 1 to 2 months: read [VPS mode (Docker)](#vps-mode-docker) first.
</details>

<details>
<summary><b>Claude Desktop</b></summary>

```bash
npx -y icloud-mcp-server setup
```

On a Mac this uses the native backend: no password. Copy the printed block into `claude_desktop_config.json`:

```json
{"mcpServers":{"icloud":{"command":"npx","args":["-y","icloud-mcp-server","stdio"]}}}
```

Grant Full Disk Access to Claude Desktop (and reopen it) to read Mail, Notes, Messages, Safari and the other private databases. On Windows and Linux add `"env":{"ICLOUD_APPLE_ID":"...","ICLOUD_APP_PASSWORD":"..."}`: only the iCloud backend exists there.
</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
# Mac (native backend, no password; add --read-only after "stdio" for read-only)
claude mcp add apple -- npx -y icloud-mcp-server stdio

# Windows / Linux (iCloud backend)
claude mcp add icloud --env ICLOUD_APPLE_ID=you@example.com --env ICLOUD_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx --env ICLOUD_MCP_READ_ONLY=1 -- npx -y icloud-mcp-server stdio
```
</details>

<details>
<summary><b>Cursor and VS Code</b></summary>

Add the same `mcpServers` block as Claude Desktop to `~/.cursor/mcp.json` (Cursor) or `.vscode/mcp.json` (VS Code, key `servers`).
</details>

<details>
<summary><b>Codex</b></summary>

```bash
codex mcp add icloud --env ICLOUD_APPLE_ID=you@example.com --env ICLOUD_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx -- npx -y icloud-mcp-server stdio
```
</details>

## Security & privacy

- **Runs where you choose.** On your Mac, in your own Cloudflare account or on your own server (Docker). No server of ours exists; no telemetry.
- **macOS permissions (native).** Full Disk Access for the apps that keep private databases (table in [Permissions](#permissions)); Calendars, Reminders, Contacts and Photos by prompt; Automation on the first AppleScript write. macOS attaches each permission to the app that launches the server (Terminal, Claude Desktop, Cursor), not to this package. Revoke any of them in System Settings, Privacy & Security.
- **Sending, running, deleting and writing files are off by default on the native backend.** `mail_send` and `messages_send` (`--allow-send`), `shortcuts_run` (`--allow-shortcut-run`), `photos_trash` (`--allow-photos-delete`), the iCloud Drive writes (`--allow-files-write`) and `iwork_export` (`--allow-iwork-export`) are not even listed unless you start with the flag or set its key in the config. Flags are never saved. See [Optional switches](#optional-switches).
- **Reads private databases.** The native backend opens the local databases of Mail, Notes, Messages, Photos, Safari, Voice Memos, Books, Podcasts and Maps read-only; nothing is copied or uploaded by this server, but your assistant sees whatever its tool calls return, including photos when it asks to see them.
- **Credentials (iCloud, Cloudflare and VPS modes only).** macOS Keychain (written through `security`, never on a command line). On Cloudflare they are Worker secrets, never put in tokens or in the OAuth store. In the VPS mode they, and the Apple session, are AES-256-GCM files on the data volume; see [VPS mode (Docker)](#vps-mode-docker) for the container hardening and what the mode needs from you (your real Apple ID password).
- **Owner only.** Connecting claude.ai needs a pairing code that only you see (terminal or deploy output). Five wrong codes from one address lock it for 15 minutes.
- **OAuth 2.1** with PKCE, dynamic client registration, refresh-token rotation, redirects limited to claude.ai and loopback.
- **Read-only mode.** `--read-only`, `ICLOUD_MCP_READ_ONLY=1` or `READ_ONLY=1` on the Worker: the writing tools disappear (9 on the iCloud backend; 117 tools remain on the native one with `--toolsets all`, 26 in the default core).
- **Confirmation before writes.** Every writing tool carries MCP annotations (`readOnlyHint`, `destructiveHint`), so clients ask before sending, deleting or changing. The CLI needs `--yes` for `mail send` and `calendar create`.
- **Prompt injection.** An email, a note or a message can contain text written to steer your assistant. Keep read-only on if you let it read untrusted mail, and read what it proposes before approving a send.
- **Terms of use.** The iCloud backend uses Apple's standard IMAP, CalDAV and CardDAV with an app-specific password, as other mail clients do; the native backend uses the apps on your Mac. The VPS mode also uses Apple's unofficial web endpoints, like a browser (pyicloud). It is not an Apple product.

Report a vulnerability: see [SECURITY.md](SECURITY.md).

## CLI

The same verbs work across this series of servers.

| Command | What it does |
|---|---|
| `setup` | On a Mac: show what the native backend gives, trigger the permission prompts, say what to accept, offer the toolsets to load, print client configs, offer Cloudflare. Apple ID and app-specific password only for Cloudflare or `--backend icloud` (`--yes`: no questions, prints what is left to do by hand) |
| `grant <app>` | Show the macOS permission prompt for one app (Calendar, Reminders, Contacts, Photos) from your terminal |
| `serve` | Serve the claude.ai connector from your Mac over a tunnel |
| `install-service` / `uninstall-service` | Keep `serve` running at login (macOS LaunchAgent, logs in `~/Library/Logs`) |
| `status` | What runs, and the URL to paste in claude.ai |
| `deploy cloudflare` | Deploy to your free Cloudflare account |
| `deploy vps` | Write a Docker Compose folder for the [VPS mode](#vps-mode-docker) with a fresh `.env`; deploys nothing (`--out`, `--proxy caddy\|tailscale\|cloudflare\|none`, `--domain`, `--image`, `--force`, `--print`) |
| `setup --mode vps` | One-time Apple sign-in in the container's console (password, 2FA code). Alias of `vps setup` |
| `vps serve`, `vps stdio`, `vps status`, `vps pairing-code`, `vps logout`, `vps healthcheck` | Run and manage the VPS mode (`serve --mode vps` is an alias of `vps serve`) |
| `stdio`, `serve` | `--backend icloud\|apple-native`, `--read-only`, `--allow-send`, `--toolsets`, and the [native switches](#optional-switches) |
| `mail`, `calendar`, `contacts`, `reminders` | Use your accounts from the terminal, no AI needed (`--json`) |

## FAQ

**How do I connect iCloud to Claude?**
On a Mac, run `npx -y icloud-mcp-server setup`, accept the macOS permissions it lists, and paste the printed config in Claude Desktop: no password. For claude.ai without your Mac on, run `deploy cloudflare` (needs an app-specific password) and add the URL as a custom connector.

**How do I connect Apple Notes to Claude?**
On a Mac, run `npx -y icloud-mcp-server setup`, give Full Disk Access to the app that runs the server (Terminal or Claude Desktop), and paste the config. Claude then gets `notes_search`, `notes_read`, `notes_create`, `notes_append` and more. Notes is native only: it does not work on Windows, Linux or the Cloudflare Worker.

**How do I let Claude read my iMessages?**
Same setup on a Mac. Full Disk Access lets the server read the Messages database; you get `messages_search`, `messages_read`, `messages_list_chats`. Sending (`messages_send`) is not listed unless you start with `--allow-send`.

**Can Claude see my photos?**
Yes, on a Mac. `photos_view` returns 1 to 6 photos as images (JPEG, 1568 px on the long side by default) that Claude looks at in the conversation. Grant Photos access (a prompt) and, for people names, keywords and places, Full Disk Access. Whatever Claude looks at is sent to your assistant provider like any other tool result, so ask only for the photos you want it to see. See [Photos](#photos).

**Can it search text inside images?**
Yes, two ways. `photos_search_text` and `photos_search` (`text`) use the text Photos already recognised in your pictures (instant, approximate). `photos_search_text` then runs Apple Vision OCR on your Mac, offline, on a limited batch of new images per call (40 by default) and caches the text; `photos_read_text` gives the exact text of specific photos. Photos that exist only in iCloud are skipped unless you allow the download.

**Can it run my Shortcuts?**
It can list them. Running one (`shortcuts_run`) is off by default: start with `--allow-shortcut-run` (any shortcut) or `--allow-shortcut-run=Name1,Name2` (only those), and Claude must pass `confirm`. A shortcut can do anything you built into it, so allow only the ones you trust. Not yet run against a real shortcut in our tests.

**What about HomeKit and Health?**
There is no direct access. Home and Health data is reachable only through your own Shortcuts (for example a shortcut that reads a Health value or switches a light), run with `--allow-shortcut-run`; macOS may ask its own permissions the first time.

**Is anything deleted?**
Nothing is permanently deleted by a tool from the new apps. Photos can only move items to Recently Deleted (`photos_trash`, off unless `--allow-photos-delete`, with `confirm`); iCloud Drive has no delete tool, and its write tools (`--allow-files-write`) only create new files and folders. The older tools can delete: `calendar_delete_event` and `reminders_delete`. Turn on `--read-only` to remove every write.

**Does it work on a 50,000-photo library?**
It was measured on 25 518 items: 75 to 340 ms per search, 130 to 180 ms for `photos_view`. We have not tested 50 000. Search results come from the library database and are paged, and candidate lists are capped at 20 000 ids (`idsCapped` is set when that happens), so expect it to scale but check `idsCapped` on very broad queries. OCR over a large scope is the slow part and is done in batches.

**Which apps can't be reached?**
Find My (encrypted, no API), Journal (no readable data), Freeform (proprietary format; only your own Shortcuts can write to it). Safari, Books and Podcasts are read-only; Mail rules and VIPs, and Reminders sub-tasks and tags, are read-only. See [Not possible, and why](#not-possible-and-why).

**Is there a maintained alternative to supermemoryai/apple-mcp?**
Yes, this repo covers the same apps (see the table below). It is MIT and maintained, while `supermemoryai/apple-mcp` is archived.

**Does it work with Gmail accounts in Mail?**
On a Mac, yes: the native backend reads every account configured in Mail.app (iCloud, Gmail, Exchange, IMAP, On My Mac), with no password or OAuth. The iCloud backend only sees an @icloud.com or @me.com mailbox.

**Why does macOS ask for Full Disk Access?**
Mail, Notes, Messages, Safari, Voice Memos, Books, Podcasts, Maps and iCloud Drive keep their data in places macOS protects, and Photos and Reminders have extra data there. Reading them needs Full Disk Access, granted to the app that launches the server, not to this package. Without it, those tools answer with the exact steps; Calendar, Reminders, Contacts and Photos also use their own prompts.

**How do I connect my calendar to ChatGPT or Cursor?**
Cursor: use the stdio config above. ChatGPT: deploy the Cloudflare Worker and add its `/mcp` URL as a custom MCP connector.

**Is it free?**
Yes. The server is MIT. The Cloudflare Free plan costs $0 and the limits are far above personal use.

**Is my data sent anywhere?**
No server of ours is involved. Your assistant provider sees whatever results your assistant asks for, as with any connector.

**Does it work on Windows and Linux?**
The iCloud backend does (local stdio and the Cloudflare Worker): Mail, Calendar, Contacts, Reminders. On a Linux server, the [VPS mode (Docker)](#vps-mode-docker) adds iCloud Notes, Photos and iCloud Drive. The native backend (Messages, Music, Safari, Shortcuts, Voice Memos and the rest, all accounts) is macOS only. The Keychain is Mac only; elsewhere use environment variables.

**Can I run it on a VPS / Linux / Docker?**
Yes: the VPS mode runs in one Docker container (Node server plus a Python sidecar built on pyicloud) for `linux/amd64` and `linux/arm64`. It gives Claude your iCloud Reminders, Notes, Photos and iCloud Drive, and Mail, Calendar and Contacts if you add an app-specific password, from claude.ai or any remote MCP client, with every computer off. It is not a drop-in for the Mac mode. It signs in with your real Apple ID password (app-specific passwords are refused by the web services), needs a 2FA code again about every 1 to 2 months, and relies on endpoints Apple does not document and can change. It does not read Messages, Voice Memos, or accounts that are not iCloud. Start with [VPS mode (Docker)](#vps-mode-docker).

**Can I access Voice Memos without a Mac?**
No, as far as we know. Recordings are not on icloud.com or in iCloud for Windows, and we found no other way for a server to read them. On a Mac, the `voice-memos` toolset reads the recordings that the Mac has synced (and a transcript only if macOS stored one). Messages needs a real Mac too.

**Can I use it without my Mac on?**
Yes. The Cloudflare Worker gives Mail, Calendar, Contacts and Reminders (18 tools); the [VPS mode](#vps-mode-docker) adds Notes, Photos and iCloud Drive on your own server, at the cost of your real Apple ID password and a periodic 2FA code.

**Why can't the iCloud backend read my iCloud mail?**
iCloud Mail needs an @icloud.com or @me.com mailbox. If your Apple ID is a Gmail address, calendar, contacts and reminders still work. On a Mac, the native backend reads any account in Mail.

**Why are my Reminders empty?**
Over CalDAV (iCloud backend), reminders upgraded to Apple's newer format are not exposed. On a Mac, the native backend sees every list of every account; the [VPS mode](#vps-mode-docker) reads them through the iCloud web services. Photos, Notes and iCloud Drive files need the native backend or the VPS mode; Music is native only.

**How is it different from other Apple and iCloud MCP servers?**

Figures from each repository's page, Dec 2026. Open an issue if one is out of date.

| | Stars | Maintained | Notes / Messages | Remote, always on | Windows / Linux | Install |
|---|---|---|---|---|---|---|
| **This repo** | new | yes | Notes yes (Mac native, or VPS mode); Messages Mac only; Mail, Calendar, Contacts, Reminders, Photos, Music, iCloud Drive, Safari and more too | yes (Cloudflare Worker, or your own server in Docker; iCloud only) | iCloud backend; Notes, Photos and iCloud Drive in the VPS mode | `npx -y icloud-mcp-server setup` |
| [supermemoryai/apple-mcp](https://github.com/supermemoryai/apple-mcp) | 3,113 | **archived**, last push 2025-08-11, MIT | yes (also Mail, Calendar, Reminders, Contacts, Maps) | no | macOS | Smithery or manual with bun |
| [MrGo2/icloud-mcp](https://github.com/MrGo2/icloud-mcp) | 104 | yes, MIT | no | API key | cloud mode | one command |
| [ThomasCrouzet/icloud-mcp](https://github.com/ThomasCrouzet/icloud-mcp) | 10 | yes, MIT | no | no | Calendar, Contacts, Mail on Linux; Reminders, Drive, Photos need macOS | `icloud-mcp setup` |
| [mike-tih/icloud-mcp](https://github.com/mike-tih/icloud-mcp) | 14 | yes, MIT | no | no, local only | yes | manual config |
| [russellkmoore/icloud-mcp](https://github.com/russellkmoore/icloud-mcp) | 2 | last push 2026-09, MIT | no | Cloudflare Worker | yes | manual deploy |
| [sweetrb/apple-notes-mcp](https://github.com/sweetrb/apple-notes-mcp) | 219 | yes, MIT | Notes only | no | macOS only | npm package |
| [anipottsbuilds/imessage-mcp](https://github.com/anipottsbuilds/imessage-mcp) | 35 | yes, MIT | iMessage only, read-only | no | macOS only (Node 24.16+) | `npx` |

Checked on `supermemoryai/apple-mcp` (Dec 2026): its maintainer wrote in [issue #58](https://github.com/supermemoryai/apple-mcp/issues/58) that he "couldn't figure out a reliable way to make the applescripts query work in under 10 seconds"; its server code (`index.ts`, `tools.ts`) uses only the stdio transport and declares no MCP tool annotations (no `annotations` or `readOnlyHint`).

This repo is a maintained alternative to `supermemoryai/apple-mcp`. It covers the same Apple apps (Notes, Messages, Mail, Calendar, Reminders, Contacts) plus Music, Photos (including viewing images), iCloud Drive, Safari, Voice Memos, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote and Maps. Its native backend reads the local databases of Mail, Notes and Messages rather than relying on AppleScript alone, every tool has MCP annotations, there is a read-only mode, and sending mail or messages is off by default. It also adds an always-on Cloudflare Worker for iCloud. If you only need Notes or only iMessage, the single-app servers above are lighter.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Tests never touch a real account or a real Apple app: `npm test`.

## Credits

- [pyicloud](https://github.com/timlaing/pyicloud) (MIT, Copyright (c) 2025 The PyiCloud Authors) is embedded in the VPS mode's sidecar and its Docker image; see [NOTICE](NOTICE).
- [icloudpd](https://github.com/icloud-photos-downloader/icloud_photos_downloader) is the reference we read for how long an iCloud web session stays trusted. No code of it is used.
- [github/github-mcp-server](https://github.com/github/github-mcp-server) is the model for the toolsets. The native backend comes from the apple-mcp project (MIT, `src/native/LICENSE`).

## More from the series

More local-first MCP servers for the apps you already use are on the way; they share the same commands (`setup`, `serve`, `install-service`, `status`).

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=tao-clstr/icloud-mcp-server&type=Date)](https://star-history.com/#tao-clstr/icloud-mcp-server&Date)

## License

[MIT](LICENSE)
