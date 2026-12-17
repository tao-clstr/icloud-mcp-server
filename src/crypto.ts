/* Stateless sealed tokens: AES-256-GCM, one HKDF-derived key per token kind.
 * Format: v1.<base64url(iv12 | ciphertext | tag16)>, AAD = "icloud-mcp/v1/<kind>".
 * Every failure is the same generic error: never hint at why a token was refused. */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export type Kind = 'client' | 'code' | 'access' | 'refresh' | 'tx';

export class TokenError extends Error {
  constructor() { super('Invalid token.'); }
}

export interface Sealer {
  seal(kind: Kind, payload: Record<string, unknown>, ttlSeconds: number): string;
  open<T = Record<string, unknown>>(kind: Kind, token: unknown): T;
}

export function createSealer(secret: Buffer, now: () => number = () => Date.now()): Sealer {
  const keys = new Map<Kind, Buffer>();
  const key = (kind: Kind): Buffer => {
    let k = keys.get(kind);
    if (!k) {
      k = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), `icloud-mcp/v1/${kind}`, 32));
      keys.set(kind, k);
    }
    return k;
  };
  const aad = (kind: Kind) => Buffer.from(`icloud-mcp/v1/${kind}`);
  return {
    seal(kind, payload, ttlSeconds) {
      const exp = Math.floor(now() / 1000) + ttlSeconds;
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key(kind), iv);
      c.setAAD(aad(kind));
      const ct = Buffer.concat([c.update(JSON.stringify({ ...payload, exp }), 'utf8'), c.final()]);
      return 'v1.' + Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
    },
    open<T>(kind: Kind, token: unknown): T {
      try {
        if (typeof token !== 'string' || token.length > 16384 || !token.startsWith('v1.')) throw 0;
        const raw = Buffer.from(token.slice(3), 'base64url');
        if (raw.length < 12 + 16 + 2) throw 0;
        const d = createDecipheriv('aes-256-gcm', key(kind), raw.subarray(0, 12));
        d.setAAD(aad(kind));
        d.setAuthTag(raw.subarray(raw.length - 16));
        const pt = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
        const obj = JSON.parse(pt.toString('utf8')) as { exp?: unknown };
        if (typeof obj.exp !== 'number' || obj.exp * 1000 <= now()) throw 0;
        return obj as T;
      } catch {
        throw new TokenError();
      }
    },
  };
}
