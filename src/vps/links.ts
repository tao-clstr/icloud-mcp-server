/* Signed download links (photos_download, files_download). A link is a sealed token (AES-256-GCM, key = HKDF of the server
 * secret with its own info string) that names ONE thing to download and carries its expiry. Nothing is stored: the download
 * route opens the token and asks the sidecar for the file. Every failure is the same generic error. */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { UserError } from '../types.js';

export interface DownloadTarget { kind: 'photo' | 'drive'; id: string; version?: 'original' | 'medium' | 'thumb' }
export interface LinkSigner {
  create(t: DownloadTarget): { url?: string; token: string; expiresAt: string };
  /** Throws a UserError when the token is invalid, forged or expired. */
  open(token: string): DownloadTarget;
}

const INFO = 'icloud-mcp/vps/v1/download-link';
const VERSIONS = ['original', 'medium', 'thumb'];

export function createLinkSigner(secret: Buffer, publicUrl?: string, ttlSeconds = 900, now: () => number = () => Date.now()): LinkSigner {
  const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), INFO, 32));
  const aad = Buffer.from(INFO);
  const invalid = () => new UserError('This download link is invalid or has expired.');
  return {
    create(t) {
      const exp = Math.floor(now() / 1000) + ttlSeconds;
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(aad);
      const body = JSON.stringify({ k: t.kind, i: t.id, ...(t.version ? { v: t.version } : {}), exp });
      const ct = Buffer.concat([c.update(body, 'utf8'), c.final()]);
      const token = 'd1.' + Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64url');
      return { ...(publicUrl ? { url: `${publicUrl.replace(/\/+$/, '')}/download/${token}` } : {}), token, expiresAt: new Date(exp * 1000).toISOString() };
    },
    open(token) {
      try {
        if (typeof token !== 'string' || token.length > 4096 || !token.startsWith('d1.')) throw 0;
        const raw = Buffer.from(token.slice(3), 'base64url');
        if (raw.length < 12 + 16 + 2) throw 0;
        const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
        d.setAAD(aad);
        d.setAuthTag(raw.subarray(raw.length - 16));
        const obj = JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8')) as { k?: unknown; i?: unknown; v?: unknown; exp?: unknown };
        if (typeof obj.exp !== 'number' || obj.exp * 1000 <= now()) throw 0;
        if ((obj.k !== 'photo' && obj.k !== 'drive') || typeof obj.i !== 'string' || !obj.i) throw 0;
        if (obj.v !== undefined && !(typeof obj.v === 'string' && VERSIONS.includes(obj.v))) throw 0;
        return { kind: obj.k, id: obj.i, ...(obj.v ? { version: obj.v as DownloadTarget['version'] } : {}) };
      } catch {
        throw invalid();
      }
    },
  };
}
