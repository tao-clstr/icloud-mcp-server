import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createSealer } from '../src/crypto.js';
import { authContext, ConfigError, DEFAULT_REDIRECTS, normalizePublicUrl } from '../src/config.js';
import { normalizePairingCode } from '../src/oauth.js';

const secret = randomBytes(32);
const payload = { client_id: 'c1', aud: 'https://x.example/mcp', scope: 'mcp', jti: 'abc' };

describe('crypto', () => {
  const s = createSealer(secret);
  it('round-trips', () => {
    const t = s.seal('access', payload, 60);
    expect(t.startsWith('v1.')).toBe(true);
    expect(s.open<typeof payload>('access', t)).toMatchObject(payload);
  });
  it('rejects tampering', () => {
    const t = s.seal('access', payload, 60);
    const i = t.length - 5;
    const bad = t.slice(0, i) + (t[i] === 'A' ? 'B' : 'A') + t.slice(i + 1);
    expect(() => s.open('access', bad)).toThrow('Invalid token.');
    expect(() => s.open('access', 'garbage')).toThrow('Invalid token.');
    expect(() => s.open('access', undefined)).toThrow('Invalid token.');
  });
  it('rejects wrong kind', () => {
    const t = s.seal('refresh', payload, 60);
    for (const k of ['access', 'code', 'client', 'tx'] as const) expect(() => s.open(k, t)).toThrow('Invalid token.');
  });
  it('rejects expired', () => {
    expect(() => s.open('code', s.seal('code', payload, -1))).toThrow('Invalid token.');
    let now = 1_000_000;
    const c = createSealer(secret, () => now);
    const t = c.seal('code', payload, 10);
    expect(c.open('code', t)).toBeTruthy();
    now += 11_000;
    expect(() => c.open('code', t)).toThrow('Invalid token.');
  });
  it('rejects wrong key', () => {
    const t = s.seal('access', payload, 60);
    expect(() => createSealer(randomBytes(32)).open('access', t)).toThrow('Invalid token.');
  });
  it('hides the payload in the token', () => {
    const t = s.seal('access', { ...payload, client_id: 'distinctive-client-value' }, 60);
    expect(t).not.toContain('distinctive-client-value');
    expect(Buffer.from(t.slice(3), 'base64url').toString('latin1')).not.toContain('distinctive-client-value');
  });
  it('differs between two seals of the same content', () => {
    expect(s.seal('access', payload, 60)).not.toBe(s.seal('access', payload, 60));
  });
});

describe('config', () => {
  it('validates the public URL', () => {
    expect(normalizePublicUrl('https://a.example.com/')).toBe('https://a.example.com');
    expect(normalizePublicUrl('http://127.0.0.1:8123')).toBe('http://127.0.0.1:8123');
    expect(() => normalizePublicUrl('http://a.example.com')).toThrow(ConfigError);
    expect(() => normalizePublicUrl('https://a.example.com/path')).toThrow(ConfigError);
    expect(() => normalizePublicUrl('nope')).toThrow(ConfigError);
  });
  it('builds the auth context with default and extra redirects', () => {
    const c = authContext('https://a.example.com', ['https://z.example/cb']);
    expect(c.resource).toBe('https://a.example.com/mcp');
    expect(c.redirectAllowlist).toEqual([...DEFAULT_REDIRECTS, 'https://z.example/cb']);
  });
});

describe('pairing code normalisation', () => {
  it('ignores case, dashes and spaces', () => {
    expect(normalizePairingCode(' ab12-cd 34 ')).toBe('AB12CD34');
  });
});
