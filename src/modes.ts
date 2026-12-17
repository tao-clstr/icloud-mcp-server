/* The three ways to run the server, described for `setup` and the README. Modes can be combined on a Mac.
 * Also the catalogue of native apps (valid names, what each gives, which macOS permission it needs) and the optional switches. */
import { UserError } from './types.js';
import { DB_PATH_APPS, EXPORT_DIR_APPS, normalizeUserPath } from './native/config.js';
import { TOOLSET_ALL, TOOLSET_DEFAULT, TOOLSET_IDS, TOOLSET_NAMES, TOOLSETS, TOOLSET_TOOLS, splitToolsetNames, unknownToolsets } from './native/toolsets.js';

export type Platform = 'macos' | 'windows' | 'linux';

export function detectPlatform(p: NodeJS.Platform = process.platform): Platform {
  if (p === 'darwin') return 'macos';
  if (p === 'win32') return 'windows';
  return 'linux';
}

export interface ModeInfo {
  id: 'mac' | 'cloudflare' | 'local';
  title: string;
  text: string;
  recommended: boolean;
}

export function listModes(platform: Platform): ModeInfo[] {
  const mac: ModeInfo = {
    id: 'mac',
    title: 'On your Mac (default)',
    text: "direct access to every account in Apple's apps (Mail, Calendar, Contacts, Reminders, Notes, Messages, Photos, Music, Files and iCloud Drive, Safari, Voice Memos, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote, Maps), no app password. Runs while your Mac is on.",
    recommended: false,
  };
  const cloudflare = (recommended: boolean): ModeInfo => ({
    id: 'cloudflare',
    title: 'Everywhere, no computer left on',
    text: 'deploy to your own free Cloudflare account (iCloud only: Mail, Calendar, Contacts, Reminders).',
    recommended,
  });
  const local: ModeInfo = {
    id: 'local',
    title: 'Local, any OS',
    text: 'iCloud access from the command line and over stdio for desktop MCP clients (Mail, Calendar, Contacts, Reminders). Runs while your computer is on.',
    recommended: false,
  };
  return platform === 'macos' ? [mac, cloudflare(false), local] : [cloudflare(true), local];
}

/** Plain-text description of the modes available on this platform, for `setup`. Ends with the Cloudflare question unless `ask` is false. */
export function describeModes(platform: Platform, opts: { ask?: boolean } = {}): string {
  const lines: string[] = ['Ways to use this server (they can be combined on a Mac):', ''];
  let n = 1;
  for (const m of listModes(platform)) {
    const ask = m.id === 'cloudflare' && opts.ask !== false ? ' Do it now? (y/n)' : '';
    lines.push(`  ${n++}. ${m.title}${m.recommended ? ' (Recommended)' : ''}: ${m.text}${ask}`);
  }
  return lines.join('\n');
}

/** The Cloudflare question defaults to yes on Windows and Linux, no on a Mac. */
export function cloudflareDefault(platform: Platform): boolean {
  return platform !== 'macos';
}

/** One line per app for a passive status report, plus what is missing. */
export function formatNativeStatus(list: { app: string; available: boolean; permission: string; detail: string; fix?: string }[]): string[] {
  const lines: string[] = [];
  const missing: string[] = [];
  for (const s of list) {
    const label = nativeStatusLabel(s);
    const ok = label === 'ready';
    lines.push(`  ${s.app}: ${label} (${s.permission}) ${s.detail}`.trimEnd());
    if (!ok && s.fix) lines.push(`      fix: ${s.fix}`);
    if (!ok) missing.push(s.app);
  }
  if (missing.length) lines.push(`Missing or unverified: ${missing.join(', ')}`);
  return lines;
}

/** Every native app id, in display order. Valid values for `--apps`, `--disable-apps` and ICLOUD_MCP_APPS. */
export const NATIVE_APP_IDS = ['messages', 'notes', 'reminders', 'calendar', 'contacts', 'photos', 'music', 'mail', 'files', 'safari', 'voicememos', 'shortcuts', 'books', 'podcasts', 'iwork', 'maps'] as const;
export type NativeAppId = (typeof NATIVE_APP_IDS)[number];

/** Parses `a,b,c` (or a list of such strings): trims, lowercases, drops duplicates, rejects unknown names with the valid list. */
export function parseAppList(input: string | readonly string[], source = '--apps'): NativeAppId[] {
  const raw = (typeof input === 'string' ? [input] : [...input]).flatMap((s) => s.split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (raw.length === 0) throw new UserError(`${source} needs at least one app. Valid apps: ${NATIVE_APP_IDS.join(', ')}`);
  const bad = raw.filter((a) => !(NATIVE_APP_IDS as readonly string[]).includes(a));
  if (bad.length) throw new UserError(`${source}: unknown app ${bad.map((b) => `"${b}"`).join(', ')}. Valid apps: ${NATIVE_APP_IDS.join(', ')}`);
  return [...new Set(raw)] as NativeAppId[];
}

/** Parses a toolset selection (`a,b`, or a list of such strings): trims, lowercases, drops duplicates, rejects unknown names with the valid list.
 *  `default` is the core and is always loaded, so it is accepted and kept as given; `all` loads everything. Empty input is an error. */
export function parseToolsetList(input: string | readonly string[], source = '--toolsets'): string[] {
  const names = splitToolsetNames(input);
  if (names.length === 0) throw new UserError(`${source} needs at least one toolset. Valid: ${TOOLSET_NAMES.join(', ')}`);
  const bad = unknownToolsets(names);
  if (bad.length) throw new UserError(`${source}: unknown toolset ${bad.map((b) => `"${b}"`).join(', ')}. Valid toolsets: ${TOOLSET_NAMES.join(', ')} (default is the core, always loaded; all loads everything)`);
  return names;
}

/** The toolsets `setup` offers to tick: every one but the core, numbered from 1, with its tool count. */
export function setupToolsetChoices(): { n: number; id: string; tools: number; description: string }[] {
  return TOOLSETS.filter((t) => t.id !== TOOLSET_DEFAULT).map((t, i) => ({ n: i + 1, id: t.id, tools: TOOLSET_TOOLS[t.id]?.length ?? 0, description: t.description }));
}

/** Turns what the user typed at the setup prompt (numbers and/or names, `all`, empty = none) into toolset ids. Throws a UserError on junk. */
export function parseSetupToolsetAnswer(answer: string): string[] {
  const choices = setupToolsetChoices();
  const tokens = answer.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0 || tokens.includes('none') || tokens.includes('default')) return [];
  if (tokens.includes(TOOLSET_ALL)) return [TOOLSET_ALL];
  const out: string[] = [];
  for (const t of tokens) {
    const byNumber = /^\d+$/.test(t) ? choices.find((c) => c.n === Number(t)) : undefined;
    const id = byNumber?.id ?? (TOOLSET_IDS.includes(t) && t !== TOOLSET_DEFAULT ? t : undefined);
    if (!id) throw new UserError(`"${t}" is not a toolset number or name. Numbers: 1-${choices.length}; names: ${choices.map((c) => c.id).join(', ')}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** A user-given path (absolute, `~` or `~/...`), validated; returns it as given, trimmed. A relative or empty path is refused. */
export function parseUserPath(input: unknown, source: string): string {
  const r = normalizeUserPath(input);
  if ('error' in r) throw new UserError(`${source}: ${r.error}`);
  return (input as string).trim();
}

/** One app name that has a database setting (see DB_PATH_APPS). */
export function parseDbPathApp(name: string, source: string): string {
  const n = name.trim().toLowerCase();
  if (!(DB_PATH_APPS as readonly string[]).includes(n)) throw new UserError(`${source}: unknown app "${name.trim()}". Apps with a database: ${DB_PATH_APPS.join(', ')}`);
  return n;
}

/** `--db-path app=PATH`: returns [app, path]. */
export function parseDbPathSpec(spec: string, source = '--db-path'): [string, string] {
  const i = spec.indexOf('=');
  if (i <= 0) throw new UserError(`${source} needs app=PATH (for example safari=~/Library/Safari/History.db). Apps: ${DB_PATH_APPS.join(', ')}`);
  const app = parseDbPathApp(spec.slice(0, i), source);
  return [app, parseUserPath(spec.slice(i + 1), `${source} ${app}`)];
}

/** The config key `dbPaths`: an object app -> path. */
export function parseDbPaths(raw: unknown, source = 'Invalid config: "dbPaths"'): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new UserError(`${source} must be an object {app: path}`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const app = parseDbPathApp(k, source);
    out[app] = parseUserPath(v, `${source}.${app}`);
  }
  return out;
}

/** The path and OCR settings that come from the environment: ICLOUD_MCP_EXPORT_DIR, ICLOUD_MCP_FILES_ROOT, ICLOUD_MCP_OCR_CACHE=0|1,
 *  ICLOUD_MCP_DB_PATH_<APP>. An empty variable counts as unset; a bad value is an error naming the variable. */
export function pathSettingsFromEnv(env: NodeJS.ProcessEnv): { exportDir?: string; filesRoot?: string; ocrCache?: boolean; dbPaths?: Record<string, string> } {
  const out: { exportDir?: string; filesRoot?: string; ocrCache?: boolean; dbPaths?: Record<string, string> } = {};
  const set = (k: string): string | undefined => (env[k] && env[k]!.trim() ? env[k] : undefined);
  const e = set('ICLOUD_MCP_EXPORT_DIR'); if (e !== undefined) out.exportDir = parseUserPath(e, 'ICLOUD_MCP_EXPORT_DIR');
  const r = set('ICLOUD_MCP_FILES_ROOT'); if (r !== undefined) out.filesRoot = parseUserPath(r, 'ICLOUD_MCP_FILES_ROOT');
  const o = set('ICLOUD_MCP_OCR_CACHE');
  if (o !== undefined) {
    if (o.trim() !== '0' && o.trim() !== '1') throw new UserError('ICLOUD_MCP_OCR_CACHE must be 0 or 1');
    out.ocrCache = o.trim() === '1';
  }
  const prefix = 'ICLOUD_MCP_DB_PATH_';
  for (const key of Object.keys(env).sort()) {
    if (!key.startsWith(prefix) || !set(key)) continue;
    const app = parseDbPathApp(key.slice(prefix.length), key);
    (out.dbPaths ??= {})[app] = parseUserPath(env[key], key);
  }
  return out;
}

export interface PathSetting { flag: string; env: string; key: string; effect: string; default: string }

/** Path and cache settings of the native backend (README table, `--help`, `setup`). A launch flag is never saved; the config key is the persistent one. */
export const PATH_SETTINGS: readonly PathSetting[] = [
  { flag: '--export-dir PATH', env: 'ICLOUD_MCP_EXPORT_DIR', key: 'exportDir', effect: `folder for every export (${EXPORT_DIR_APPS.join(', ')}); absolute or ~/..., created 0700 if missing`, default: 'a private temp folder per app' },
  { flag: '--files-root PATH', env: 'ICLOUD_MCP_FILES_ROOT', key: 'filesRoot', effect: 'root of the Files tools (absolute or ~/...)', default: 'iCloud Drive' },
  { flag: '--ocr-cache / --no-ocr-cache', env: 'ICLOUD_MCP_OCR_CACHE=1|0', key: 'ocrCache', effect: 'remember Photos OCR results on disk', default: 'on' },
  { flag: '--db-path app=PATH (repeatable)', env: 'ICLOUD_MCP_DB_PATH_<APP>', key: 'dbPaths {app: path}', effect: `database file of one app (${DB_PATH_APPS.join(', ')}); Photos = Photos.sqlite, Safari = History.db (its other files: APPLE_MCP_SAFARI_* variables)`, default: 'the app\'s standard location' },
];

/** The active path settings (config file, then environment on top: a launch flag is not known here), one line each, for `setup` and `status`. */
export function describePathSettings(s: { exportDir?: string; filesRoot?: string; ocrCache?: boolean; dbPaths?: Record<string, string> }): string[] {
  const dbs = Object.entries(s.dbPaths ?? {}).map(([a, p]) => `${a}=${p}`);
  return [
    `Export folder: ${s.exportDir ?? 'default (a private temp folder per app)'}`,
    `Files root: ${s.filesRoot ?? 'default (iCloud Drive)'}`,
    `Photos OCR cache: ${s.ocrCache === false ? 'off' : 'on'}`,
    `Database paths: ${dbs.length ? dbs.join(', ') : 'default locations'}`,
  ];
}

export interface AppInfo {
  id: NativeAppId;
  title: string;
  /** What Claude can do with it. */
  can: string;
  access: 'read' | 'read + write';
  /** The macOS authorisation, in words. */
  needs: string;
}

export const APP_CATALOG: readonly AppInfo[] = [
  { id: 'mail', title: 'Mail', can: 'search and read mail of every account, attachments, rules, VIPs; mark read, move, draft', access: 'read + write', needs: 'Full Disk Access; Automation for writes' },
  { id: 'calendar', title: 'Calendar', can: 'list calendars and events, invitees, free time; create, update and delete events', access: 'read + write', needs: 'macOS prompt (Calendars)' },
  { id: 'contacts', title: 'Contacts', can: 'search and read contacts and their photos; create, update, set a photo', access: 'read + write', needs: 'macOS prompt (Contacts)' },
  { id: 'reminders', title: 'Reminders', can: 'lists, reminders, sub-tasks, tags, smart lists, sections, attachments; create and complete', access: 'read + write', needs: 'macOS prompt (Reminders); Full Disk Access for the extras' },
  { id: 'notes', title: 'Notes', can: 'folders, notes, shared notes, attachments, tables, tags; create and edit notes', access: 'read + write', needs: 'Full Disk Access; Automation for writes' },
  { id: 'messages', title: 'Messages', can: 'chats, messages, attachments, tapbacks, threads; send only with --allow-send', access: 'read', needs: 'Full Disk Access; Automation to send' },
  { id: 'photos', title: 'Photos', can: 'search, view, export, EXIF, text in images (OCR), people, places, memories, duplicates; albums, favourites, import', access: 'read + write', needs: 'macOS prompt (Photos); Full Disk Access for the library database' },
  { id: 'music', title: 'Music', can: 'now playing, library search, playlists; play and edit playlists', access: 'read + write', needs: 'Automation (Music)' },
  { id: 'files', title: 'Files / iCloud Drive', can: 'browse, search (Spotlight), read text and metadata, download; new files and folders with --allow-files-write', access: 'read', needs: 'Full Disk Access (or iCloud Drive access)' },
  { id: 'safari', title: 'Safari', can: 'bookmarks, reading list, history, top sites, iCloud tabs, tab groups', access: 'read', needs: 'Full Disk Access' },
  { id: 'voicememos', title: 'Voice Memos', can: 'list recordings, read stored transcripts, export an audio copy', access: 'read', needs: 'Full Disk Access' },
  { id: 'shortcuts', title: 'Shortcuts', can: 'list shortcuts and folders; run them only with --allow-shortcut-run', access: 'read', needs: 'none to list; a shortcut may ask for its own permissions' },
  { id: 'books', title: 'Books', can: 'library, collections, highlights and notes', access: 'read', needs: 'Full Disk Access' },
  { id: 'podcasts', title: 'Podcasts', can: 'subscriptions, episodes, Up Next (not validated on real data)', access: 'read', needs: 'Full Disk Access' },
  { id: 'iwork', title: 'Pages / Numbers / Keynote', can: 'read text, info and first-page preview; export to pdf, docx, xlsx, pptx, csv, epub with --allow-iwork-export', access: 'read', needs: 'none to read; Automation to export' },
  { id: 'maps', title: 'Maps', can: 'favourites, guides, recents', access: 'read', needs: 'Full Disk Access' },
];

export interface OptionalSwitch { flag: string; key: string; effect: string }

/** The switches that are off by default. A launch flag applies to that launch only; the config key is the persistent switch. */
export const OPTIONAL_SWITCHES: readonly OptionalSwitch[] = [
  { flag: '--allow-send', key: 'allowSend', effect: 'sending: mail_send (Mail) and messages_send (iMessage/SMS)' },
  { flag: '--allow-shortcut-run[=Name1,Name2]', key: 'allowShortcutRun (+ allowedShortcuts)', effect: 'shortcuts_run: runs any shortcut, or only the named ones (a shortcut can reach Health, Home and more)' },
  { flag: '--allow-photos-delete', key: 'allowPhotosDelete', effect: 'photos_trash: moves photos to Recently Deleted (recoverable for 30 days)' },
  { flag: '--allow-files-write', key: 'allowFilesWrite', effect: 'files_write_text and friends: create files and folders, copy in iCloud Drive (never deletes)' },
  { flag: '--allow-iwork-export', key: 'allowIworkExport', effect: 'iwork_export: exports a Pages/Numbers/Keynote document (the app opens on screen)' },
];

/** What the user will see on screen, per kind of authorisation. */
export const MACOS_WILL_SHOW: readonly string[] = [
  'Calendar, Reminders, Contacts, Photos: a system prompt appears once, when you accept `grant` (never in --yes mode, never from a tool).',
  'Full Disk Access: no prompt. Add the app that launches Claude (or your terminal) in System Settings > Privacy & Security > Full Disk Access, then quit and reopen it.',
  'Automation (Notes, Mail, Music, Messages send, iWork export): a prompt appears the first time a write, send or export is made; Allow it then.',
];

export function nativeStatusLabel(s: { available: boolean; permission: string }): 'ready' | 'not checked' | 'needs attention' {
  const ok = s.available && (s.permission === 'granted' || s.permission === 'not_required');
  return ok ? 'ready' : s.permission === 'unknown' && s.available ? 'not checked' : 'needs attention';
}

/** The app-by-app table of `setup`: what Claude can do, read/write, the authorisation, and the real passive status when known. */
export function formatAppTable(status?: { app: string; available: boolean; permission: string }[]): string[] {
  const by = new Map((status ?? []).map((s) => [s.app, s]));
  const w = Math.max(...APP_CATALOG.map((a) => a.title.length));
  const lines = [`  ${'App'.padEnd(w)}  ${'Access'.padEnd(12)}  Status`, `  ${'-'.repeat(w)}  ${'-'.repeat(12)}  ------`];
  for (const a of APP_CATALOG) {
    const st = by.get(a.id);
    lines.push(`  ${a.title.padEnd(w)}  ${a.access.padEnd(12)}  ${st ? nativeStatusLabel(st) : 'unknown'}`);
    lines.push(`  ${' '.repeat(w)}  can: ${a.can}`);
    lines.push(`  ${' '.repeat(w)}  needs: ${a.needs}`);
  }
  return lines;
}
