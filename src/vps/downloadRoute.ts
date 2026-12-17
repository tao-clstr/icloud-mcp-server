/* GET /download/:token: streams a Photos or iCloud Drive file prepared by the sidecar. The token is a signed, short-lived
 * link (src/vps/links.ts) that names one item; nothing else authenticates the request, so every failure of the token is the
 * same generic 404. The file is read from the sidecar in 1 MiB pieces and closed when done, also if the client leaves. */
import { Router, type Response } from 'express';
import type { LinkSigner } from './links.js';
import type { DownloadHandle } from './protocol.js';
import type { VpsAccount } from './types.js';

export const DOWNLOAD_CHUNK = 1024 * 1024;

export interface DownloadRouterOptions {
  account: VpsAccount;
  links: LinkSigner;
  log?: (line: string) => void;
}

/** A safe file name for Content-Disposition: no path, no control characters, no quotes, at most 150 characters. */
export function safeFilename(name: unknown): string {
  let s = typeof name === 'string' ? name : '';
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/]+/g, '_').replace(/["';<>|:*?%]/g, '_').replace(/\s+/g, ' ').trim();
  s = s.replace(/\.{2,}/g, '.').replace(/^\.+/, '');
  if (s.length > 150) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, 150 - ext.length) + ext;
  }
  return s || 'download';
}

function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
}

function safeMime(v: unknown): string {
  return typeof v === 'string' && /^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*$/.test(v) ? v : 'application/octet-stream';
}

const notFound = (res: Response) => { res.status(404).set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).type('text/plain').send('Not found\n'); };

export function downloadRouter(o: DownloadRouterOptions): Router {
  const log = o.log ?? (() => {});
  const router = Router();

  router.head('/:token', (_req, res) => { res.status(405).set('Allow', 'GET').end(); });

  router.get('/:token', async (req, res) => {
    let target: ReturnType<LinkSigner['open']>;
    try { target = o.links.open(String(req.params.token)); } catch { return notFound(res); }

    let handle: DownloadHandle;
    try {
      handle = target.kind === 'photo'
        ? await o.account.call('photos.download', { id: target.id, ...(target.version ? { version: target.version } : {}) })
        : await o.account.call('drive.download', { id: target.id });
    } catch (e) {
      const kind = (e as { kind?: unknown } | null)?.kind;
      log(`download: could not prepare (${typeof kind === 'string' ? kind : 'error'})`);
      if (kind === 'not_found') return notFound(res);
      const status = kind === 'too_large' ? 413 : (kind === 'needs_login' || kind === 'needs_2fa' || kind === 'not_set_up' || kind === 'apple_unavailable' || kind === 'bad_password' || kind === 'locked' || kind === 'adp_approval_required') ? 503 : 502;
      res.status(status).set({ 'Cache-Control': 'no-store' }).type('text/plain').send(status === 413 ? 'This file is too large to download.\n' : 'The file is not available right now.\n');
      return;
    }

    let gone = false;
    res.once('close', () => { gone = true; });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try { await o.account.call('download.close', { handle: handle.handle }); } catch { /* the sidecar also deletes it after 15 minutes */ }
    };

    try {
      let offset = 0;
      let eof = false;
      let first = true;
      while (!eof && !gone) {
        const r = await o.account.call('download.read', { handle: handle.handle, offset, length: DOWNLOAD_CHUNK });
        const buf = Buffer.from(r.data_base64, 'base64');
        eof = r.eof;
        if (first) {
          first = false;
          res.status(200).set({
            'Content-Type': safeMime(handle.mime_type),
            'Content-Disposition': disposition(safeFilename(handle.filename)),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
        }
        if (!buf.length && !eof) throw new Error('empty read');
        offset += buf.length;
        // `close` may already have fired while the read was in flight: waiting for it now would wait for ever and leave the handle open.
        if (buf.length && !res.write(buf) && !gone && !res.destroyed) {
          await new Promise<void>((resolve) => { const done = () => { res.off('drain', done); res.off('close', done); resolve(); }; res.once('drain', done); res.once('close', done); });
        }
      }
      if (!gone) res.end();
      log(gone ? 'download: client left' : 'download: sent');
    } catch (e) {
      const kind = (e as { kind?: unknown } | null)?.kind;
      log(`download: failed (${typeof kind === 'string' ? kind : 'error'})`);
      if (!res.headersSent) res.status(502).set({ 'Cache-Control': 'no-store' }).type('text/plain').send('The file is not available right now.\n');
      else res.destroy();
    } finally {
      await close();
    }
  });

  return router;
}
