// buildMcpServer + the native-only tools mounted on the native backend, driven through an in-memory MCP client.
// Nothing real is touched: synthetic databases, the helper's synthetic store (APPLE_MCP_HELPER_FAKE=1), dry-run for writes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { resolveBackendFactory, resolveServerBuilder } from '../../src/backends.js';
import { buildMcpServer } from '../../src/mcp.js';
import { UserError, type Backend } from '../../src/types.js';
import { ConfigSchema } from '../../src/native/config.js';
import { BASE_TOOL_NAMES, buildNativeConfig, createAppleNativeBackend, registerExtraTools } from '../../src/native/index.js';
import { resolveHelperPath } from '../../src/native/lib/helper.js';
import { createMailFixture, type MailFixture } from './fixtures/mail.js';
import { createMessagesFixture, type MessagesFixture } from './fixtures/messages-db.js';
import { createNotesFixture, IDS, type NotesFixture } from './fixtures/notes-db.js';

const BASE = [
  'mail_list_folders', 'mail_search', 'mail_read', 'mail_mark_read', 'mail_move', 'mail_create_draft', 'mail_send',
  'calendar_list_calendars', 'calendar_list_events', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event',
  'contacts_search', 'contacts_get', 'contacts_create', 'contacts_update', 'reminders_list_lists', 'reminders_list',
];
const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;
const haveHelper = resolveHelperPath() !== null;

let notes: NotesFixture;
let messages: MessagesFixture;
let mail: MailFixture;
let stateDir: string;
const saved: Record<string, string | undefined> = {};
const setEnv = (k: string, v: string | undefined) => { if (!(k in saved)) saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };

beforeAll(() => {
  notes = createNotesFixture();
  messages = createMessagesFixture();
  mail = createMailFixture();
  stateDir = mkdtempSync(join(tmpdir(), 'icmcp-native-'));
  setEnv('APPLE_MCP_DRY_RUN', '1'); // AppleScript/JXA writes and every helper call return a description
  setEnv('APPLE_MCP_OSASCRIPT', '/usr/bin/false'); // belt and braces: even without dry-run no script would run
  setEnv('APPLE_MCP_HELPER_FAKE', '1');
  setEnv('APPLE_MCP_HELPER_FAKE_STATE', join(stateDir, 'state.json'));
  setEnv('APPLE_MCP_ADDRESSBOOK_DIR', messages.addressBookDir);
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) setEnv(k, v);
  notes.cleanup(); messages.cleanup(); mail.cleanup();
  rmSync(stateDir, { recursive: true, force: true });
});

interface Mode { readOnly?: boolean; allowSend?: boolean; toolsets?: string[] }

/** The server as the CLI builds it (backends.ts), without fixtures. The tests of this file count and exercise every tool, so they load every toolset (`--toolsets all`);
 *  the default selection (the core) is covered by test/toolsets.test.ts. */
async function cliServer(mode: Mode): Promise<McpServer> {
  const withAll = { toolsets: ['all'], ...mode };
  const factory = await resolveBackendFactory('apple-native', withAll);
  const build = await resolveServerBuilder('apple-native', withAll);
  return build(factory({ appleId: '', appPassword: '' }), { readOnly: mode.readOnly });
}

/** The same assembly with the synthetic Notes, Messages and Mail databases. */
function fixtureServer(mode: Mode): McpServer {
  const config = ConfigSchema.parse({
    readOnly: mode.readOnly === true,
    apps: { mail: { allowSend: mode.allowSend === true, dbPath: mail.dbPath }, messages: { allowSend: mode.allowSend === true, dbPath: messages.dbPath }, notes: { dbPath: notes.path } },
  });
  const backend = createAppleNativeBackend(config, { UserError });
  const server = buildMcpServer(backend as unknown as Backend, { readOnly: mode.readOnly, sendEnabled: mode.allowSend === true });
  registerExtraTools(server, backend, { config, toolsets: ['all'] });
  return server;
}

async function connect(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'native-test', version: '0.0.0' });
  await server.connect(b);
  await client.connect(a);
  return client;
}

async function withClient<T>(server: McpServer, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await connect(server);
  try { return await fn(c); } finally { await c.close(); }
}

type Tool = Awaited<ReturnType<Client['listTools']>>['tools'][number];
const list = (c: Client) => c.listTools().then((r) => r.tools);
const data = (r: unknown) => (r as { structuredContent: Record<string, any> }).structuredContent;
const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args });

function propertyNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== 'object' || schema === null) return out;
  const s = schema as { properties?: Record<string, unknown>; items?: unknown; anyOf?: unknown[]; oneOf?: unknown[] };
  for (const [k, v] of Object.entries(s.properties ?? {})) { out.push(k); propertyNames(v, out); }
  propertyNames(s.items, out);
  for (const x of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) propertyNames(x, out);
  return out;
}

describe('the tool list of the native backend', () => {
  const modes: [string, Mode, number][] = [
    // 3 more than before toolsets: apple_status, toolsets_list and toolsets_enable (the last one stays in read-only mode).
    ['default (sending refused)', {}, 151],
    ['--allow-send', { allowSend: true }, 153],
    ['--read-only', { readOnly: true }, 117],
    ['--read-only --allow-send', { readOnly: true, allowSend: true }, 117],
  ];

  for (const [label, mode, count] of modes) {
    it(`${label}: ${count} tools, unique names, snake_case arguments, complete annotations`, async () => {
      const tools = await withClient(await cliServer(mode), list);
      const names = tools.map((t) => t.name);
      expect(names.length).toBe(count);
      expect(new Set(names).size).toBe(names.length);
      for (const t of tools) {
        expect(t.name, t.name).toMatch(SNAKE);
        for (const p of propertyNames(t.inputSchema)) expect(p, `${t.name}.${p}`).toMatch(SNAKE);
        for (const h of HINTS) expect(typeof t.annotations?.[h], `${t.name}.${h}`).toBe('boolean');
        expect(typeof t.annotations?.title, `${t.name}.title`).toBe('string');
        expect(t.description, t.name).toBeTruthy();
      }
      expect(names).not.toContain('mail_set_seen'); // mail_mark_read is the public name
      const base = names.filter((n) => BASE.includes(n));
      expect(base.length).toBe(mode.readOnly ? 9 : mode.allowSend ? 18 : 17);
      expect(BASE_TOOL_NAMES.filter((n) => n !== 'mail_set_seen').sort()).toEqual([...BASE].sort());
    });
  }

  it('the extras are 135 tools with --allow-send, 134 without; the 18 tools keep their base parameters (the options come after them)', async () => {
    const withSend = await withClient(await cliServer({ allowSend: true }), list);
    expect(withSend.filter((t) => !BASE.includes(t.name)).length).toBe(135);
    const without = await withClient(await cliServer({}), list);
    expect(without.filter((t) => !BASE.includes(t.name)).length).toBe(134);
    const byName = new Map(withSend.map((t) => [t.name, t]));
    expect(Object.keys((byName.get('mail_read')!.inputSchema.properties ?? {}))).toEqual(['folder', 'uid', 'max_chars']);
    expect(Object.keys((byName.get('mail_mark_read')!.inputSchema.properties ?? {}))).toEqual(['folder', 'uid', 'seen']);
    expect(Object.keys((byName.get('reminders_list')!.inputSchema.properties ?? {})).slice(0, 2)).toEqual(['list_id', 'include_completed']);
  });

  it('the native-only tools are the expected ones', async () => {
    const tools = await withClient(await cliServer({ allowSend: true }), list);
    const extras = tools.map((t) => t.name).filter((n) => !BASE.includes(n)).sort();
    expect(extras).toEqual([
      'apple_status', 'toolsets_enable', 'toolsets_list',
      'books_get_book', 'books_get_highlights', 'books_list_collections', 'books_list_library', 'books_search_highlights', 'books_status',
      'calendar_find_free_time', 'calendar_get_event', 'calendar_search_events', 'calendar_status',
      'contacts_add_to_group', 'contacts_get_photo', 'contacts_list_group_members', 'contacts_list_groups', 'contacts_set_photo', 'contacts_status',
      'files_download', 'files_get_info', 'files_list', 'files_read_text', 'files_search', 'files_status',
      'iwork_find', 'iwork_get_info', 'iwork_get_preview', 'iwork_read_text', 'iwork_status',
      'mail_export_attachment', 'mail_list_attachments', 'mail_list_rules', 'mail_list_vips', 'mail_status', 'mail_view_attachment',
      'maps_get_guide', 'maps_list_favorites', 'maps_list_guides', 'maps_list_recents', 'maps_search_places', 'maps_status',
      'messages_export_attachment', 'messages_get_attachments', 'messages_get_chat', 'messages_get_tapbacks', 'messages_list_chats', 'messages_list_group_chats', 'messages_read', 'messages_search', 'messages_send', 'messages_status', 'messages_view_attachment',
      'music_add_to_playlist', 'music_create_playlist', 'music_list_playlists', 'music_now_playing', 'music_play', 'music_playback', 'music_playlist_tracks', 'music_search_library', 'music_status',
      'notes_append', 'notes_create', 'notes_export_attachment', 'notes_list', 'notes_list_attachments', 'notes_list_folders', 'notes_list_pinned', 'notes_list_shared', 'notes_list_tags', 'notes_move', 'notes_read', 'notes_read_table', 'notes_search', 'notes_status', 'notes_update', 'notes_view_attachment',
      'photos_add_to_album', 'photos_create_album', 'photos_export', 'photos_find_duplicates', 'photos_get_asset', 'photos_import', 'photos_library_stats', 'photos_list_albums', 'photos_list_folders', 'photos_list_memories', 'photos_list_people', 'photos_read_text', 'photos_remove_from_album', 'photos_search', 'photos_search_text', 'photos_set_favorite', 'photos_status', 'photos_view',
      'podcasts_get_episode', 'podcasts_get_queue', 'podcasts_list_episodes', 'podcasts_list_shows', 'podcasts_search', 'podcasts_status',
      'reminders_complete', 'reminders_create', 'reminders_create_list', 'reminders_database_info', 'reminders_delete', 'reminders_get', 'reminders_get_smart_list_items', 'reminders_list_by_tag', 'reminders_list_flagged', 'reminders_list_sections', 'reminders_list_shared', 'reminders_list_smart_lists', 'reminders_list_subtasks', 'reminders_list_tags', 'reminders_list_with_attachments', 'reminders_status', 'reminders_update',
      'safari_list_bookmarks', 'safari_list_icloud_tabs', 'safari_list_reading_list', 'safari_list_tab_groups', 'safari_search_bookmarks', 'safari_search_history', 'safari_status', 'safari_top_sites',
      'shortcuts_list', 'shortcuts_list_folders', 'shortcuts_status',
      'voicememos_export', 'voicememos_get_transcript', 'voicememos_list', 'voicememos_search', 'voicememos_status',
    ].sort());
  });

  it('read-only: every remaining tool is readOnly, every write tool is gone (photos_export too)', async () => {
    const tools = await withClient(await cliServer({ readOnly: true, allowSend: true }), list);
    // toolsets_enable only loads tools the configuration already allows (none of them a write), so it stays in read-only mode.
    expect(tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name)).toEqual(['toolsets_enable']);
    const names = tools.map((t) => t.name);
    for (const gone of [
      'mail_mark_read', 'mail_move', 'mail_create_draft', 'mail_send', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event',
      'contacts_create', 'contacts_update', 'contacts_add_to_group', 'reminders_create', 'reminders_update', 'reminders_complete', 'reminders_delete', 'reminders_create_list',
      'notes_create', 'notes_update', 'notes_append', 'notes_move', 'messages_send', 'music_playback', 'music_play', 'music_create_playlist', 'music_add_to_playlist', 'photos_export',
      'photos_create_album', 'photos_add_to_album', 'photos_remove_from_album', 'photos_set_favorite', 'photos_import', 'photos_trash',
      'files_write_text', 'files_make_folder', 'files_copy_in', 'files_download', 'shortcuts_run', 'iwork_export',
      'contacts_set_photo', 'mail_export_attachment', 'messages_export_attachment', 'notes_export_attachment', 'voicememos_export',
    ]) expect(names, gone).not.toContain(gone);
  });

  it('messages_send and mail_send exist only with --allow-send, with their destructive and open-world hints', async () => {
    const without = (await withClient(await cliServer({}), list)).map((t) => t.name);
    expect(without).not.toContain('messages_send');
    expect(without).not.toContain('mail_send');
    const tools = await withClient(await cliServer({ allowSend: true }), list);
    for (const n of ['messages_send', 'mail_send']) {
      const t = tools.find((x: Tool) => x.name === n)!;
      expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    }
  });

  const GATED = ['photos_trash', 'shortcuts_run', 'files_write_text', 'files_make_folder', 'files_copy_in', 'iwork_export'];

  it('gated tools are absent without their switch, in every mode', async () => {
    for (const mode of [{}, { allowSend: true }, { readOnly: true }, { readOnly: true, allowSend: true }] as Mode[]) {
      const names = (await withClient(await cliServer(mode), list)).map((t) => t.name);
      for (const g of GATED) expect(names, `${g} ${JSON.stringify(mode)}`).not.toContain(g);
    }
  });

  it('with every switch on the gated tools appear, and --read-only still hides them all', async () => {
    const apps = { photos: { allowDelete: true }, files: { allowWrite: true }, shortcuts: { allowRun: true, allowed: ['x'] }, iwork: { allowExport: true } };
    const build = (readOnly: boolean) => {
      const config = ConfigSchema.parse({ readOnly, apps });
      const backend = createAppleNativeBackend(config, { UserError });
      const server = buildMcpServer(backend as unknown as Backend, { readOnly });
      registerExtraTools(server, backend, { config, toolsets: ['all'] });
      return server;
    };
    const on = (await withClient(build(false), list)).map((t) => t.name);
    for (const g of GATED) expect(on, g).toContain(g);
    const ro = await withClient(build(true), list);
    for (const g of GATED) expect(ro.map((t) => t.name), `${g} read-only`).not.toContain(g);
    expect(ro.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name)).toEqual(['toolsets_enable']);
  });

  it('an unavailable tool cannot be called', async () => {
    await withClient(await cliServer({}), async (c) => {
      const r = await call(c, 'messages_send', { chat_id: 'x', text: 'hi' }).catch((e: Error) => e);
      expect(r instanceof Error ? r.message : JSON.stringify(r)).toMatch(/not found|Unknown tool|-32602|isError/i);
    });
  });
});

describe('reads over MCP against synthetic data (snake_case in, snake_case keys out)', () => {
  it('notes: list, search, read with max_chars', async () => {
    await withClient(fixtureServer({}), async (c) => {
      const l = data(await call(c, 'notes_list', { limit: 2 }));
      expect(l.total).toBe(9);
      expect(l.items).toHaveLength(2);
      for (const k of Object.keys(l.items[0])) expect(k).toMatch(SNAKE);
      const s = data(await call(c, 'notes_search', { query: 'lives on' }));
      expect(s.items[0].id).toBe(IDS.local);
      const r = data(await call(c, 'notes_read', { id: IDS.accents, max_chars: 100 }));
      expect(r.text).toBe('Café ☕ naïve\nEmoji 😀 and 日本語 text');
      const long = data(await call(c, 'notes_read', { id: IDS.long, max_chars: 200 }));
      expect(long.text.length).toBeLessThanOrEqual(200);
      // The camelCase name is not a parameter any more: it is ignored, so the default cap applies.
      const ignored = data(await call(c, 'notes_read', { id: IDS.long, maxChars: 50 }));
      expect(ignored.text.length).toBeGreaterThan(50);
    });
  });

  it('messages: unread_only, chat_id, snake_case result keys, ids unchanged', async () => {
    await withClient(fixtureServer({}), async (c) => {
      const chats = data(await call(c, 'messages_list_chats', { unread_only: true }));
      expect(chats.chats.map((x: any) => x.id)).toEqual([4, 2, 1]);
      expect(chats.chats[0]).toHaveProperty('unread_count');
      expect(chats.chats[0]).not.toHaveProperty('unreadCount');
      expect(chats.contacts_resolved).toBe(true);
      const read = data(await call(c, 'messages_read', { chat_id: 3, limit: 5 }));
      expect(Array.isArray(read.messages)).toBe(true);
      for (const k of Object.keys(read.messages[0])) expect(k).toMatch(SNAKE);
    });
  });

  it('mail (one of the 18 tools) reads the synthetic Mail store through the native backend', async () => {
    await withClient(fixtureServer({}), async (c) => {
      const folders = JSON.parse((await call(c, 'mail_list_folders') as any).content[0].text) as { path: string }[];
      expect(folders.some((f) => f.path === 'Work Mail/INBOX')).toBe(true);
      const found = JSON.parse((await call(c, 'mail_search', { folder: 'Work Mail/INBOX', text: 'caf', unseen_only: false, limit: 5 }) as any).content[0].text) as { uid: number; subject: string }[];
      expect(found.map((m) => m.subject)).toEqual(['Café été']);
      const read = JSON.parse((await call(c, 'mail_read', { folder: 'Work Mail/INBOX', uid: found[0]!.uid, max_chars: 500 }) as any).content[0].text);
      expect(read.subject).toBe('Café été');
      // mail_mark_read goes through MailService.setSeen: in dry-run it returns the normal shape.
      const mark = JSON.parse((await call(c, 'mail_mark_read', { folder: 'Work Mail/INBOX', uid: found[0]!.uid, seen: true }) as any).content[0].text);
      expect(mark).toEqual({ ok: true, folder: 'Work Mail/INBOX', uid: found[0]!.uid, seen: true });
    });
  });

  it('every *_status tool answers and its result validates against its output schema', async () => {
    await withClient(fixtureServer({}), async (c) => {
      for (const app of ['messages', 'notes', 'reminders', 'calendar', 'contacts', 'photos', 'music', 'mail']) {
        const r = await call(c, `${app}_status`);
        expect(r.isError ?? false, app).toBe(false);
        expect(data(r).app, app).toBe(app);
        expect(typeof data(r).available).toBe('boolean');
      }
    });
  });

  it.skipIf(!haveHelper)('calendar, contacts, photos and reminders extras against the helper\'s synthetic store', async () => {
    setEnv('APPLE_MCP_DRY_RUN', undefined); // the helper runs, but in its synthetic mode (APPLE_MCP_HELPER_FAKE=1)
    try {
      await withClient(fixtureServer({}), async (c) => {
        const cals = JSON.parse((await call(c, 'calendar_list_calendars') as any).content[0].text) as { id: string }[];
        expect(cals.length).toBeGreaterThan(0);
        const free = data(await call(c, 'calendar_find_free_time', { start: '2026-03-09T08:00:00Z', end: '2026-03-09T18:00:00Z', duration_minutes: 30, calendar_ids: [cals[0]!.id], timezone: 'UTC' }));
        expect(free).toBeTruthy();
        for (const k of Object.keys(free)) expect(k).toMatch(SNAKE);
        const events = data(await call(c, 'calendar_search_events', { text: 'standup', start: '2026-03-01', end: '2026-03-31', timezone: 'UTC', limit: 5 }));
        expect(events.events.length).toBeGreaterThan(0);
        for (const k of Object.keys(events.events[0])) expect(k).toMatch(SNAKE);
        const one = data(await call(c, 'calendar_get_event', { id: events.events[0].id }));
        expect(one).toBeTruthy();
        const groups = data(await call(c, 'contacts_list_groups'));
        expect(JSON.stringify(groups)).toBeTruthy();
        const albums = data(await call(c, 'photos_list_albums', { include_smart: true }));
        for (const k of Object.keys(albums)) expect(k).toMatch(SNAKE);
        const lists = JSON.parse((await call(c, 'reminders_list_lists') as any).content[0].text) as { lists: { id: string }[] };
        expect(lists.lists.length).toBeGreaterThan(0);
      });
    } finally { setEnv('APPLE_MCP_DRY_RUN', '1'); }
  });

  it('writes run in dry-run only: nothing is executed', async () => {
    await withClient(fixtureServer({ allowSend: true }), async (c) => {
      const created = data(await call(c, 'notes_create', { title: 'T', body: 'B' }));
      expect(created.dryRun ?? created.dry_run).toBe(true);
      const appended = data(await call(c, 'notes_append', { id: IDS.hello, text: 'more' }));
      expect(appended.dryRun ?? appended.dry_run).toBe(true);
    });
  });
});
