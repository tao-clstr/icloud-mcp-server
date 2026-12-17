import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVpsStore } from '../../src/vps/store.js';

const key = Buffer.alloc(32, 1);
let root: string;
let dir: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'vps-store-')); dir = join(root, 'data'); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('createVpsStore', () => {
  it('round-trips every kind of data and reads nothing as empty', async () => {
    const s = createVpsStore(dir, key);
    expect(await s.loadCredentials()).toBeNull();
    expect(await s.loadSession()).toBeNull();
    expect(await s.loadMeta()).toEqual({});
    await s.saveCredentials({ appleId: 'jane@icloud.com', password: 'pw-secret-1', appPassword: 'abcd-efgh-ijkl-mnop' });
    await s.saveSession({ files: { 'a.cookiejar': 'QUJD' } });
    await s.saveMeta({ trustedAt: '2026-01-01T00:00:00.000Z', lastState: 'ok' });
    const again = createVpsStore(dir, key);
    expect(await again.loadCredentials()).toEqual({ appleId: 'jane@icloud.com', password: 'pw-secret-1', appPassword: 'abcd-efgh-ijkl-mnop' });
    expect(await again.loadSession()).toEqual({ files: { 'a.cookiejar': 'QUJD' } });
    expect(await again.loadMeta()).toEqual({ trustedAt: '2026-01-01T00:00:00.000Z', lastState: 'ok' });
  });

  it('encrypts: no plaintext on disk', async () => {
    const s = createVpsStore(dir, key);
    await s.saveCredentials({ appleId: 'jane@icloud.com', password: 'pw-secret-1' });
    const raw = readFileSync(join(dir, 'credentials.enc'));
    expect(raw.includes('jane@icloud.com')).toBe(false);
    expect(raw.includes('pw-secret-1')).toBe(false);
  });

  it('reports a wrong key as an error naming ICLOUD_MCP_DATA_KEY, never as empty data', async () => {
    await createVpsStore(dir, key).saveCredentials({ appleId: 'a@icloud.com', password: 'x' });
    const other = createVpsStore(dir, Buffer.alloc(32, 2));
    await expect(other.loadCredentials()).rejects.toThrow(/ICLOUD_MCP_DATA_KEY/);
    writeFileSync(join(dir, 'meta.enc'), 'garbage');
    await expect(createVpsStore(dir, key).loadMeta()).rejects.toThrow(/ICLOUD_MCP_DATA_KEY/);
  });

  it('derives one key per file: a file swapped for another does not decrypt', async () => {
    const s = createVpsStore(dir, key);
    await s.saveMeta({ lastState: 'ok' });
    await s.saveSession({ files: {} });
    writeFileSync(join(dir, 'session.enc'), readFileSync(join(dir, 'meta.enc')));
    await expect(s.loadSession()).rejects.toThrow(/ICLOUD_MCP_DATA_KEY/);
  });

  it('writes 0600 files in a 0700 folder and leaves no temp file', async () => {
    const s = createVpsStore(dir, key);
    await s.saveCredentials({ appleId: 'a@icloud.com', password: 'x' });
    await s.saveSession({ files: {} });
    if (process.platform !== 'win32') { // POSIX permission bits do not exist on Windows (NTFS reports 0o666 / 0o777)
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'credentials.enc')).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir).sort()).toEqual(['credentials.enc', 'session.enc']);
  });

  it('serialises writes: many concurrent session saves leave a complete last value', async () => {
    const s = createVpsStore(dir, key);
    await Promise.all(Array.from({ length: 30 }, (_, i) => s.saveSession({ files: { f: String(i) } })));
    expect(await s.loadSession()).toEqual({ files: { f: '29' } });
    expect(readdirSync(dir)).toEqual(['session.enc']);
  });

  it('a failed write keeps the previous file intact', async () => {
    const s = createVpsStore(dir, key);
    await s.saveMeta({ lastState: 'ok' });
    const circular: Record<string, unknown> = {}; circular.self = circular;
    await expect(s.saveMeta(circular as never)).rejects.toThrow();
    expect(await s.loadMeta()).toEqual({ lastState: 'ok' });
    expect(readdirSync(dir)).toEqual(['meta.enc']);
    await s.saveMeta({ lastState: 'needs_login' }); // the queue is not stuck
    expect((await s.loadMeta()).lastState).toBe('needs_login');
  });

  it('creates the server secrets once and keeps them', async () => {
    const s = createVpsStore(dir, key);
    const [a, b] = await Promise.all([s.loadServerSecrets(), s.loadServerSecrets()]);
    expect(a.secret).toHaveLength(32);
    expect(a.pairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(b.secret.equals(a.secret)).toBe(true);
    expect(b.pairingCode).toBe(a.pairingCode);
    const c = await createVpsStore(dir, key).loadServerSecrets();
    expect(c.secret.equals(a.secret)).toBe(true);
  });

  it('rotates the pairing code and keeps the secret', async () => {
    const s = createVpsStore(dir, key);
    const a = await s.loadServerSecrets();
    const code = await s.rotatePairingCode();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(code).not.toBe(a.pairingCode);
    const b = await s.loadServerSecrets();
    expect(b.pairingCode).toBe(code);
    expect(b.secret.equals(a.secret)).toBe(true);
  });

  it('wipe deletes every file', async () => {
    const s = createVpsStore(dir, key);
    await s.saveCredentials({ appleId: 'a@icloud.com', password: 'x' });
    await s.saveSession({ files: {} });
    await s.saveMeta({});
    await s.loadServerSecrets();
    await s.wipe();
    expect(readdirSync(dir)).toEqual([]);
    expect(await s.loadCredentials()).toBeNull();
  });

  it('wipeAccount deletes credentials, session and meta but keeps the server secrets', async () => {
    const s = createVpsStore(dir, key);
    await s.saveCredentials({ appleId: 'a@icloud.com', password: 'x' });
    await s.saveSession({ files: {} });
    await s.saveMeta({ trustedAt: '2026-12-01T00:00:00Z' });
    const before = await s.loadServerSecrets();
    await s.wipeAccount();
    expect(readdirSync(dir)).toEqual(['server.enc']);
    expect(await s.loadCredentials()).toBeNull();
    expect(await s.loadSession()).toBeNull();
    expect(await s.loadMeta()).toEqual({});
    const after = await s.loadServerSecrets();
    expect(after.secret.equals(before.secret)).toBe(true);
    expect(after.pairingCode).toBe(before.pairingCode);
  });

  it('refuses a key that is not 32 bytes', () => {
    expect(() => createVpsStore(dir, Buffer.alloc(16))).toThrow(/32 bytes/);
  });
});
