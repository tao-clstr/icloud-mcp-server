// Toolsets: named groups of tools, so a client loads a small core by default and the rest on demand.
// The model is the one of github/github-mcp-server (toolsets, `--toolsets`, `GITHUB_TOOLSETS`, dynamic discovery):
// https://github.com/github/github-mcp-server . Nothing here imports another module: it is plain data and pure functions,
// safe to import from the CLI, the config file code and the tests.
//
// Rules
//  - Every tool the server can expose belongs to exactly ONE toolset (checked by test/toolsets.test.ts against the real modules).
//  - `default` is the core: always loaded. `all` is every toolset. Anything else is a name below.
//  - A toolset only decides what is LOADED. Whether a loaded tool is exposed still depends on --read-only (writes hidden),
//    --apps / --disable-apps (app filter) and the opt-in switches (--allow-send, --allow-files-write, ...).

export interface ToolsetInfo {
  /** kebab-case */
  id: string;
  /** One line. */
  description: string;
}

/** The special names accepted next to the toolset ids. */
export const TOOLSET_DEFAULT = "default";
export const TOOLSET_ALL = "all";

export const TOOLSETS: readonly ToolsetInfo[] = [
  { id: "default", description: "Core, always loaded: everyday mail, calendar, contacts, reminders, notes, messages and photos tools, plus apple_status and the toolsets_* tools." },
  { id: "status", description: "One status and permission check per app (apple_status already summarizes all of them in one call)." },
  { id: "mail-extras", description: "Mail rules, VIP senders and message attachments (list, export, view)." },
  { id: "messages-extras", description: "Messages: chat details, group chats, tapbacks and attachments (list, export, view)." },
  { id: "notes-extras", description: "Notes: folders, replace and move, shared notes, attachments, tables, tags and pinned notes." },
  { id: "reminders-extras", description: "Reminders: delete, new lists, sub-tasks, tags, smart lists, flagged, sections, attachments and shared lists." },
  { id: "contacts-extras", description: "Contacts: groups and group members, contact photos (view and replace)." },
  { id: "photos-advanced", description: "Photos: OCR text search, people, folders, memories, duplicates, library stats, export, import, album and favorite edits, and trash (trash needs --allow-photos-delete)." },
  { id: "music", description: "Music: now playing, library search, playlists, playback control and playlist edits." },
  { id: "files", description: "iCloud Drive: browse, search, read text, info, download; create files and folders and copy in with --allow-files-write." },
  { id: "safari", description: "Safari: bookmarks, reading list, history, top sites, iCloud tabs and tab groups (read only)." },
  { id: "voice-memos", description: "Voice Memos: list, search, stored transcripts and audio export." },
  { id: "shortcuts", description: "Shortcuts: list shortcuts and folders; run them with --allow-shortcut-run." },
  { id: "books", description: "Books: library, collections, highlights and notes." },
  { id: "podcasts", description: "Podcasts: followed shows, episodes, Up Next queue and search." },
  { id: "iwork", description: "Pages, Numbers and Keynote: find, info, text, preview; export with --allow-iwork-export." },
  { id: "maps", description: "Maps: favorites, guides, recents and search in your own places." },
];

/** Tools of each toolset, by public (snake_case) name. `mail_mark_read` is the served name of the native `mail_set_seen`. */
export const TOOLSET_TOOLS: Readonly<Record<string, readonly string[]>> = {
  default: [
    "mail_search", "mail_read", "mail_create_draft", "mail_mark_read", "mail_list_folders", "mail_move", "mail_send",
    "calendar_list_calendars", "calendar_list_events", "calendar_search_events", "calendar_get_event", "calendar_create_event", "calendar_update_event", "calendar_find_free_time", "calendar_delete_event",
    "contacts_search", "contacts_get", "contacts_create", "contacts_update",
    "reminders_list_lists", "reminders_list", "reminders_get", "reminders_create", "reminders_update", "reminders_complete",
    "notes_list", "notes_search", "notes_read", "notes_create", "notes_append",
    "messages_list_chats", "messages_read", "messages_search", "messages_send",
    "photos_list_albums", "photos_search", "photos_get_asset", "photos_view",
    "apple_status", "toolsets_list", "toolsets_enable",
  ],
  status: [
    "messages_status", "notes_status", "reminders_status", "calendar_status", "contacts_status", "photos_status", "music_status", "mail_status",
    "files_status", "safari_status", "voicememos_status", "shortcuts_status", "books_status", "podcasts_status", "iwork_status", "maps_status",
  ],
  "mail-extras": ["mail_list_rules", "mail_list_vips", "mail_list_attachments", "mail_export_attachment", "mail_view_attachment"],
  "messages-extras": ["messages_get_chat", "messages_list_group_chats", "messages_get_tapbacks", "messages_get_attachments", "messages_export_attachment", "messages_view_attachment"],
  "notes-extras": [
    "notes_list_folders", "notes_update", "notes_move", "notes_list_shared", "notes_list_attachments", "notes_export_attachment", "notes_view_attachment",
    "notes_read_table", "notes_list_tags", "notes_list_pinned",
  ],
  "reminders-extras": [
    "reminders_delete", "reminders_create_list", "reminders_list_subtasks", "reminders_list_tags", "reminders_list_by_tag", "reminders_list_smart_lists",
    "reminders_get_smart_list_items", "reminders_list_flagged", "reminders_list_sections", "reminders_list_with_attachments", "reminders_list_shared", "reminders_database_info",
  ],
  "contacts-extras": ["contacts_list_groups", "contacts_list_group_members", "contacts_add_to_group", "contacts_get_photo", "contacts_set_photo"],
  "photos-advanced": [
    "photos_search_text", "photos_read_text", "photos_list_people", "photos_list_folders", "photos_list_memories", "photos_find_duplicates", "photos_library_stats",
    "photos_export", "photos_import", "photos_create_album", "photos_add_to_album", "photos_remove_from_album", "photos_set_favorite", "photos_trash",
  ],
  music: ["music_now_playing", "music_search_library", "music_list_playlists", "music_playlist_tracks", "music_playback", "music_play", "music_create_playlist", "music_add_to_playlist"],
  files: ["files_list", "files_search", "files_get_info", "files_read_text", "files_download", "files_write_text", "files_make_folder", "files_copy_in"],
  safari: ["safari_list_bookmarks", "safari_search_bookmarks", "safari_list_reading_list", "safari_search_history", "safari_top_sites", "safari_list_icloud_tabs", "safari_list_tab_groups"],
  "voice-memos": ["voicememos_list", "voicememos_search", "voicememos_get_transcript", "voicememos_export"],
  shortcuts: ["shortcuts_list", "shortcuts_list_folders", "shortcuts_run"],
  books: ["books_list_library", "books_get_book", "books_list_collections", "books_get_highlights", "books_search_highlights"],
  podcasts: ["podcasts_list_shows", "podcasts_list_episodes", "podcasts_search", "podcasts_get_queue", "podcasts_get_episode"],
  iwork: ["iwork_find", "iwork_get_info", "iwork_read_text", "iwork_get_preview", "iwork_export"],
  maps: ["maps_list_favorites", "maps_list_guides", "maps_get_guide", "maps_list_recents", "maps_search_places"],
};

/** Opt-in switch (launch flag and config key) that a gated tool needs on top of its toolset being loaded. */
export const TOOL_SWITCH: Readonly<Record<string, string>> = {
  mail_send: "--allow-send (config allowSend)",
  messages_send: "--allow-send (config allowSend)",
  photos_trash: "--allow-photos-delete (config allowPhotosDelete)",
  files_write_text: "--allow-files-write (config allowFilesWrite)",
  files_make_folder: "--allow-files-write (config allowFilesWrite)",
  files_copy_in: "--allow-files-write (config allowFilesWrite)",
  shortcuts_run: "--allow-shortcut-run (config allowShortcutRun)",
  iwork_export: "--allow-iwork-export (config allowIworkExport)",
};

export const TOOLSET_IDS: readonly string[] = TOOLSETS.map((t) => t.id);
/** Names accepted by `--toolsets`, ICLOUD_MCP_TOOLSETS and the config key: the ids plus `all` (`default` is an id). */
export const TOOLSET_NAMES: readonly string[] = [...TOOLSET_IDS, TOOLSET_ALL];

const OWNER = new Map<string, string>();
for (const [id, tools] of Object.entries(TOOLSET_TOOLS)) for (const t of tools) if (!OWNER.has(t)) OWNER.set(t, id);

/** The toolset a tool belongs to, or undefined for a name no toolset lists. */
export function toolsetOf(tool: string): string | undefined {
  return OWNER.get(tool);
}

/** Every tool name a toolset lists (not only those currently exposed). */
export function toolsOfToolset(id: string): readonly string[] {
  return TOOLSET_TOOLS[id] ?? [];
}

export function describeToolset(id: string): string | undefined {
  return TOOLSETS.find((t) => t.id === id)?.description;
}

/** The ids to load for a selection: the core is always in; `all` adds every toolset; unknown names are ignored (validate first). */
export function resolveToolsets(selection: readonly string[] | undefined): Set<string> {
  const out = new Set<string>([TOOLSET_DEFAULT]);
  for (const raw of selection ?? []) {
    const s = raw.trim().toLowerCase();
    if (s === TOOLSET_ALL) for (const id of TOOLSET_IDS) out.add(id);
    else if (TOOLSET_IDS.includes(s)) out.add(s);
  }
  return out;
}

/** Splits `a, b,c` (or a list of such strings) into lowercase unique names; throws nothing: callers validate. */
export function splitToolsetNames(input: string | readonly string[]): string[] {
  const raw = (typeof input === "string" ? [input] : [...input]).flatMap((s) => s.split(",")).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return [...new Set(raw)];
}

/** The names of `list` that are not a toolset id nor `all`. */
export function unknownToolsets(list: readonly string[]): string[] {
  return list.filter((n) => !TOOLSET_NAMES.includes(n));
}
