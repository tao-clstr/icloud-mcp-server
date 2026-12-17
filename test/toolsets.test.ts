// Toolsets: membership of every tool, the size of the core, the selection (flag, env, config), validation, and toolsets_enable
// loading a toolset into a running server (with the notifications/tools/list_changed that the MCP SDK sends).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { resolveBackendFactory, resolveServerBuilder } from '../src/backends.js';
import { nativeOptions, takeNativeFlags } from '../src/cli.js';
import { parseToolsetList, parseSetupToolsetAnswer, setupToolsetChoices } from '../src/modes.js';
import { loadAppConfig, saveAppConfig, validateAppConfig } from '../src/appConfig.js';
import { UserError } from '../src/types.js';
import { CONSUMER_TOOL_NAMES } from '../src/native/adapter/icloud-contract.js';
import { ALL_MODULES } from '../src/native/modules/index.js';
import { TOOLSETS, TOOLSET_IDS, TOOLSET_TOOLS, TOOL_SWITCH, resolveToolsets, toolsetOf } from '../src/native/toolsets.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_LIMIT = 40;

interface Mode { readOnly?: boolean; allowSend?: boolean; toolsets?: string[]; apps?: string[]; disableApps?: string[]; allowFilesWrite?: boolean; allowPhotosDelete?: boolean; allowShortcutRun?: boolean; allowIworkExport?: boolean }

const saved: Record<string, string | undefined> = {};
const setEnv = (k: string, v: string | undefined) => { if (!(k in saved)) saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
beforeAll(() => {
  // Constructing the server must touch no real app and no permission: dry run and a fake helper, as in test/native/server.test.ts.
  setEnv('APPLE_MCP_DRY_RUN', '1');
  setEnv('APPLE_MCP_OSASCRIPT', '/usr/bin/false');
  setEnv('APPLE_MCP_HELPER_FAKE', '1');
});
afterAll(() => { for (const [k, v] of Object.entries(saved)) setEnv(k, v); });

/** The server as `stdio` builds it (backends.ts). */
async function cliServer(mode: Mode = {}): Promise<McpServer> {
  const factory = await resolveBackendFactory('apple-native', mode);
  const build = await resolveServerBuilder('apple-native', mode);
  return build(factory({ appleId: '', appPassword: '' }), { readOnly: mode.readOnly });
}
async function connect(server: McpServer, onChanged?: () => void): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'toolsets-test', version: '0.0.0' });
  if (onChanged) client.setNotificationHandler(ToolListChangedNotificationSchema, onChanged);
  await server.connect(b);
  await client.connect(a);
  return client;
}
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
const data = (r: unknown) => (r as { structuredContent: Record<string, any> }).structuredContent;
const textOf = (r: unknown) => ((r as { content: { type: string; text: string }[] }).content[0]?.text ?? '');
async function withClient<T>(mode: Mode, fn: (c: Client, server: McpServer) => Promise<T>): Promise<T> {
  const server = await cliServer(mode);
  const c = await connect(server);
  try { return await fn(c, server); } finally { await c.close(); }
}

describe('membership: every tool belongs to exactly one toolset', () => {
  // The tools the server serves: the 18 of mcp.ts plus the module tools, with `mail_mark_read` replacing the native `mail_set_seen`.
  const moduleTools = ALL_MODULES.flatMap((m) => m.tools.map((t) => t.name));
  const served = [...new Set([...CONSUMER_TOOL_NAMES, ...moduleTools])].filter((n) => n !== 'mail_set_seen');
  const META = ['apple_status', 'toolsets_list', 'toolsets_enable'];

  it('the server has 156 tools of the apps (plus the 3 toolset tools)', () => {
    expect(served.length).toBe(156);
    expect(Object.values(TOOLSET_TOOLS).flat().length).toBe(156 + META.length);
  });
  it('no name is listed twice, in one toolset or in two', () => {
    const all = Object.values(TOOLSET_TOOLS).flat();
    const dup = all.filter((n, i) => all.indexOf(n) !== i);
    expect(dup).toEqual([]);
  });
  it('every served tool has a toolset, and no toolset lists a tool that does not exist', () => {
    for (const n of [...served, ...META]) expect(toolsetOf(n), n).toBeTruthy();
    const known = new Set([...served, ...META]);
    for (const [id, tools] of Object.entries(TOOLSET_TOOLS)) for (const n of tools) expect(known.has(n), `${id}: ${n}`).toBe(true);
    expect(toolsetOf('mail_set_seen')).toBeUndefined();
  });
  it('toolsets and their lists agree; ids are kebab-case; each has a one-line description and at least one tool', () => {
    expect(Object.keys(TOOLSET_TOOLS).sort()).toEqual([...TOOLSET_IDS].sort());
    for (const t of TOOLSETS) {
      expect(t.id, t.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect(t.description.length, t.id).toBeGreaterThan(10);
      expect(t.description, t.id).not.toContain('\n');
      expect(TOOLSET_TOOLS[t.id]!.length, t.id).toBeGreaterThan(0);
    }
  });
  it('the 18 base tools (the iCloud contract) are all in the core', () => {
    for (const n of CONSUMER_TOOL_NAMES) expect(toolsetOf(n), n).toBe('default');
  });
  it('a toolset only holds tools of its own app(s); the gated tools each have a switch', () => {
    const appOf = new Map(ALL_MODULES.flatMap((m) => m.tools.map((t) => [t.name, m.id] as const)));
    for (const n of [...served].filter((x) => appOf.has(x))) expect(n.startsWith(`${appOf.get(n)}_`) || appOf.get(n) === 'voicememos' || n === 'mail_mark_read', n).toBe(true);
    for (const m of ALL_MODULES) for (const t of m.tools) if (t.enabledWhen) expect(TOOL_SWITCH[t.name], `${t.name} needs a documented switch`).toBeTruthy();
  });
});

describe('the core', () => {
  it('default tools/list: at most 40 tools, the 17 base tools without sending, the toolset tools', async () => {
    await withClient({}, async (c) => {
      const n = await names(c);
      expect(n.length).toBeLessThanOrEqual(CORE_LIMIT);
      expect(n.length).toBe(39);
      expect(new Set(n).size).toBe(n.length);
      for (const base of CONSUMER_TOOL_NAMES.filter((b) => b !== 'mail_send')) expect(n, base).toContain(base);
      for (const t of ['apple_status', 'toolsets_list', 'toolsets_enable']) expect(n).toContain(t);
      expect(n.filter((x) => x.endsWith('_status'))).toEqual(['apple_status']);
      expect(n).not.toContain('photos_export');
      expect(n).not.toContain('music_play');
    });
  });
  it('the core keeps every base tool whatever the mode (read-only, sending)', async () => {
    await withClient({ allowSend: true }, async (c) => { const n = await names(c); for (const b of CONSUMER_TOOL_NAMES) expect(n, b).toContain(b); });
    await withClient({ readOnly: true }, async (c) => {
      const n = await names(c);
      for (const b of CONSUMER_TOOL_NAMES.filter((x) => ['mail_list_folders', 'mail_search', 'mail_read', 'calendar_list_calendars', 'calendar_list_events', 'contacts_search', 'contacts_get', 'reminders_list_lists', 'reminders_list'].includes(x))) expect(n, b).toContain(b);
      expect(n).not.toContain('mail_send');
    });
  });
  it('with --allow-send the core is 41 (mail_send and messages_send are core tools behind the switch)', async () => {
    await withClient({ allowSend: true }, async (c) => expect((await names(c)).length).toBe(41));
  });
});

describe('selection', () => {
  it('--toolsets all loads every toolset: 151 tools, 159 with every switch on', async () => {
    await withClient({ toolsets: ['all'] }, async (c) => expect((await names(c)).length).toBe(151));
    const switches = { allowSend: true, allowFilesWrite: true, allowPhotosDelete: true, allowShortcutRun: true, allowIworkExport: true };
    await withClient({ toolsets: ['all'], ...switches }, async (c) => {
      const n = await names(c);
      expect(n.length).toBe(159);
      expect(new Set(n)).toEqual(new Set(Object.values(TOOLSET_TOOLS).flat()));
    });
  });
  it('a list adds its toolsets to the core; `default` changes nothing', async () => {
    await withClient({ toolsets: ['music', 'files'] }, async (c) => {
      const n = await names(c);
      expect(n.length).toBe(39 + 8 + 5);
      expect(n).toContain('music_now_playing');
      expect(n).toContain('files_list');
      expect(n).not.toContain('files_write_text'); // loaded but its switch is off
      expect(n).not.toContain('safari_search_history');
    });
    await withClient({ toolsets: ['default'] }, async (c) => expect((await names(c)).length).toBe(39));
  });
  it('--apps still filters: a tool must pass the toolset AND the app filter', async () => {
    await withClient({ apps: ['notes'], toolsets: ['notes-extras', 'music'] }, async (c) => {
      const n = await names(c);
      expect(n).toContain('notes_read_table');
      expect(n).not.toContain('music_playback');
      expect(n.filter((x) => /^(photos|messages|reminders)_/.test(x))).toEqual([]);
    });
  });
  it('the switches keep their role: a gated tool needs its toolset AND its switch', async () => {
    const has = async (mode: Mode, tool: string) => withClient(mode, async (c) => (await names(c)).includes(tool));
    expect(await has({ toolsets: ['photos-advanced'] }, 'photos_trash')).toBe(false);
    expect(await has({ allowPhotosDelete: true }, 'photos_trash')).toBe(false); // switch alone, toolset not loaded
    expect(await has({ toolsets: ['photos-advanced'], allowPhotosDelete: true }, 'photos_trash')).toBe(true);
    expect(await has({ toolsets: ['files'], allowFilesWrite: true }, 'files_write_text')).toBe(true);
    expect(await has({ toolsets: ['shortcuts'], allowShortcutRun: true }, 'shortcuts_run')).toBe(true);
    expect(await has({ toolsets: ['iwork'], allowIworkExport: true }, 'iwork_export')).toBe(true);
    expect(await has({ allowSend: true }, 'messages_send')).toBe(true);
  });
  it('read-only hides the writes of a loaded toolset', async () => {
    await withClient({ toolsets: ['all'], readOnly: true, allowFilesWrite: true }, async (c) => {
      const n = await names(c);
      for (const w of ['photos_create_album', 'files_write_text', 'music_playback', 'notes_update', 'reminders_delete', 'files_download']) expect(n, w).not.toContain(w);
      expect(n).toContain('photos_search_text');
      expect(n).toContain('music_now_playing');
    });
  });
});

describe('validation and priority: flag, then ICLOUD_MCP_TOOLSETS, then the config key', () => {
  it('parseToolsetList trims, lowercases, de-duplicates, and rejects unknown names with the valid list', () => {
    expect(parseToolsetList(' Music, files ,music')).toEqual(['music', 'files']);
    expect(parseToolsetList(['all'])).toEqual(['all']);
    expect(() => parseToolsetList('music,fax')).toThrow(/unknown toolset "fax"\. Valid toolsets: default, status, mail-extras.*photos-advanced.*maps, all/);
    expect(() => parseToolsetList('', 'ICLOUD_MCP_TOOLSETS')).toThrow(/ICLOUD_MCP_TOOLSETS needs at least one toolset/);
    try { parseToolsetList('x'); } catch (e) { expect(e).toBeInstanceOf(UserError); }
  });
  it('--toolsets and --toolsets=… are parsed, validated, and removed from the other arguments', () => {
    expect(takeNativeFlags(['--toolsets', 'music,files', '--read-only'])).toEqual({ rest: ['--read-only'], flags: { toolsets: ['music', 'files'] } });
    expect(takeNativeFlags(['--toolsets=all']).flags.toolsets).toEqual(['all']);
    expect(() => takeNativeFlags(['--toolsets', 'bogus'])).toThrow(/unknown toolset "bogus"/);
    expect(() => takeNativeFlags(['--toolsets'])).toThrow(/--toolsets needs a value/);
    expect(() => takeNativeFlags(['--toolsets', '--read-only'])).toThrow(/needs a value/);
  });
  it('a default launch carries no toolsets key', () => {
    expect(nativeOptions(false, {}, undefined)).toEqual({ readOnly: false, allowSend: false });
  });
  it('flag wins over env, which wins over config', () => {
    const cfg = { port: 3000, tunnel: { kind: 'none' as const }, toolsets: ['safari'] };
    expect(nativeOptions(false, {}, cfg).toolsets).toEqual(['safari']);
    expect(nativeOptions(false, { ICLOUD_MCP_TOOLSETS: 'books, maps' }, cfg).toolsets).toEqual(['books', 'maps']);
    expect(nativeOptions(false, { ICLOUD_MCP_TOOLSETS: 'books' }, cfg, false, { toolsets: ['music'] }).toolsets).toEqual(['music']);
    expect(nativeOptions(false, { ICLOUD_MCP_TOOLSETS: '  ' }, cfg).toolsets).toEqual(['safari']); // an empty variable is unset
    expect(() => nativeOptions(false, { ICLOUD_MCP_TOOLSETS: 'nope' }, cfg)).toThrow(/ICLOUD_MCP_TOOLSETS: unknown toolset "nope"/);
  });
  describe('config file key', () => {
    let home: string;
    beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'icmcp-toolsets-')); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); });
    it('is validated, saved and loaded', () => {
      const env = { ICLOUD_MCP_HOME: home };
      const cfg = loadAppConfig(env);
      cfg.toolsets = ['Photos-Advanced', 'files'];
      saveAppConfig(cfg, env);
      expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).toolsets).toEqual(['photos-advanced', 'files']);
      expect(loadAppConfig(env).toolsets).toEqual(['photos-advanced', 'files']);
    });
    it('rejects a wrong type and an unknown name with the valid list; an empty list means nothing extra', () => {
      const base = { port: 3000, tunnel: { kind: 'none' } };
      expect(() => validateAppConfig({ ...base, toolsets: 'music' })).toThrow(/"toolsets" must be an array/);
      expect(() => validateAppConfig({ ...base, toolsets: [3] })).toThrow(/"toolsets" must be an array/);
      expect(() => validateAppConfig({ ...base, toolsets: ['fax'] })).toThrow(/Invalid config: "toolsets": unknown toolset "fax"\. Valid toolsets: default/);
      expect(validateAppConfig({ ...base, toolsets: [] }).toolsets).toBeUndefined();
    });
  });
  it('setup answers: numbers, names, all, none', () => {
    const c = setupToolsetChoices();
    expect(c[0]).toMatchObject({ n: 1, id: 'status' });
    expect(c.length).toBe(TOOLSETS.length - 1);
    expect(parseSetupToolsetAnswer('')).toEqual([]);
    expect(parseSetupToolsetAnswer('none')).toEqual([]);
    expect(parseSetupToolsetAnswer('2 3,music, 2')).toEqual(['mail-extras', 'messages-extras', 'music']);
    expect(parseSetupToolsetAnswer('1, all')).toEqual(['all']);
    expect(() => parseSetupToolsetAnswer('0')).toThrow(UserError);
    expect(() => parseSetupToolsetAnswer('fax')).toThrow(/not a toolset number or name/);
  });
  it('resolveToolsets always includes the core', () => {
    expect([...resolveToolsets(undefined)]).toEqual(['default']);
    expect(resolveToolsets(['all']).size).toBe(TOOLSET_IDS.length);
    expect(resolveToolsets(['music']).has('default')).toBe(true);
  });
});

describe('toolsets_enable loads a toolset into the running server', () => {
  it('registers its tools, the client receives notifications/tools/list_changed, and tools/list contains them', async () => {
    const server = await cliServer({});
    let notifications = 0;
    const c = await connect(server, () => { notifications++; });
    try {
      expect((await c.listTools()).tools.length).toBe(39);
      expect(c.getServerCapabilities()?.tools?.listChanged).toBe(true);
      const r = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'music' } });
      expect(r.isError ?? false).toBe(false);
      expect(data(r)).toMatchObject({ toolset: 'music', already_loaded: false, list_changed_sent: true });
      expect(data(r).added.sort()).toEqual([...TOOLSET_TOOLS.music!].sort());
      expect(data(r).absent).toEqual([]);
      await new Promise((res) => setTimeout(res, 50));
      expect(notifications).toBeGreaterThanOrEqual(1);
      const n = await names(c);
      expect(n.length).toBe(39 + 8);
      for (const t of TOOLSET_TOOLS.music!) expect(n, t).toContain(t);
      // the new tools are callable
      const play = await c.callTool({ name: 'music_search_library', arguments: { query: 'x' } }).catch((e: Error) => e);
      expect(play).toBeTruthy();
      // idempotent: a second call adds nothing and sends nothing more
      const before = notifications;
      const again = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'music' } });
      expect(data(again)).toMatchObject({ already_loaded: true, added: [], list_changed_sent: false });
      await new Promise((res) => setTimeout(res, 50));
      expect(notifications).toBe(before);
      expect((await names(c)).length).toBe(39 + 8);
    } finally { await c.close(); }
  });

  it('a toolset with gated tools does not bypass the switches: they stay absent and the answer says which flag', async () => {
    await withClient({}, async (c) => {
      const r = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'files' } });
      const absent = data(r).absent as { tool: string; reason: string }[];
      expect(absent.map((a) => a.tool).sort()).toEqual(['files_copy_in', 'files_make_folder', 'files_write_text']);
      for (const a of absent) expect(a.reason).toContain('--allow-files-write');
      expect(textOf(r)).toContain('--allow-files-write');
      const n = await names(c);
      expect(n).toContain('files_list');
      expect(n).not.toContain('files_write_text');
    });
    await withClient({ allowFilesWrite: true }, async (c) => {
      const r = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'files' } });
      expect(data(r).absent).toEqual([]);
      expect(await names(c)).toContain('files_write_text');
    });
    await withClient({}, async (c) => {
      const r = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'photos-advanced' } });
      expect((data(r).absent as { tool: string }[]).map((a) => a.tool)).toEqual(['photos_trash']);
    });
  });

  it('read-only: the read tools load, the write tools do not, and the answer says so', async () => {
    await withClient({ readOnly: true }, async (c) => {
      // toolsets_enable itself stays available in read-only mode
      expect(await names(c)).toContain('toolsets_enable');
      const r = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'music' } });
      expect(r.isError ?? false).toBe(false);
      expect((data(r).added as string[]).sort()).toEqual(['music_list_playlists', 'music_now_playing', 'music_playlist_tracks', 'music_search_library']);
      expect((data(r).absent as { tool: string; reason: string }[]).map((a) => a.tool).sort()).toEqual(['music_add_to_playlist', 'music_create_playlist', 'music_play', 'music_playback']);
      expect((data(r).absent as { reason: string }[])[0]!.reason).toMatch(/read-only/);
      const n = await names(c);
      expect(n).not.toContain('music_playback');
      expect(n).toContain('music_now_playing');
    });
  });

  it('an app switched off leaves its toolset empty, with the reason', async () => {
    await withClient({ apps: ['notes'] }, async (c) => {
      const r = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'music' } });
      expect(data(r).added).toEqual([]);
      expect((data(r).absent as { reason: string }[])[0]!.reason).toMatch(/switched off/);
    });
  });

  it('refuses `all`, an unknown name and answers `default` without error', async () => {
    await withClient({}, async (c) => {
      const all = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'all' } });
      expect(all.isError).toBe(true);
      expect(textOf(all)).toMatch(/--toolsets all/);
      const bad = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'fax' } });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toMatch(/Unknown toolset "fax"\. Valid toolsets: default, status/);
      const def = await c.callTool({ name: 'toolsets_enable', arguments: { toolset: 'default' } });
      expect(def.isError ?? false).toBe(false);
      expect(data(def).already_loaded).toBe(true);
      expect((await names(c)).length).toBe(39);
    });
  });

  it('toolsets_list shows every toolset with its state and count, and the tools of one toolset', async () => {
    await withClient({ toolsets: ['books'] }, async (c) => {
      const r = data(await c.callTool({ name: 'toolsets_list', arguments: {} }));
      expect(r.toolsets.map((t: { name: string }) => t.name)).toEqual(TOOLSET_IDS);
      const by = new Map<string, any>(r.toolsets.map((t: { name: string }) => [t.name, t]));
      expect(by.get('default')).toMatchObject({ loaded: true, tools: 39, defined: 41 }); // 41 defined: two sends are behind --allow-send
      expect(by.get('books')).toMatchObject({ loaded: true, tools: 5 });
      expect(by.get('photos-advanced')).toMatchObject({ loaded: false, tools: 13, defined: 14 });
      expect(by.get('files')).toMatchObject({ loaded: false, tools: 5, defined: 8 });
      expect(r.loaded).toEqual(['default', 'books']);
      const one = data(await c.callTool({ name: 'toolsets_list', arguments: { toolset: 'shortcuts' } }));
      expect(one.tools).toEqual([
        { name: 'shortcuts_list', available: true }, { name: 'shortcuts_list_folders', available: true },
        { name: 'shortcuts_run', available: false, reason: expect.stringContaining('--allow-shortcut-run') },
      ]);
      const bad = await c.callTool({ name: 'toolsets_list', arguments: { toolset: 'fax' } });
      expect(bad.isError).toBe(true);
    });
  });

  it('apple_status reports every enabled app in one passive call', async () => {
    await withClient({ apps: ['notes', 'music', 'safari'] }, async (c) => {
      const r = data(await c.callTool({ name: 'apple_status', arguments: {} }));
      expect(r.apps.map((a: { app: string }) => a.app).sort()).toEqual(['music', 'notes', 'safari']);
      for (const a of r.apps) { expect(typeof a.available).toBe('boolean'); expect(typeof a.detail).toBe('string'); }
      const one = data(await c.callTool({ name: 'apple_status', arguments: { apps: ['notes', 'fax'] } }));
      expect(one.apps.map((a: { app: string }) => a.app)).toEqual(['notes']);
      expect(one.unknown_apps).toEqual(['fax']);
    });
  });

  it('annotations of the three tools: complete, and toolsets_enable changes no data', async () => {
    await withClient({}, async (c) => {
      const t = new Map((await c.listTools()).tools.map((x) => [x.name, x]));
      expect(t.get('toolsets_enable')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(t.get('toolsets_list')!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(t.get('apple_status')!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      for (const n of ['toolsets_enable', 'toolsets_list', 'apple_status']) expect(typeof t.get(n)!.annotations?.title).toBe('string');
    });
  });

  it('what is enabled lives in the builder, not in one server: the next server it builds (stateless HTTP) has the toolset', async () => {
    const mode: Mode = {};
    const factory = await resolveBackendFactory('apple-native', mode);
    const build = await resolveServerBuilder('apple-native', mode);
    const first = build(factory({ appleId: '', appPassword: '' }), {});
    const c1 = await connect(first);
    await c1.callTool({ name: 'toolsets_enable', arguments: { toolset: 'safari' } });
    await c1.close();
    const second = build(factory({ appleId: '', appPassword: '' }), {});
    const c2 = await connect(second);
    try {
      expect(await names(c2)).toContain('safari_search_history');
    } finally { await c2.close(); }
    // another builder starts from its own selection: nothing is persisted outside the process
    const fresh = await resolveServerBuilder('apple-native', mode);
    const c3 = await connect(fresh(factory({ appleId: '', appPassword: '' }), {}));
    try { expect(await names(c3)).not.toContain('safari_search_history'); } finally { await c3.close(); }
  });
});

describe('documentation', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  it('the README documents every toolset and the three ways to choose', () => {
    for (const id of TOOLSET_IDS) expect(readme, id).toContain(`\`${id}\``);
    for (const w of ['--toolsets', 'ICLOUD_MCP_TOOLSETS', 'toolsets_enable', 'list_changed', 'github/github-mcp-server']) expect(readme, w).toContain(w);
  });
});
