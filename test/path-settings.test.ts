// Path and cache settings of the native backend: exportDir, filesRoot, ocrCache, dbPaths. Precedence (flag > env > config file),
// strict validation, buildNativeConfig, the typing of NativeOptions, and that every module receives its own dbPath / exportDir.
// Only fake /tmp paths: nothing is read from the real Apple apps.
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { statSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { nativeOptions, takeNativeFlags } from '../src/cli.js';
import { validateAppConfig, saveAppConfig, loadAppConfig, type AppConfig } from '../src/appConfig.js';
import { parseDbPathSpec, pathSettingsFromEnv, describePathSettings, PATH_SETTINGS } from '../src/modes.js';
import { buildNativeConfig, type NativeOptions } from '../src/native/index.js';
import type { NativeOptions as BackendNativeOptions } from '../src/backends.js';
import { DB_PATH_APPS } from '../src/native/config.js';
import { UserError } from '../src/types.js';

const base = (extra: Partial<AppConfig> = {}): AppConfig => ({ port: 3000, tunnel: { kind: 'tailscale' }, ...extra });
// resolve(): on Windows an absolute path gets a drive letter and backslashes, and the code under test returns that form.
const FAKE = resolve('/tmp/icloud-mcp-fake-settings');

describe('flags', () => {
  it('parses the four settings, both "--x v" and "--x=v" forms, db-path repeatable', () => {
    const { rest, flags } = takeNativeFlags(['--export-dir', '/tmp/e', '--files-root=~/Docs', '--no-ocr-cache', '--db-path', 'safari=/tmp/h.db', '--db-path=notes=/tmp/n.sqlite', 'x']);
    expect(rest).toEqual(['x']);
    expect(flags).toEqual({ exportDir: '/tmp/e', filesRoot: '~/Docs', ocrCache: false, dbPaths: { safari: '/tmp/h.db', notes: '/tmp/n.sqlite' } });
    expect(takeNativeFlags(['--ocr-cache']).flags.ocrCache).toBe(true);
  });
  it('refuses relative paths, empty values, missing values and unknown apps', () => {
    expect(() => takeNativeFlags(['--export-dir', 'rel/dir'])).toThrow(/relative path/);
    expect(() => takeNativeFlags(['--files-root='])).toThrow(/empty/);
    expect(() => takeNativeFlags(['--export-dir'])).toThrow(/needs a value/);
    expect(() => takeNativeFlags(['--export-dir', '--read-only'])).toThrow(/needs a value/);
    expect(() => takeNativeFlags(['--db-path', 'safari'])).toThrow(/app=PATH/);
    expect(() => takeNativeFlags(['--db-path', 'safari='])).toThrow(/empty/);
    expect(() => takeNativeFlags(['--db-path', 'safari=relative.db'])).toThrow(/relative path/);
    expect(() => takeNativeFlags(['--db-path', 'calendar=/tmp/x.db'])).toThrow(/unknown app "calendar"/);
    expect(() => takeNativeFlags(['--export-dir', '~bob/x'])).toThrow(UserError);
  });
  it('parseDbPathSpec keeps "=" inside the path', () => {
    expect(parseDbPathSpec('maps=/tmp/a=b/db')).toEqual(['maps', '/tmp/a=b/db']);
  });
});

describe('environment', () => {
  it('reads every variable; empty ones count as unset', () => {
    expect(pathSettingsFromEnv({ ICLOUD_MCP_EXPORT_DIR: '/tmp/e', ICLOUD_MCP_FILES_ROOT: '', ICLOUD_MCP_OCR_CACHE: '0', ICLOUD_MCP_DB_PATH_SAFARI: '/tmp/h.db', ICLOUD_MCP_DB_PATH_MAIL: '  ' }))
      .toEqual({ exportDir: '/tmp/e', ocrCache: false, dbPaths: { safari: '/tmp/h.db' } });
    expect(pathSettingsFromEnv({ ICLOUD_MCP_OCR_CACHE: '1' }).ocrCache).toBe(true);
  });
  it('rejects a bad value naming the variable', () => {
    expect(() => pathSettingsFromEnv({ ICLOUD_MCP_EXPORT_DIR: 'rel' })).toThrow(/ICLOUD_MCP_EXPORT_DIR/);
    expect(() => pathSettingsFromEnv({ ICLOUD_MCP_OCR_CACHE: 'yes' })).toThrow(/ICLOUD_MCP_OCR_CACHE must be 0 or 1/);
    expect(() => pathSettingsFromEnv({ ICLOUD_MCP_DB_PATH_CALENDAR: '/tmp/x' })).toThrow(/ICLOUD_MCP_DB_PATH_CALENDAR: unknown app/);
    expect(() => pathSettingsFromEnv({ ICLOUD_MCP_DB_PATH_NOTES: 'x.db' })).toThrow(/relative path/);
  });
});

describe('config file keys', () => {
  it('accepts valid keys and round-trips them through the file (mode 0600)', () => {
    const home = mkdtempSync(join(tmpdir(), 'icloud-mcp-ps-'));
    try {
      const env = { ICLOUD_MCP_HOME: home };
      saveAppConfig(base({ exportDir: '~/Exports', filesRoot: '/tmp/files', ocrCache: false, dbPaths: { photos: '/tmp/Photos.sqlite', safari: '~/h.db' } }), env);
      if (process.platform !== 'win32') expect(statSync(join(home, 'config.json')).mode & 0o777).toBe(0o600); // POSIX permission bits do not exist on Windows
      expect(loadAppConfig(env)).toMatchObject({ exportDir: '~/Exports', filesRoot: '/tmp/files', ocrCache: false, dbPaths: { photos: '/tmp/Photos.sqlite', safari: '~/h.db' } });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('refuses relative, empty, non-string, unknown-app and wrongly typed values', () => {
    const bad = (o: Record<string, unknown>) => () => validateAppConfig({ port: 3000, tunnel: { kind: 'none' }, ...o });
    expect(bad({ exportDir: 'rel' })).toThrow(/"exportDir".*relative/);
    expect(bad({ filesRoot: '' })).toThrow(/"filesRoot".*empty/);
    expect(bad({ exportDir: 3 })).toThrow(/"exportDir" must be a path string/);
    expect(bad({ ocrCache: 'no' })).toThrow(/"ocrCache" must be a boolean/);
    expect(bad({ dbPaths: ['x'] })).toThrow(/"dbPaths" must be an object/);
    expect(bad({ dbPaths: { calendar: '/tmp/x' } })).toThrow(/unknown app "calendar"/);
    expect(bad({ dbPaths: { notes: 'rel.db' } })).toThrow(/relative/);
    expect(bad({ dbPaths: { notes: '' } })).toThrow(/empty/);
  });
});

describe('precedence flag > env > config', () => {
  const cfg = base({ exportDir: '/tmp/cfg', filesRoot: '/tmp/cfgroot', ocrCache: false, dbPaths: { safari: '/tmp/cfg-h.db', notes: '/tmp/cfg-n' } });
  const env = { ICLOUD_MCP_EXPORT_DIR: '/tmp/env', ICLOUD_MCP_FILES_ROOT: '/tmp/envroot', ICLOUD_MCP_OCR_CACHE: '1', ICLOUD_MCP_DB_PATH_SAFARI: '/tmp/env-h.db', ICLOUD_MCP_DB_PATH_MAPS: '/tmp/env-m' };
  it('config alone', () => {
    expect(nativeOptions(false, {}, cfg)).toMatchObject({ exportDir: '/tmp/cfg', filesRoot: '/tmp/cfgroot', ocrCache: false, dbPaths: { safari: '/tmp/cfg-h.db', notes: '/tmp/cfg-n' } });
  });
  it('environment beats config (dbPaths per app)', () => {
    expect(nativeOptions(false, env, cfg)).toMatchObject({ exportDir: '/tmp/env', filesRoot: '/tmp/envroot', ocrCache: true, dbPaths: { safari: '/tmp/env-h.db', notes: '/tmp/cfg-n', maps: '/tmp/env-m' } });
  });
  it('flag beats environment and config', () => {
    const { flags } = takeNativeFlags(['--export-dir', '/tmp/flag', '--files-root', '/tmp/flagroot', '--no-ocr-cache', '--db-path', 'safari=/tmp/flag-h.db']);
    expect(nativeOptions(false, env, cfg, false, flags)).toMatchObject({ exportDir: '/tmp/flag', filesRoot: '/tmp/flagroot', ocrCache: false, dbPaths: { safari: '/tmp/flag-h.db', notes: '/tmp/cfg-n', maps: '/tmp/env-m' } });
  });
  it('a default launch adds none of the new keys', () => {
    expect(nativeOptions(false, {}, base())).toEqual({ readOnly: false, allowSend: false });
  });
  it('a launch flag is never written to the config file', () => {
    const home = mkdtempSync(join(tmpdir(), 'icloud-mcp-ps-'));
    try {
      saveAppConfig(base({ exportDir: '/tmp/cfg' }), { ICLOUD_MCP_HOME: home });
      const before = readFileSync(join(home, 'config.json'), 'utf8');
      nativeOptions(false, {}, loadAppConfig({ ICLOUD_MCP_HOME: home }), false, takeNativeFlags(['--export-dir', '/tmp/flag']).flags);
      expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(before);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe('buildNativeConfig', () => {
  it('carries the values to every concerned app, expanding ~', () => {
    const c = buildNativeConfig({ exportDir: '~/Exports', filesRoot: '/tmp/root', ocrCache: false, dbPaths: { notes: '/tmp/n.sqlite', photos: '/tmp/P.sqlite', safari: '~/h.db' } });
    for (const id of ['photos', 'mail', 'messages', 'notes', 'voicememos', 'iwork'] as const) expect(c.apps[id].exportDir).toBe(join(homedir(), 'Exports'));
    expect(c.apps.files.root).toBe(resolve('/tmp/root'));
    expect(c.apps.photos.ocrCache).toBe(false);
    expect(c.apps.notes.dbPath).toBe(resolve('/tmp/n.sqlite'));
    expect(c.apps.photos.dbPath).toBe(resolve('/tmp/P.sqlite'));
    expect(c.apps.safari.dbPath).toBe(join(homedir(), 'h.db'));
    expect(c.apps.calendar.exportDir).toBeUndefined();
    expect(c.apps.shortcuts.exportDir).toBeUndefined();
  });
  it('keeps the defaults and the other switches when nothing is given', () => {
    const c = buildNativeConfig({ allowSend: true });
    expect(c.apps.photos.ocrCache).toBe(true);
    expect(c.apps.mail.allowSend).toBe(true);
    expect(c.apps.notes.dbPath).toBeUndefined();
  });
  it('refuses a relative path and an unknown app', () => {
    expect(() => buildNativeConfig({ exportDir: 'rel' })).toThrow(/exportDir: .*relative/);
    expect(() => buildNativeConfig({ filesRoot: '' })).toThrow(/filesRoot: .*empty/);
    expect(() => buildNativeConfig({ dbPaths: { calendar: '/tmp/x' } })).toThrow(/unknown app "calendar"/);
    expect(() => buildNativeConfig({ dbPaths: { notes: 'x.db' } })).toThrow(/dbPaths\.notes/);
  });
  it('every app listed for dbPaths exists in the config', () => {
    const c = buildNativeConfig({});
    for (const id of DB_PATH_APPS) expect(Object.keys(c.apps)).toContain(id);
  });
});

describe('types', () => {
  it('backends.ts reuses the native NativeOptions (same type, no cast needed)', () => {
    const o: NativeOptions = { exportDir: '/tmp/e', filesRoot: '/tmp/r', ocrCache: true, dbPaths: { notes: '/tmp/n' }, toolsets: ['all'], allowFilesWrite: true };
    const same: BackendNativeOptions = o;
    const back: NativeOptions = same;
    expect(back).toBe(o);
    const src = readFileSync(new URL('../src/backends.ts', import.meta.url), 'utf8');
    expect(src).toContain("import('./native/index.js').NativeOptions");
    expect(src).not.toMatch(/^import .* from '\.\/native\/index\.js'/m);
  });
});

describe('help and setup text', () => {
  it('describes every setting with flag, env and key', () => {
    const lines = describePathSettings({ exportDir: '/tmp/e', ocrCache: false, dbPaths: { notes: '/tmp/n' } }).join('\n');
    expect(lines).toContain('Export folder: /tmp/e');
    expect(lines).toContain('Photos OCR cache: off');
    expect(lines).toContain('notes=/tmp/n');
    expect(PATH_SETTINGS.map((s) => s.key.split(' ')[0])).toEqual(['exportDir', 'filesRoot', 'ocrCache', 'dbPaths']);
  });
});

describe('every module receives its settings', () => {
  const cfg = buildNativeConfig({ exportDir: join(FAKE, 'exports'), filesRoot: join(FAKE, 'files'), dbPaths: Object.fromEntries(DB_PATH_APPS.map((a) => [a, join(FAKE, `${a}.db`)])) });

  it('messages: dbPath and exportDir', async () => {
    const { getBackend } = await import('../src/native/modules/messages/index.js');
    const { resolveExportDir } = await import('../src/native/modules/messages/attachments.js');
    expect((getBackend(cfg) as unknown as { dbPath: string }).dbPath).toBe(join(FAKE, 'messages.db'));
    expect(resolveExportDir(cfg.apps.messages.exportDir)).toBe(join(FAKE, 'exports'));
  });
  it('notes: dbPath and exportDir', async () => {
    const { createBackend } = await import('../src/native/modules/notes/index.js');
    const { resolveExportDir } = await import('../src/native/modules/notes/extras.js');
    const st = await createBackend(cfg.apps.notes as Record<string, unknown>).status();
    expect(st.detail).toContain(join(FAKE, 'notes.db'));
    expect(resolveExportDir(cfg.apps.notes.exportDir).dir).toBe(join(FAKE, 'exports'));
  });
  it('mail: dbPath and exportDir', async () => {
    const { createNativeBackend } = await import('../src/native/modules/mail/native.js');
    const { resolveMailExportDir } = await import('../src/native/modules/mail/attachments.js');
    expect((createNativeBackend(cfg) as unknown as { dbPath(): string }).dbPath()).toBe(join(FAKE, 'mail.db'));
    expect(resolveMailExportDir(cfg.apps.mail.exportDir)).toEqual({ dir: join(FAKE, 'exports'), isDefault: false });
  });
  it('reminders: dbPath', async () => {
    const { module: reminders } = await import('../src/native/modules/reminders/index.js');
    const tool = reminders.tools.find((t) => t.name === 'reminders_list_tags');
    expect(tool).toBeTruthy();
    // The handler opens the configured file first: the error names it.
    await expect(Promise.resolve().then(() => tool!.handler({} as never, { config: cfg, appConfig: cfg.apps.reminders as Record<string, unknown>, log: () => {} }))).rejects.toThrow(join(FAKE, 'reminders.db'));
  });
  it('safari: dbPath is History.db, the other files keep their own settings', async () => {
    const { resolvePaths } = await import('../src/native/modules/safari/store.js');
    expect(resolvePaths(cfg.apps.safari as Record<string, unknown>).history).toBe(join(FAKE, 'safari.db'));
  });
  it('voicememos: dbPath and exportDir', async () => {
    const { resolvePaths } = await import('../src/native/modules/voicememos/store.js');
    const p = resolvePaths(cfg.apps.voicememos as Record<string, unknown>);
    expect(p.dbPath).toBe(join(FAKE, 'voicememos.db'));
    expect(p.exportDir).toBe(join(FAKE, 'exports'));
    expect(p.exportIsDefault).toBe(false);
  });
  it('books: dbPath', async () => {
    const { createBackend } = await import('../src/native/modules/books/index.js');
    // A synthetic library at a fake /tmp path: found only if the configured dbPath is the one that is read.
    const dir = mkdtempSync(join(tmpdir(), 'icloud-mcp-books-'));
    try {
      const file = join(dir, 'MyLibrary.sqlite');
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE ZBKLIBRARYASSET (Z_PK INTEGER PRIMARY KEY, ZTITLE VARCHAR, ZSORTTITLE VARCHAR, ZAUTHOR VARCHAR, ZSORTAUTHOR VARCHAR, ZLASTOPENDATE REAL, ZREADINGPROGRESS REAL, ZDATEFINISHED REAL, ZISFINISHED INTEGER, ZPURCHASEDATE REAL); INSERT INTO ZBKLIBRARYASSET (ZTITLE) VALUES (\'Synthetic\');');
      db.close();
      const mine = createBackend({ dbPath: file });
      expect(mine.listLibrary({ sort: 'title', limit: 5, offset: 0 } as never).total).toBe(1);
      expect(() => createBackend({ dbPath: join(dir, 'missing.sqlite') }).listLibrary({ sort: 'title', limit: 5, offset: 0 } as never)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('podcasts and maps: dbPath', async () => {
    const pod = await import('../src/native/modules/podcasts/library.js');
    const maps = await import('../src/native/modules/maps/db.js');
    expect(pod.resolveDbPath(cfg.apps.podcasts as Record<string, unknown>)).toBe(join(FAKE, 'podcasts.db'));
    expect(maps.resolveDbPath(cfg.apps.maps as Record<string, unknown>)).toBe(join(FAKE, 'maps.db'));
  });
  it('photos: dbPath reaches the library reader, exportDir and ocrCache the backend', async () => {
    const { vi } = await import('vitest');
    vi.resetModules();
    const opened: unknown[] = [];
    vi.doMock('../src/native/modules/photos/library-db.js', async (orig) => ({
      ...(await orig<typeof import('../src/native/modules/photos/library-db.js')>()),
      openPhotosLibraryDb: (o?: unknown) => { opened.push(o); return { available: () => ({ ok: false, path: '', reason: 'fake', schema: {} }), close() {} }; },
    }));
    try {
      const { createBackend } = await import('../src/native/modules/photos/index.js');
      const b = createBackend({ ...cfg.apps.photos, ocrCache: false } as Record<string, unknown>, { helper: async () => ({}) as never });
      expect(b.exportDir()).toBe(join(FAKE, 'exports'));
      await b.libraryStats().catch(() => undefined);
      expect(opened).toEqual([{ dbPath: join(FAKE, 'photos.db') }]);
    } finally { vi.doUnmock('../src/native/modules/photos/library-db.js'); vi.resetModules(); }
  });
  it('files: root', async () => {
    const { configuredRoot } = await import('../src/native/modules/files/paths.js');
    expect(configuredRoot(cfg.apps.files as Record<string, unknown>)).toBe(join(FAKE, 'files'));
  });
  it('iwork: exportDir, created 0700', async () => {
    const { resolveExportDir } = await import('../src/native/modules/iwork/export.js');
    expect(resolveExportDir(cfg.apps.iwork.exportDir)).toBe(join(FAKE, 'exports'));
    const src = readFileSync(new URL('../src/native/modules/iwork/export.ts', import.meta.url), 'utf8');
    expect(src).toContain('mkdirSync(dir, { recursive: true, mode: 0o700 })');
  });
});
