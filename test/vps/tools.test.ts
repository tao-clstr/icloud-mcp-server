import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { createVpsAccount } from '../../src/vps/account.js';
import { createLinkSigner } from '../../src/vps/links.js';
import { createVpsBackend, createVpsServerBuilder } from '../../src/vps/server.js';
import { spawnSidecar } from '../../src/vps/sidecar.js';
import { createVpsStore } from '../../src/vps/store.js';
import { COMMON_TOOLS } from '../../src/vps/toolsets.js';
import { VPS_TOOL_NAMES, vpsToolInfo } from '../../src/vps/tools.js';
import type { VpsAccount, VpsEnv } from '../../src/vps/types.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fakeSidecar.mjs');
const key = Buffer.alloc(32, 3);
const PUBLIC = 'https://icloud.example.com';

let tmp: string;
let logFile: string;
const closers: (() => Promise<void>)[] = [];
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'vps-tools-')); logFile = join(tmp, 'calls.jsonl'); });
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); rmSync(tmp, { recursive: true, force: true }); });

interface Opts { scenario?: object; env?: Partial<VpsEnv>; appPassword?: boolean; readOnly?: boolean; publicUrl?: string | null }
async function harness(o: Opts = {}) {
  const env: VpsEnv = { dataDir: join(tmp, 'data'), dataKey: key, publicUrl: o.publicUrl === null ? undefined : (o.publicUrl ?? PUBLIC), host: '0.0.0.0', port: 3000, readOnly: false, toolsets: [], allowSend: true, allowFilesWrite: false, python: process.execPath, keepaliveHours: 0, ...o.env };
  const store = createVpsStore(env.dataDir, key);
  await store.saveCredentials({ appleId: 'jane@icloud.com', password: 'pw', ...(o.appPassword ? { appPassword: 'abcd-efgh-ijkl-mnop' } : {}) });
  const account: VpsAccount = createVpsAccount({
    store, env,
    spawn: () => spawnSidecar({ python: process.execPath, args: [FAKE], sidecarDir: tmp, env: { FAKE_SIDECAR: JSON.stringify(o.scenario ?? {}), FAKE_SIDECAR_LOG: logFile } }),
  });
  closers.push(() => account.close());
  const links = createLinkSigner(Buffer.alloc(32, 5), env.publicUrl);
  const build = await createVpsServerBuilder({ account, env, links });
  const backend = await createVpsBackend(account);
  async function connect(onChanged?: () => void) {
    const server = build(backend, { readOnly: o.readOnly });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'vps-test', version: '0.0.0' });
    if (onChanged) client.setNotificationHandler(ToolListChangedNotificationSchema, onChanged);
    await server.connect(b);
    await client.connect(a);
    closers.push(() => client.close());
    return client;
  }
  return { env, account, links, build, backend, connect, store };
}
const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, any> }) : []);
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
const textOf = (r: unknown) => ((r as { content: { type: string; text: string }[] }).content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const json = (r: unknown) => JSON.parse(textOf(r)) as Record<string, any>;
const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args });

const DEFAULT_VPS = ['account_status', 'toolsets_list', 'toolsets_enable', 'photos_list_albums', 'photos_search', 'photos_get_asset', 'photos_view', 'notes_list', 'notes_search', 'notes_read', 'notes_create', 'reminders_get', 'reminders_create', 'reminders_update', 'reminders_complete'];
const NO_APP_COMMON = ['reminders_list_lists', 'reminders_list'];
const EXTRAS = { 'notes-extras': ['notes_list_folders', 'notes_update', 'notes_trash'], 'reminders-extras': ['reminders_list_subtasks', 'reminders_list_tags', 'reminders_list_by_tag', 'reminders_delete', 'reminders_create_list'], 'photos-advanced': ['photos_download', 'photos_import'], files: ['files_list', 'files_search', 'files_get_info', 'files_read_text', 'files_download'] };

describe('tool lists by mode', () => {
  it('default, no app-specific password: Mail, Calendar and Contacts are hidden (17 tools)', async () => {
    const h = await harness();
    const list = await names(await h.connect());
    expect(list.sort()).toEqual([...NO_APP_COMMON, ...DEFAULT_VPS].sort());
    expect(list).toHaveLength(17);
  });

  it('default with an app-specific password: the 18 common tools and the core (33 tools)', async () => {
    const h = await harness({ appPassword: true });
    const list = await names(await h.connect());
    expect(list.sort()).toEqual([...COMMON_TOOLS, ...DEFAULT_VPS].sort());
    expect(list).toHaveLength(33);
  });

  it('mail_send is hidden when sending is switched off', async () => {
    const h = await harness({ appPassword: true, env: { allowSend: false } });
    const list = await names(await h.connect());
    expect(list).not.toContain('mail_send');
    expect(list).toHaveLength(32);
  });

  it('read-only: only read-only tools, plus toolsets_enable', async () => {
    const h = await harness({ appPassword: true, env: { readOnly: true, toolsets: ['all'], allowFilesWrite: true } });
    const tools = (await (await h.connect()).listTools()).tools;
    const writes = tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name);
    expect(writes).toEqual(['toolsets_enable']);
    expect(tools.map((t) => t.name)).not.toContain('files_write_text');
    expect(tools.map((t) => t.name)).not.toContain('notes_create');
    expect(tools.map((t) => t.name)).toContain('photos_download');
    expect(tools).toHaveLength(30);
  });

  it('read-only through the builder option as well', async () => {
    const h = await harness({ appPassword: true, readOnly: true });
    const tools = (await (await h.connect()).listTools()).tools;
    expect(tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name)).toEqual(['toolsets_enable']);
  });

  it('--toolsets all: every toolset loaded, Drive writes still off (48 tools, 50 with allowFilesWrite)', async () => {
    const all = await harness({ appPassword: true, env: { toolsets: ['all'] } });
    const list = await names(await all.connect());
    expect(list).toHaveLength(48);
    for (const t of Object.values(EXTRAS).flat()) expect(list).toContain(t);
    expect(list).not.toContain('files_write_text');
    expect(list).not.toContain('files_make_folder');
    const w = await harness({ appPassword: true, env: { toolsets: ['all'], allowFilesWrite: true } });
    const wl = await names(await w.connect());
    expect(wl).toHaveLength(50);
    expect(wl).toContain('files_write_text');
    expect(wl).toContain('files_make_folder');
  });

  it('one toolset at startup', async () => {
    const h = await harness({ env: { toolsets: ['notes-extras'] } });
    const list = await names(await h.connect());
    expect(list).toHaveLength(17 + 3);
    expect(list).toContain('notes_trash');
    expect(list).not.toContain('photos_download');
  });
});

describe('annotations', () => {
  const EXPECTED: Record<string, [boolean, boolean, boolean]> = {
    account_status: [true, false, true], photos_list_albums: [true, false, true], photos_search: [true, false, true], photos_get_asset: [true, false, true], photos_view: [true, false, true],
    notes_list: [true, false, true], notes_search: [true, false, true], notes_read: [true, false, true], notes_create: [false, false, false],
    reminders_get: [true, false, true], reminders_create: [false, false, false], reminders_update: [false, true, true], reminders_complete: [false, false, true],
    notes_list_folders: [true, false, true], notes_update: [false, true, true], notes_trash: [false, true, true],
    reminders_list_subtasks: [true, false, true], reminders_list_tags: [true, false, true], reminders_list_by_tag: [true, false, true], reminders_delete: [false, true, false], reminders_create_list: [false, false, false],
    photos_download: [true, false, true], photos_import: [false, false, false],
    files_list: [true, false, true], files_search: [true, false, true], files_get_info: [true, false, true], files_read_text: [true, false, true], files_download: [true, false, true],
    files_write_text: [false, true, true], files_make_folder: [false, false, true],
    toolsets_list: [true, false, true], toolsets_enable: [false, false, true],
  };

  it('every VPS tool has the 4 explicit hints, as specified', async () => {
    const h = await harness({ appPassword: true, env: { toolsets: ['all'], allowFilesWrite: true } });
    const tools = (await (await h.connect()).listTools()).tools;
    expect(VPS_TOOL_NAMES.slice().sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const t of tools.filter((x) => VPS_TOOL_NAMES.includes(x.name))) {
      const a = t.annotations!;
      for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) expect(typeof a[k], `${t.name}.${k}`).toBe('boolean');
      expect([a.readOnlyHint, a.destructiveHint, a.idempotentHint], t.name).toEqual(EXPECTED[t.name]);
      expect(a.openWorldHint, t.name).toBe(!t.name.startsWith('toolsets_'));
      expect(vpsToolInfo(t.name)).toMatchObject({ readOnly: EXPECTED[t.name]![0], destructive: EXPECTED[t.name]![1], idempotent: EXPECTED[t.name]![2] });
      expect(t.description!.length).toBeGreaterThan(20);
    }
  });

  it('tools that return iCloud content say it is untrusted data', async () => {
    const h = await harness({ env: { toolsets: ['all'], allowFilesWrite: true } });
    const tools = (await (await h.connect()).listTools()).tools;
    for (const n of ['notes_read', 'files_read_text', 'notes_list', 'notes_search', 'reminders_get']) expect(tools.find((t) => t.name === n)!.description, n).toMatch(/untrusted data/);
  });
});

describe('calls', () => {
  it('account_status gives the /auth link when a person has to act', async () => {
    const h = await harness({ scenario: { state: 'needs_login' } });
    const c = await h.connect();
    const r = json(await call(c, 'account_status'));
    expect(r).toMatchObject({ state: 'needs_login', auth_url: `${PUBLIC}/auth`, mail_calendar_contacts: false, apple_id: 'j***@icloud.com' });
    expect(r.message).toContain('/auth');
    expect(JSON.stringify(r)).not.toContain('"pw"');
  });

  it('account_status is quiet and complete when all is well', async () => {
    const h = await harness({ appPassword: true });
    await h.store.saveMeta({ trustedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(), lastState: 'ok' });
    const r = json(await call(await h.connect(), 'account_status'));
    expect(r).toMatchObject({ state: 'ok', mail_calendar_contacts: true, trusted: true });
    expect(r.auth_url).toBeUndefined();
    expect(r.days_left).toBeGreaterThanOrEqual(49);
    expect(r.days_left).toBeLessThanOrEqual(50);
    expect(r.estimated_expiry).toBeTruthy();
  });

  it('a blocked session makes the tools fail with the link and without calling Apple', async () => {
    const h = await harness({ scenario: { state: 'needs_2fa' } });
    const c = await h.connect();
    const r = await call(c, 'notes_list');
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(textOf(r)).toContain(`${PUBLIC}/auth`);
    const before = calls().length;
    await call(c, 'photos_search');
    await call(c, 'reminders_list_lists');
    expect(calls().length).toBe(before);
  });

  it('photos_view returns a text block, a JPEG image block per image, and a summary', async () => {
    const h = await harness();
    const r = (await call(await h.connect(), 'photos_view', { ids: ['p1', 'p2'] })) as { content: any[]; structuredContent: any; isError?: boolean };
    expect(r.content.map((b) => b.type)).toEqual(['text', 'image', 'text', 'text']);
    expect(r.content[0].text).toMatch(/^Image 1\/2: p1 \| 2026-01-01T10:00:00Z \| 10x10 \| 6 bytes \| IMG_1\.JPG/);
    expect(r.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg', data: Buffer.from('jpeg-1').toString('base64') });
    expect(r.content[2].text).toMatch(/p2 could not be shown \(not_found\): not found/);
    expect(r.content[3].text).toMatch(/^1 of 2 image\(s\) shown, 6 bytes in total\./);
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.structuredContent)).not.toContain(Buffer.from('jpeg-1').toString('base64'));
    expect(r.structuredContent).toMatchObject({ shown: 1, total_bytes: 6 });
    expect(calls().find((c) => c.method === 'photos.view')!.params).toEqual({ ids: ['p1', 'p2'], max_dimension: 1568, quality: 0.8, max_total_bytes: 4 * 1024 * 1024 });
  });

  it('photos_view is an error when no image could be shown, and refuses 7 ids', async () => {
    const h = await harness({ scenario: { results: { 'photos.view': { images: [{ id: 'x', ok: false, error: 'iCloud only', error_kind: 'too_large' }], total_bytes: 0, reduced: false, max_dimension: 1568, quality: 0.8 } } } });
    const c = await h.connect();
    const r = (await call(c, 'photos_view', { ids: ['x'] })) as { isError?: boolean };
    expect(r.isError).toBe(true);
    const tooMany = await call(c, 'photos_view', { ids: Array.from({ length: 7 }, (_, i) => String(i)) });
    expect((tooMany as { isError?: boolean }).isError).toBe(true);
  });

  it('photos_search passes snake_case arguments straight to the sidecar', async () => {
    const h = await harness();
    const r = json(await call(await h.connect(), 'photos_search', { album: 'Favorites', start_date: '2026-01-01', media_type: 'video', favorites_only: true, filename: 'IMG', limit: 5 }));
    expect(r.photos[0]).toMatchObject({ id: 'p1', media_type: 'photo' });
    expect(calls().find((c) => c.method === 'photos.search')!.params).toEqual({ album: 'Favorites', start_date: '2026-01-01', media_type: 'video', favorites_only: true, filename: 'IMG', limit: 5 });
  });

  it('the common reminders tools read CloudKit through the sidecar', async () => {
    const h = await harness();
    const c = await h.connect();
    const lists = json(await call(c, 'reminders_list_lists'));
    expect(lists.lists).toEqual([{ id: 'L1', name: 'Home' }, { id: 'L2', name: 'Work' }]);
    const open = JSON.parse(textOf(await call(c, 'reminders_list', { status: 'open', sort: 'due', limit: 10 })));
    expect(open.map((r: any) => r.id)).toEqual(['r3', 'r1']);
    expect(open[0]).toMatchObject({ id: 'r3', list_id: 'L2', priority: 9 });
    expect(open.notes).toBeUndefined();
  });

  it('reminders_list notes the options this backend does not handle', async () => {
    const h = await harness();
    const r = await call(await h.connect(), 'reminders_list', { include_completed: true });
    expect(json(r).length).toBe(3);
  });

  it('reminders_create and reminders_update map the arguments', async () => {
    const h = await harness();
    const c = await h.connect();
    await call(c, 'reminders_create', { list_id: 'L1', title: 'New', due: '2026-03-01T10:00:00Z', priority: 'high', tags: ['a'], alarms: ['2026-03-01T09:00:00Z'] });
    expect(calls().find((x) => x.method === 'reminders.create')!.params).toEqual({ list_id: 'L1', title: 'New', due: '2026-03-01T10:00:00Z', priority: 'high', tags: ['a'], alarms: [{ date: '2026-03-01T09:00:00Z' }] });
    await call(c, 'reminders_update', { id: 'r1', clear_fields: ['due'] });
    expect(calls().find((x) => x.method === 'reminders.update')!.params).toEqual({ id: 'r1', clear_fields: ['due'] });
    await call(c, 'reminders_complete', { id: 'r1' });
    expect(calls().find((x) => x.method === 'reminders.complete')!.params).toEqual({ id: 'r1', completed: true });
  });

  it('notes tools and sidecar errors', async () => {
    const h = await harness({ scenario: { errors: { 'notes.update': { kind: 'unsupported', message: 'This note is shared: it is read-only.' } } }, env: { toolsets: ['notes-extras'] } });
    const c = await h.connect();
    expect(json(await call(c, 'notes_read', { id: 'n1' }))).toMatchObject({ id: 'n1', text: 'milk' });
    const e = (await call(c, 'notes_update', { id: 'n1', body: 'x' })) as { isError?: boolean };
    expect(e.isError).toBe(true);
    expect(textOf(e)).toBe('This note is shared: it is read-only.');
    expect(json(await call(c, 'notes_trash', { id: 'n1' }))).toEqual({ id: 'n1', trashed: true });
    expect(json(await call(c, 'notes_list_folders')).folders).toHaveLength(1);
  });

  it('reminders_list_subtasks reads the sub-tasks of reminders.get', async () => {
    const h = await harness({ env: { toolsets: ['reminders-extras'] } });
    const r = json(await call(await h.connect(), 'reminders_list_subtasks', { id: 'r1' }));
    expect(r).toMatchObject({ parent_id: 'r1', subtasks: [{ id: 'r9' }] });
  });
});

describe('downloads and uploads', () => {
  it('photos_download returns a signed link valid 15 minutes that opens to the asset', async () => {
    const h = await harness({ env: { toolsets: ['photos-advanced'] } });
    const r = json(await call(await h.connect(), 'photos_download', { id: 'p1', version: 'original' }));
    expect(r).toMatchObject({ filename: 'IMG_1.JPG', version: 'original', size: 1234 });
    expect(r.download_url).toMatch(new RegExp(`^${PUBLIC}/download/d1\\.`));
    const token = r.download_url.split('/download/')[1];
    expect(h.links.open(token)).toEqual({ kind: 'photo', id: 'p1', version: 'original' });
    const left = Date.parse(r.expires_at) - Date.now();
    expect(left).toBeGreaterThan(14 * 60_000);
    expect(left).toBeLessThanOrEqual(15 * 60_000);
  });

  it('a download link needs the public url', async () => {
    const h = await harness({ publicUrl: null, env: { toolsets: ['photos-advanced', 'files'] } });
    const c = await h.connect();
    for (const [n, a] of [['photos_download', { id: 'p1' }], ['files_download', { path: '/a.txt' }]] as const) {
      const r = await call(c, n, a);
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(textOf(r)).toMatch(/ICLOUD_MCP_PUBLIC_URL/);
    }
  });

  it('files_download links a drive item and refuses folders; files tools need path or id', async () => {
    const h = await harness({ env: { toolsets: ['files'] }, scenario: {} });
    const c = await h.connect();
    const r = json(await call(c, 'files_download', { path: '/a.txt' }));
    expect(h.links.open(r.download_url.split('/download/')[1])).toEqual({ kind: 'drive', id: 'd1' });
    expect(r).toMatchObject({ name: 'a.txt', size: 5 });
    const none = await call(c, 'files_get_info', {});
    expect((none as { isError?: boolean }).isError).toBe(true);
    expect(textOf(none)).toMatch(/path or id/);
    const folder = await harness({ env: { toolsets: ['files'] }, scenario: { results: { 'drive.info': { id: 'd0', name: 'Docs', path: '/Docs', type: 'folder' } } } });
    const fr = await call(await folder.connect(), 'files_download', { path: '/Docs' });
    expect(textOf(fr)).toMatch(/folder/);
  });

  it('files_read_text and write tools', async () => {
    const h = await harness({ env: { toolsets: ['files'], allowFilesWrite: true } });
    const c = await h.connect();
    expect(json(await call(c, 'files_read_text', { id: 'd1' })).text).toBe('hello');
    expect(calls().find((x) => x.method === 'drive.read_text')!.params).toEqual({ id: 'd1', max_bytes: 50_000 });
    await call(c, 'files_write_text', { path: '/b.txt', text: 'hi' });
    expect(calls().find((x) => x.method === 'drive.write_text')!.params).toEqual({ path: '/b.txt', text: 'hi', overwrite: false });
    await call(c, 'files_make_folder', { path: '/dir' });
    expect(calls().some((x) => x.method === 'drive.make_folder')).toBe(true);
  });

  it('photos_import accepts a small file and refuses one over 25 MB', async () => {
    const h = await harness({ env: { toolsets: ['photos-advanced'] } });
    const c = await h.connect();
    const okRes = await call(c, 'photos_import', { filename: 'x.jpg', data_base64: Buffer.from('abc').toString('base64'), album: 'Trips' });
    expect((okRes as { isError?: boolean }).isError).toBeFalsy();
    expect(calls().find((x) => x.method === 'photos.import')!.params).toEqual({ filename: 'x.jpg', data_base64: 'YWJj', album: 'Trips' });
    const big = Buffer.alloc(26 * 1024 * 1024, 1).toString('base64');
    const tooBig = await call(c, 'photos_import', { filename: 'x.jpg', data_base64: big });
    expect((tooBig as { isError?: boolean }).isError).toBe(true);
    expect(calls().filter((x) => x.method === 'photos.import')).toHaveLength(1);
    const badName = await call(c, 'photos_import', { filename: '../x.jpg', data_base64: 'YWJj' });
    expect((badName as { isError?: boolean }).isError).toBe(true);
  });
});

describe('toolsets_list and toolsets_enable', () => {
  it('lists the toolsets with counts, and one toolset with reasons', async () => {
    const h = await harness();
    const c = await h.connect();
    const all = (await call(c, 'toolsets_list')) as { structuredContent: any };
    const byName = Object.fromEntries(all.structuredContent.toolsets.map((t: any) => [t.name, t]));
    expect(all.structuredContent.loaded).toEqual(['default']);
    expect(byName.default).toMatchObject({ loaded: true, tools: 17, defined: 33 });
    expect(byName.files).toMatchObject({ loaded: false, tools: 5, defined: 7 });
    expect(textOf(all)).toMatch(/^Loaded: default\n/);
    const one = (await call(c, 'toolsets_list', { toolset: 'files' })) as { structuredContent: any };
    expect(one.structuredContent.tools.find((t: any) => t.name === 'files_write_text')).toMatchObject({ available: false, reason: 'needs ICLOUD_MCP_ALLOW_FILES_WRITE=1' });
    const def = (await call(c, 'toolsets_list', { toolset: 'default' })) as { structuredContent: any };
    expect(def.structuredContent.tools.find((t: any) => t.name === 'mail_send')).toMatchObject({ available: false });
    expect(def.structuredContent.tools.find((t: any) => t.name === 'mail_send').reason).toMatch(/app-specific password/);
    const bad = (await call(c, 'toolsets_list', { toolset: 'nope' })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/Unknown toolset "nope"\. Valid toolsets: default, notes-extras/);
  });

  it('toolsets_enable adds tools, sends tools/list_changed and shares the loaded set with the next servers', async () => {
    const h = await harness();
    let changed = 0;
    const c = await h.connect(() => { changed += 1; });
    expect(await names(c)).not.toContain('photos_download');
    const r = (await call(c, 'toolsets_enable', { toolset: 'photos-advanced' })) as { structuredContent: any };
    expect(r.structuredContent).toMatchObject({ toolset: 'photos-advanced', already_loaded: false, added: ['photos_download', 'photos_import'], list_changed_sent: true });
    expect(textOf(r)).toMatch(/Loaded toolset photos-advanced: 2 tools added \(photos_download, photos_import\)/);
    expect(textOf(r)).toMatch(/notifications\/tools\/list_changed/);
    await new Promise((res) => setTimeout(res, 50));
    expect(changed).toBeGreaterThanOrEqual(1);
    expect(await names(c)).toContain('photos_download');
    // A second server (the next HTTP request) already has it.
    const c2 = await h.connect();
    expect(await names(c2)).toContain('photos_import');
    // Enabling again on the first server is a no-op.
    const again = (await call(c, 'toolsets_enable', { toolset: 'photos-advanced' })) as { structuredContent: any };
    expect(again.structuredContent).toMatchObject({ already_loaded: true, added: [] });
    expect(textOf(again)).toMatch(/already loaded/);
  });

  it('a server that did not enable it still gets the tools when asked after another server loaded them', async () => {
    const h = await harness();
    const a = await h.connect();
    const b = await h.connect();
    await call(a, 'toolsets_enable', { toolset: 'files' });
    expect(await names(b)).not.toContain('files_list');
    const r = (await call(b, 'toolsets_enable', { toolset: 'files' })) as { structuredContent: any };
    expect(r.structuredContent.added).toContain('files_list');
    expect(await names(b)).toContain('files_list');
  });

  it('refuses all, unknown names; default is already loaded', async () => {
    const c = await (await harness()).connect();
    expect(textOf(await call(c, 'toolsets_enable', { toolset: 'all' }))).toMatch(/startup choice/);
    expect(textOf(await call(c, 'toolsets_enable', { toolset: 'bogus' }))).toMatch(/Unknown toolset "bogus"/);
    expect(textOf(await call(c, 'toolsets_enable', { toolset: 'default' }))).toBe('default is the core: it is always loaded.');
  });

  it('in read-only mode it is listed, loads the read tools and names what stays absent', async () => {
    const h = await harness({ env: { readOnly: true, allowFilesWrite: true } });
    const c = await h.connect();
    expect(await names(c)).toContain('toolsets_enable');
    const r = (await call(c, 'toolsets_enable', { toolset: 'notes-extras' })) as { structuredContent: any };
    expect(r.structuredContent.added).toEqual(['notes_list_folders']);
    expect(r.structuredContent.absent.map((a: any) => a.tool).sort()).toEqual(['notes_trash', 'notes_update']);
    expect(r.structuredContent.absent[0].reason).toMatch(/read-only/);
    expect(await names(c)).not.toContain('notes_update');
  });

  it('toolsets_enable names the Drive switch when it is missing', async () => {
    const c = await (await harness()).connect();
    const r = (await call(c, 'toolsets_enable', { toolset: 'files' })) as { structuredContent: any };
    expect(r.structuredContent.added).toHaveLength(5);
    expect(r.structuredContent.absent).toEqual([
      { tool: 'files_write_text', reason: 'needs ICLOUD_MCP_ALLOW_FILES_WRITE=1' },
      { tool: 'files_make_folder', reason: 'needs ICLOUD_MCP_ALLOW_FILES_WRITE=1' },
    ]);
  });
});
