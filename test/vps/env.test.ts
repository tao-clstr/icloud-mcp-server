import { describe, expect, it } from 'vitest';
import { readVpsEnv } from '../../src/vps/env.js';
import { UserError } from '../../src/types.js';

const HEX = 'ab'.repeat(32);

describe('readVpsEnv', () => {
  it('reads the defaults', () => {
    const e = readVpsEnv({ ICLOUD_MCP_DATA_KEY: HEX });
    expect(e.dataDir).toBe('/data');
    expect(e.dataKey).toHaveLength(32);
    expect(e).toMatchObject({ host: '0.0.0.0', port: 3000, readOnly: false, toolsets: [], allowSend: true, allowFilesWrite: false, python: 'python3', keepaliveHours: 6 });
    expect(e.publicUrl).toBeUndefined();
  });

  it('accepts the key as hex or base64', () => {
    const raw = Buffer.alloc(32, 7);
    expect(readVpsEnv({ ICLOUD_MCP_DATA_KEY: raw.toString('hex') }).dataKey.equals(raw)).toBe(true);
    expect(readVpsEnv({ ICLOUD_MCP_DATA_KEY: raw.toString('base64') }).dataKey.equals(raw)).toBe(true);
    expect(readVpsEnv({ ICLOUD_MCP_DATA_KEY: raw.toString('base64url') }).dataKey.equals(raw)).toBe(true);
  });

  it('rejects a missing or malformed key without echoing it', () => {
    expect(() => readVpsEnv({})).toThrow(UserError);
    expect(() => readVpsEnv({})).toThrow(/ICLOUD_MCP_DATA_KEY/);
    const bad = 'not-a-valid-key-' + 'z'.repeat(10);
    try { readVpsEnv({ ICLOUD_MCP_DATA_KEY: bad }); expect.unreachable(); } catch (e) {
      expect(e).toBeInstanceOf(UserError);
      expect((e as Error).message).toMatch(/32 random bytes/);
      expect((e as Error).message).not.toContain(bad);
    }
    expect(() => readVpsEnv({ ICLOUD_MCP_DATA_KEY: 'ab'.repeat(16) })).toThrow(/ICLOUD_MCP_DATA_KEY/);
    expect(() => readVpsEnv({ ICLOUD_MCP_DATA_KEY: Buffer.alloc(31).toString('base64') })).toThrow(/ICLOUD_MCP_DATA_KEY/);
  });

  it('reads the options', () => {
    const e = readVpsEnv({
      ICLOUD_MCP_DATA_KEY: HEX, ICLOUD_MCP_DATA_DIR: '/tmp/x', ICLOUD_MCP_PUBLIC_URL: 'https://icloud.example.com/', ICLOUD_MCP_HOST: '127.0.0.1', ICLOUD_MCP_PORT: '8080',
      ICLOUD_MCP_READ_ONLY: '1', ICLOUD_MCP_TOOLSETS: 'Files, notes-extras,files', ICLOUD_MCP_ALLOW_SEND: '0', ICLOUD_MCP_ALLOW_FILES_WRITE: 'true',
      ICLOUD_MCP_SIDECAR_PYTHON: '/opt/sidecar/bin/python', ICLOUD_MCP_KEEPALIVE_HOURS: '0',
    });
    expect(e).toMatchObject({ dataDir: '/tmp/x', publicUrl: 'https://icloud.example.com', host: '127.0.0.1', port: 8080, readOnly: true, toolsets: ['files', 'notes-extras'], allowSend: false, allowFilesWrite: true, python: '/opt/sidecar/bin/python', keepaliveHours: 0 });
  });

  it('rejects bad values', () => {
    const base = { ICLOUD_MCP_DATA_KEY: HEX };
    expect(() => readVpsEnv({ ...base, ICLOUD_MCP_PORT: 'abc' })).toThrow(/PORT/);
    expect(() => readVpsEnv({ ...base, ICLOUD_MCP_PUBLIC_URL: 'nope' })).toThrow(/PUBLIC_URL/);
    expect(() => readVpsEnv({ ...base, ICLOUD_MCP_PUBLIC_URL: 'ftp://x.example' })).toThrow(/PUBLIC_URL/);
    expect(() => readVpsEnv({ ...base, ICLOUD_MCP_TOOLSETS: 'files,bogus' })).toThrow(/bogus/);
    expect(() => readVpsEnv({ ...base, ICLOUD_MCP_READ_ONLY: 'maybe' })).toThrow(/READ_ONLY/);
    expect(() => readVpsEnv({ ...base, ICLOUD_MCP_KEEPALIVE_HOURS: '-1' })).toThrow(/KEEPALIVE/);
  });

  it('accepts all', () => {
    expect(readVpsEnv({ ICLOUD_MCP_DATA_KEY: HEX, ICLOUD_MCP_TOOLSETS: 'all' }).toolsets).toEqual(['all']);
  });
});
