import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLinkSigner } from '../../src/vps/links.js';
import { UserError } from '../../src/types.js';

const secret = Buffer.alloc(32, 9);
afterEach(() => { vi.useRealTimers(); });

describe('createLinkSigner', () => {
  it('creates a link that opens to the same target', () => {
    const s = createLinkSigner(secret, 'https://icloud.example.com');
    const l = s.create({ kind: 'photo', id: 'p/1+x', version: 'medium' });
    expect(l.url).toBe(`https://icloud.example.com/download/${l.token}`);
    expect(s.open(l.token)).toEqual({ kind: 'photo', id: 'p/1+x', version: 'medium' });
    expect(s.open(createLinkSigner(secret).create({ kind: 'drive', id: 'D1' }).token)).toEqual({ kind: 'drive', id: 'D1' });
  });

  it('has no url without a public url, and tolerates a trailing slash', () => {
    expect(createLinkSigner(secret).create({ kind: 'drive', id: 'x' }).url).toBeUndefined();
    expect(createLinkSigner(secret, 'https://a.example/').create({ kind: 'drive', id: 'x' }).url).toMatch(/^https:\/\/a\.example\/download\/d1\./);
  });

  it('expires after the ttl (15 minutes by default)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
    const s = createLinkSigner(secret, 'https://x.example');
    const l = s.create({ kind: 'photo', id: 'p' });
    expect(l.expiresAt).toBe('2026-06-01T12:15:00.000Z');
    vi.setSystemTime(new Date('2026-06-01T12:14:59Z'));
    expect(s.open(l.token).id).toBe('p');
    vi.setSystemTime(new Date('2026-06-01T12:15:01Z'));
    expect(() => s.open(l.token)).toThrow(UserError);
  });

  it('rejects forged, truncated, foreign and malformed tokens with one generic message', () => {
    const s = createLinkSigner(secret);
    const t = s.create({ kind: 'photo', id: 'p' }).token;
    const flip = t.slice(0, -2) + (t.endsWith('AA') ? 'BB' : 'AA');
    const other = createLinkSigner(Buffer.alloc(32, 8)).create({ kind: 'photo', id: 'p' }).token;
    for (const bad of [flip, t.slice(0, 20), other, '', 'd1.', 'v1.' + t.slice(3), 'garbage', 'd1.' + 'A'.repeat(5000)]) {
      expect(() => s.open(bad)).toThrow(/invalid or has expired/);
    }
    expect(() => s.open(undefined as never)).toThrow(UserError);
  });

  it('a token of the other kind of sealed token (same secret) is not accepted', async () => {
    const { createSealer } = await import('../../src/crypto.js');
    const sealed = createSealer(secret).seal('access', { k: 'photo', i: 'p' }, 60);
    expect(() => createLinkSigner(secret).open(sealed)).toThrow(UserError);
  });
});
