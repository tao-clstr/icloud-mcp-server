import { describe, expect, it } from 'vitest';
import { APP_CATALOG, NATIVE_APP_IDS, OPTIONAL_SWITCHES, formatAppTable, parseAppList, cloudflareDefault, describeModes, detectPlatform, formatNativeStatus, listModes } from '../src/modes.js';

describe('modes', () => {
  it('detects the platform', () => {
    expect(detectPlatform('darwin')).toBe('macos');
    expect(detectPlatform('win32')).toBe('windows');
    expect(detectPlatform('linux')).toBe('linux');
    expect(detectPlatform('freebsd')).toBe('linux');
  });
  it('macOS lists the three modes, the Mac one is the default, and asks about Cloudflare', () => {
    const t = describeModes('macos');
    expect(t).toContain("On your Mac (default): direct access to every account in Apple's apps (Mail, Calendar, Contacts, Reminders, Notes, Messages, Photos, Music, Files and iCloud Drive, Safari, Voice Memos, Shortcuts, Books, Podcasts, Pages/Numbers/Keynote, Maps), no app password. Runs while your Mac is on.");
    expect(t).toContain('Everywhere, no computer left on: deploy to your own free Cloudflare account (iCloud only: Mail, Calendar, Contacts, Reminders). Do it now? (y/n)');
    expect(t).toContain('Local, any OS');
    expect(t).not.toContain('Recommended');
    expect(describeModes('macos', { ask: false })).not.toContain('Do it now?');
    expect(listModes('macos').map((m) => m.id)).toEqual(['mac', 'cloudflare', 'local']);
  });
  it.each(['windows', 'linux'] as const)('%s recommends the Worker and keeps local stdio, without the Mac mode', (p) => {
    const t = describeModes(p);
    expect(t).toMatch(/Everywhere, no computer left on \(Recommended\)/);
    expect(t).toContain('Local, any OS');
    expect(t).not.toContain('On your Mac');
    expect(t).not.toMatch(/Keychain/i);
    expect(listModes(p).filter((m) => m.recommended).map((m) => m.id)).toEqual(['cloudflare']);
  });
  it('defaults to yes on Windows and Linux, no on a Mac', () => {
    expect(cloudflareDefault('macos')).toBe(false);
    expect(cloudflareDefault('windows')).toBe(true);
    expect(cloudflareDefault('linux')).toBe(true);
  });
  it('formats a passive status with what is missing', () => {
    const lines = formatNativeStatus([
      { app: 'calendar', available: true, permission: 'granted', detail: 'ok' },
      { app: 'mail', available: false, permission: 'denied', detail: 'no access', fix: 'Full Disk Access' },
    ]);
    expect(lines[0]).toContain('calendar: ready');
    expect(lines.join('\n')).toContain('mail: needs attention');
    expect(lines.join('\n')).toContain('fix: Full Disk Access');
    expect(lines[lines.length - 1]).toBe('Missing or unverified: mail');
  });
});

describe('native app catalogue', () => {
  it('has one entry per valid app name', () => {
    expect(APP_CATALOG.map((a) => a.id).sort()).toEqual([...NATIVE_APP_IDS].sort());
    expect(NATIVE_APP_IDS).toHaveLength(16);
  });
  it('parseAppList trims, lowercases, de-duplicates and refuses unknown names with the valid list', () => {
    expect(parseAppList(' Photos, safari ,photos')).toEqual(['photos', 'safari']);
    expect(parseAppList(['mail,notes', 'maps'])).toEqual(['mail', 'notes', 'maps']);
    expect(() => parseAppList('photos,fax')).toThrow(/unknown app "fax"\. Valid apps: messages, notes, reminders, calendar, contacts, photos, music, mail, files, safari, voicememos, shortcuts, books, podcasts, iwork, maps/);
    expect(() => parseAppList(' , ')).toThrow(/at least one app/);
  });
  it('the table shows real status per app, and "unknown" when none is given', () => {
    const t = formatAppTable([{ app: 'mail', available: false, permission: 'denied' }, { app: 'maps', available: true, permission: 'granted' }]).join('\n');
    expect(t).toMatch(/Mail\s+read \+ write\s+needs attention/);
    expect(t).toMatch(/Maps\s+read\s+ready/);
    expect(t).toMatch(/Safari\s+read\s+unknown/);
    expect(t).toContain('needs: macOS prompt (Calendars)');
    expect(t).toContain('needs: Full Disk Access');
  });
  it('lists the five optional switches with their config keys', () => {
    expect(OPTIONAL_SWITCHES.map((s) => s.key.split(' ')[0])).toEqual(['allowSend', 'allowShortcutRun', 'allowPhotosDelete', 'allowFilesWrite', 'allowIworkExport']);
  });
});
