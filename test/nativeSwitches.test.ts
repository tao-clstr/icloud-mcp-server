import { describe, expect, it } from 'vitest';
import { buildNativeConfig, getExtraToolDefs } from '../src/native/index.js';

const names = (o: Parameters<typeof buildNativeConfig>[0]) => getExtraToolDefs(buildNativeConfig(o)).map((t) => t.name);
const appsOf = (list: string[]) => new Set(list.map((n) => n.split('_')[0]));

describe('buildNativeConfig: apps and opt-in switches', () => {
  it('keeps the previous behaviour by default: every app, nothing opt-in', () => {
    const c = buildNativeConfig();
    expect(c.readOnly).toBe(false);
    expect(c.apps.mail.allowSend).toBe(false);
    expect(c.apps.messages.allowSend).toBe(false);
    expect(c.apps.files.allowWrite).toBe(false);
    expect(c.apps.shortcuts).toMatchObject({ allowRun: false, allowed: [] });
    expect(c.apps.photos.allowDelete).toBe(false);
    expect(c.apps.iwork.allowExport).toBe(false);
    for (const a of Object.values(c.apps)) expect(a.enabled).toBe(true);
  });
  it('--apps photos,safari lists only those apps', () => {
    expect(appsOf(names({ apps: ['photos', 'safari'] }))).toEqual(new Set(['photos', 'safari']));
    expect(names({ apps: ['photos', 'safari'] })).toContain('photos_status');
  });
  it('--disable-apps removes apps, and applies after --apps', () => {
    const all = appsOf(names({}));
    const without = appsOf(names({ disableApps: ['maps', 'books'] }));
    expect(all.has('maps') && all.has('books')).toBe(true);
    expect(without.has('maps') || without.has('books')).toBe(false);
    expect(without.has('photos')).toBe(true);
    expect(appsOf(names({ apps: ['photos', 'safari'], disableApps: ['safari'] }))).toEqual(new Set(['photos']));
  });
  it('refuses an unknown app with the valid list', () => {
    expect(() => buildNativeConfig({ apps: ['fax'] })).toThrow(/unknown app "fax"\. Valid apps: messages, notes/);
    expect(() => buildNativeConfig({ disableApps: ['fax'] })).toThrow(/disableApps/);
  });
  it('shortcuts_run needs allowShortcutRun; the named list lands in apps.shortcuts.allowed', () => {
    expect(names({})).not.toContain('shortcuts_run');
    expect(names({ allowedShortcuts: ['Morning'] })).not.toContain('shortcuts_run'); // names alone enable nothing
    expect(names({ allowShortcutRun: true })).toContain('shortcuts_run');
    expect(buildNativeConfig({ allowShortcutRun: true }).apps.shortcuts.allowed).toEqual([]);
    expect(buildNativeConfig({ allowShortcutRun: true, allowedShortcuts: ['A', 'B'] }).apps.shortcuts.allowed).toEqual(['A', 'B']);
    expect(buildNativeConfig({ allowedShortcuts: ['A'] }).apps.shortcuts).toMatchObject({ allowRun: false, allowed: [] });
  });
  it('photos_trash needs allowPhotosDelete', () => {
    expect(names({})).not.toContain('photos_trash');
    expect(names({ allowPhotosDelete: true })).toContain('photos_trash');
  });
  it('the files write tools need allowFilesWrite', () => {
    const w = (n: string[]) => n.filter((x) => x.startsWith('files_write'));
    expect(w(names({}))).toEqual([]);
    expect(w(names({ allowFilesWrite: true })).length).toBeGreaterThan(0);
    expect(names({ allowFilesWrite: true })).toContain('files_write_text');
    expect(names({})).not.toContain('files_write_text');
  });
  it('iwork_export needs allowIworkExport', () => {
    expect(names({})).not.toContain('iwork_export');
    expect(names({ allowIworkExport: true })).toContain('iwork_export');
  });
  it('only exactly true switches things on', () => {
    expect(names({ allowShortcutRun: 1 as unknown as boolean, allowPhotosDelete: 'yes' as unknown as boolean })).not.toContain('shortcuts_run');
  });
  it('read-only hides the opt-in write tools even when switched on', () => {
    const n = names({ readOnly: true, allowPhotosDelete: true, allowFilesWrite: true, allowIworkExport: true, allowShortcutRun: true });
    for (const t of ['photos_trash', 'files_write_text', 'iwork_export', 'shortcuts_run']) expect(n).not.toContain(t);
  });
  it('a switch for a disabled app exposes nothing of that app', () => {
    expect(names({ apps: ['mail'], allowPhotosDelete: true, allowShortcutRun: true })).not.toContain('photos_trash');
  });
});
