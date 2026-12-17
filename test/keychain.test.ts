import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as kc from '../src/keychain.js';

const mac = process.platform === 'darwin';

describe.skipIf(!mac)('keychain (real, dedicated test keychain)', () => {
  let dir = '';
  let path = '';
  /** Guard: every call must target the test keychain, never the user's default one. */
  const o = () => {
    if (!path) throw new Error('refusing to run without a test keychain');
    return { keychain: path };
  };

  beforeAll(() => {
    delete process.env.ICLOUD_APPLE_ID;
    delete process.env.ICLOUD_APP_PASSWORD;
    dir = mkdtempSync(join(tmpdir(), 'icloud-mcp-kc-'));
    path = join(dir, 'test.keychain-db');
    execFileSync('/usr/bin/security', ['create-keychain', '-p', 'testpw', path]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'testpw', path]);
  });
  afterAll(() => {
    if (path) {
      try { execFileSync('/usr/bin/security', ['delete-keychain', path]); } catch { /* already gone */ }
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('guard refuses to run without a keychain path', () => {
    const saved = path;
    path = '';
    expect(() => o()).toThrow();
    path = saved;
  });

  it('saves, reads and deletes credentials', async () => {
    expect(await kc.getCredentials(o())).toBeNull();
    await kc.saveCredentials({ appleId: 'user@example.com', appPassword: 'abcd-efgh-ijkl-mnop' }, o());
    expect(await kc.getCredentials(o())).toEqual({ appleId: 'user@example.com', appPassword: 'abcd-efgh-ijkl-mnop' });
    await kc.saveCredentials({ appleId: 'other@example.com', appPassword: 'wxyz-wxyz-wxyz-wxyz' }, o());
    expect(await kc.getCredentials(o())).toEqual({ appleId: 'other@example.com', appPassword: 'wxyz-wxyz-wxyz-wxyz' });
    await kc.deleteCredentials(o());
    expect(await kc.getCredentials(o())).toBeNull();
  });

  it('round-trips quotes, backslashes and special characters', async () => {
    const pw = 'a"b\\c\\"d \'e\' $HOME `x` ;&|<>*é#';
    await kc.saveCredentials({ appleId: 'quo"te@example.com', appPassword: pw }, o());
    expect(await kc.getCredentials(o())).toEqual({ appleId: 'quo"te@example.com', appPassword: pw });
    await kc.deleteCredentials(o());
  });

  it('rejects line breaks', async () => {
    await expect(kc.saveCredentials({ appleId: 'a@example.com', appPassword: 'x\ny' }, o())).rejects.toThrow(/line breaks/);
    expect(await kc.getCredentials(o())).toBeNull();
  });

  it('keeps the server secret stable (32 bytes)', async () => {
    const a = await kc.getServerSecret(o());
    const b = await kc.getServerSecret(o());
    expect(a.length).toBe(32);
    expect(a.equals(b)).toBe(true);
  });

  it('keeps the pairing code stable until rotated', async () => {
    const a = await kc.getPairingCode(o());
    expect(a).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}$/);
    expect(await kc.getPairingCode(o())).toBe(a);
    const b = await kc.rotatePairingCode(o());
    expect(b).not.toBe(a);
    expect(b).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(await kc.getPairingCode(o())).toBe(b);
  });

  it('deleteAll removes credentials, secret and code', async () => {
    await kc.saveCredentials({ appleId: 'a@example.com', appPassword: 'abcd-efgh-ijkl-mnop' }, o());
    const s1 = await kc.getServerSecret(o());
    const c1 = await kc.getPairingCode(o());
    await kc.deleteAll(o());
    expect(await kc.getCredentials(o())).toBeNull();
    expect((await kc.getServerSecret(o())).equals(s1)).toBe(false);
    expect(await kc.getPairingCode(o())).not.toBe(c1);
  });
});

describe.skipIf(!mac)('keychain argv hygiene', () => {
  it('never passes the password in argv', async () => {
    vi.resetModules();
    const calls: string[][] = [];
    vi.doMock('node:child_process', async (orig) => {
      const real = await orig<typeof import('node:child_process')>();
      return {
        ...real,
        execFile: ((file: string, args: string[], ...rest: unknown[]) => {
          calls.push([file, ...args]);
          return (real.execFile as (...a: unknown[]) => unknown)(file, args, ...rest);
        }) as typeof real.execFile,
        spawn: ((file: string, args: string[], ...rest: unknown[]) => {
          calls.push([file, ...args]);
          return (real.spawn as (...a: unknown[]) => unknown)(file, args, ...rest);
        }) as typeof real.spawn,
      };
    });
    const dir = mkdtempSync(join(tmpdir(), 'icloud-mcp-kc-argv-'));
    const path = join(dir, 'argv.keychain-db');
    execFileSync('/usr/bin/security', ['create-keychain', '-p', 'testpw', path]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'testpw', path]);
    try {
      const m = await import('../src/keychain.js');
      const pw = 'zzzz-yyyy-xxxx-wwww';
      await m.saveCredentials({ appleId: 'argv@example.com', appPassword: pw }, { keychain: path });
      expect((await m.getCredentials({ keychain: path }))?.appPassword).toBe(pw);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect(c.join(' ')).not.toContain(pw);
    } finally {
      try { execFileSync('/usr/bin/security', ['delete-keychain', path]); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
  });
});

describe.skipIf(mac)('keychain off macOS', () => {
  it('reads the environment and refuses to save', async () => {
    process.env.ICLOUD_APPLE_ID = 'env@example.com';
    process.env.ICLOUD_APP_PASSWORD = 'abcd-efgh-ijkl-mnop';
    expect(await kc.getCredentials()).toEqual({ appleId: 'env@example.com', appPassword: 'abcd-efgh-ijkl-mnop' });
    await expect(kc.saveCredentials({ appleId: 'a', appPassword: 'b' })).rejects.toThrow(/macOS only/);
    delete process.env.ICLOUD_APPLE_ID;
    delete process.env.ICLOUD_APP_PASSWORD;
  });
});
