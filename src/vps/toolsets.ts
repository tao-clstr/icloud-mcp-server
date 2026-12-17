/* VPS mode toolsets: the same ids as the Mac mode (src/native/toolsets.ts), restricted to what the sidecar can do.
 * Plain data and pure functions. Every VPS tool (src/vps/tools.ts) belongs to exactly ONE toolset (checked by test).
 * `default` is the core and is always loaded; the 18 common tools of src/mcp.ts are part of it. */

export interface VpsToolsetInfo { id: string; description: string }

export const VPS_TOOLSET_DEFAULT = 'default';
export const VPS_TOOLSET_ALL = 'all';

export const VPS_TOOLSETS: readonly VpsToolsetInfo[] = [
  { id: 'default', description: 'Core, always loaded: everyday mail, calendar, contacts and reminders tools, notes, photos, account_status and the toolsets_* tools.' },
  { id: 'notes-extras', description: 'Notes: folders, replace the text of a note, move a note to Recently Deleted.' },
  { id: 'reminders-extras', description: 'Reminders: delete, new lists, sub-tasks and tags.' },
  { id: 'photos-advanced', description: 'Photos: signed download links for originals, and import into the library.' },
  { id: 'files', description: 'iCloud Drive: browse, search, read text, info, download links; create files and folders with ICLOUD_MCP_ALLOW_FILES_WRITE=1.' },
];

/** The 18 tools of src/mcp.ts (the common ones). Mail, calendar and contacts only exist with an app-specific password. */
export const COMMON_TOOLS: readonly string[] = [
  'mail_list_folders', 'mail_search', 'mail_read', 'mail_mark_read', 'mail_move', 'mail_create_draft', 'mail_send',
  'calendar_list_calendars', 'calendar_list_events', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event',
  'contacts_search', 'contacts_get', 'contacts_create', 'contacts_update',
  'reminders_list_lists', 'reminders_list',
];

/** Common tools that change something (hidden in read-only mode). */
export const COMMON_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'mail_mark_read', 'mail_move', 'mail_create_draft', 'mail_send', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event', 'contacts_create', 'contacts_update',
]);

/** Tools of each toolset, by public (snake_case) name. */
export const VPS_TOOLSET_TOOLS: Readonly<Record<string, readonly string[]>> = {
  default: [
    ...COMMON_TOOLS,
    'account_status', 'toolsets_list', 'toolsets_enable',
    'photos_list_albums', 'photos_search', 'photos_get_asset', 'photos_view',
    'notes_list', 'notes_search', 'notes_read', 'notes_create',
    'reminders_get', 'reminders_create', 'reminders_update', 'reminders_complete',
  ],
  'notes-extras': ['notes_list_folders', 'notes_update', 'notes_trash'],
  'reminders-extras': ['reminders_list_subtasks', 'reminders_list_tags', 'reminders_list_by_tag', 'reminders_delete', 'reminders_create_list'],
  'photos-advanced': ['photos_download', 'photos_import'],
  files: ['files_list', 'files_search', 'files_get_info', 'files_read_text', 'files_download', 'files_write_text', 'files_make_folder'],
};

/** Opt-in switch that a gated tool needs on top of its toolset being loaded. */
export const VPS_TOOL_SWITCH: Readonly<Record<string, string>> = {
  mail_send: 'ICLOUD_MCP_ALLOW_SEND (not 0)',
  files_write_text: 'ICLOUD_MCP_ALLOW_FILES_WRITE=1',
  files_make_folder: 'ICLOUD_MCP_ALLOW_FILES_WRITE=1',
};

export const VPS_TOOLSET_IDS: readonly string[] = VPS_TOOLSETS.map((t) => t.id);
/** Names accepted by ICLOUD_MCP_TOOLSETS: the ids plus `all`. */
export const VPS_TOOLSET_NAMES: readonly string[] = [...VPS_TOOLSET_IDS, VPS_TOOLSET_ALL];

const OWNER = new Map<string, string>();
for (const [id, tools] of Object.entries(VPS_TOOLSET_TOOLS)) for (const t of tools) if (!OWNER.has(t)) OWNER.set(t, id);

/** The toolset a tool belongs to, or undefined for a name no toolset lists. */
export function vpsToolsetOf(tool: string): string | undefined { return OWNER.get(tool); }

export function describeVpsToolset(id: string): string | undefined { return VPS_TOOLSETS.find((t) => t.id === id)?.description; }

/** The ids to load for a selection: the core is always in; `all` adds every toolset; unknown names are ignored (validate first). */
export function resolveVpsToolsets(selection: readonly string[] | undefined): Set<string> {
  const out = new Set<string>([VPS_TOOLSET_DEFAULT]);
  for (const raw of selection ?? []) {
    const s = raw.trim().toLowerCase();
    if (s === VPS_TOOLSET_ALL) for (const id of VPS_TOOLSET_IDS) out.add(id);
    else if (VPS_TOOLSET_IDS.includes(s)) out.add(s);
  }
  return out;
}

/** The names of `list` that are not a toolset id nor `all`. */
export function unknownVpsToolsets(list: readonly string[]): string[] { return list.filter((n) => !VPS_TOOLSET_NAMES.includes(n)); }
