import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { DOWNLOAD_CHUNK, downloadRouter, safeFilename } from '../../src/vps/downloadRoute.js';
import { createLinkSigner } from '../../src/vps/links.js';
import type { VpsAccount } from '../../src/vps/types.js';

const SECRET = Buffer.alloc(32, 9);
let server: Server; let base: string;
afterEach(async () => { await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }); });

interface Call { method: string; params: Record<string, unknown> }
function fakeAccount(file: Buffer, o: { filename?: string; mime?: string; failPrepare?: { kind: string }; readDelayMs?: number; failReadAt?: number } = {}) {
  const calls: Call[] = [];
  let reads = 0;
  const account = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'photos.download' || method === 'drive.download') {
        if (o.failPrepare) throw Object.assign(new Error('nope'), o.failPrepare);
        return { handle: 'h1', filename: o.filename ?? 'IMG_0001.JPG', size: file.length, mime_type: o.mime ?? 'image/jpeg' };
      }
      if (method === 'download.read') {
        if (o.readDelayMs) await new Promise((r) => setTimeout(r, o.readDelayMs));
        if (o.failReadAt === reads) throw Object.assign(new Error('x'), { kind: 'internal' });
        reads++;
        const off = params.offset as number, len = params.length as number;
        const part = file.subarray(off, off + len);
        return { data_base64: part.toString('base64'), eof: off + part.length >= file.length };
      }
      if (method === 'download.close') return { ok: true };
      throw new Error('unexpected ' + method);
    },
  } as unknown as VpsAccount;
  return { account, calls };
}

async function start(account: VpsAccount, now?: () => number) {
  const links = createLinkSigner(SECRET, 'https://x.example', 900, now);
  const app = express();
  app.use('/download', downloadRouter({ account, links }));
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return links;
}

describe('/download/:token', () => {
  it('a forged or malformed token is a generic 404 and asks nothing of Apple', async () => {
    const { account, calls } = fakeAccount(Buffer.from('x'));
    const links = await start(account);
    const good = links.create({ kind: 'photo', id: 'P1' }).token;
    for (const t of ['nope', 'd1.AAAA', good.slice(0, -3) + 'AAA', encodeURIComponent('../../etc/passwd')]) {
      const r = await fetch(`${base}/download/${t}`);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('Not found\n');
    }
    expect(calls).toEqual([]);
  });

  it('an expired token is the same 404', async () => {
    let t = Date.now();
    const { account, calls } = fakeAccount(Buffer.from('x'));
    const links = await start(account, () => t);
    const tok = links.create({ kind: 'photo', id: 'P1' }).token;
    t += 16 * 60_000;
    const r = await fetch(`${base}/download/${tok}`);
    expect(r.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('streams a 2.5 MiB photo in 1 MiB reads, then closes the handle', async () => {
    const file = randomBytes(Math.floor(2.5 * 1024 * 1024));
    const { account, calls } = fakeAccount(file, { filename: 'IMG_0001.JPG' });
    const links = await start(account);
    const r = await fetch(`${base}/download/${links.create({ kind: 'photo', id: 'P1', version: 'medium' }).token}`);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(file)).toBe(true);
    expect(r.headers.get('content-type')).toBe('image/jpeg');
    expect(r.headers.get('content-disposition')).toBe(`attachment; filename="IMG_0001.JPG"; filename*=UTF-8''IMG_0001.JPG`);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(calls.map((c) => c.method)).toEqual(['photos.download', 'download.read', 'download.read', 'download.read', 'download.close']);
    expect(calls[0]!.params).toEqual({ id: 'P1', version: 'medium' });
    expect(calls.filter((c) => c.method === 'download.read').map((c) => [c.params.offset, c.params.length])).toEqual([[0, DOWNLOAD_CHUNK], [DOWNLOAD_CHUNK, DOWNLOAD_CHUNK], [2 * DOWNLOAD_CHUNK, DOWNLOAD_CHUNK]]);
    expect(calls.at(-1)!.params).toEqual({ handle: 'h1' });
  });

  it('a Drive file uses drive.download with its id; an empty file is a 200 with no body', async () => {
    const { account, calls } = fakeAccount(Buffer.alloc(0), { filename: 'empty.txt', mime: 'text/plain' });
    const links = await start(account);
    const r = await fetch(`${base}/download/${links.create({ kind: 'drive', id: 'D9' }).token}`);
    expect(r.status).toBe(200);
    expect((await r.arrayBuffer()).byteLength).toBe(0);
    expect(calls[0]).toEqual({ method: 'drive.download', params: { id: 'D9' } });
    expect(calls.at(-1)!.method).toBe('download.close');
  });

  it('cleans the file name and the content type', async () => {
    const { account } = fakeAccount(Buffer.from('abc'), { filename: '../../ré"sumé\r\nX: y.pdf', mime: 'text/html; charset=evil' });
    const links = await start(account);
    const r = await fetch(`${base}/download/${links.create({ kind: 'drive', id: 'D1' }).token}`);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    const cd = r.headers.get('content-disposition')!;
    expect(cd).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
    expect(cd).not.toMatch(/[\r\n]|\.\.|\/|\\/);
    expect(cd.match(/filename="([^"]*)"/)![1]).not.toContain('"');
    expect(safeFilename('')).toBe('download');
    expect(safeFilename('a'.repeat(300) + '.jpeg').length).toBeLessThanOrEqual(150);
    expect(safeFilename('a'.repeat(300) + '.jpeg').endsWith('.jpeg')).toBe(true);
  });

  it('closes the handle when the client leaves in the middle', async () => {
    const file = randomBytes(5 * DOWNLOAD_CHUNK);
    const { account, calls } = fakeAccount(file, { readDelayMs: 30 });
    const links = await start(account);
    const tok = links.create({ kind: 'photo', id: 'P1' }).token;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(`${base}/download/${tok}`, (res) => { res.once('data', () => { req.destroy(); resolve(); }); });
      req.on('error', () => undefined);
      req.on('close', () => undefined);
      setTimeout(() => reject(new Error('no data')), 3000);
      req.end();
    });
    const t0 = Date.now();
    while (!calls.some((c) => c.method === 'download.close') && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === 'download.close')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'download.read').length).toBeLessThan(5);
  });

  it('maps Apple-side failures to generic statuses', async () => {
    for (const [kind, status] of [['not_found', 404], ['too_large', 413], ['needs_login', 503], ['internal', 502]] as const) {
      const { account } = fakeAccount(Buffer.from('x'), { failPrepare: { kind } });
      const links = await start(account);
      const r = await fetch(`${base}/download/${links.create({ kind: 'photo', id: 'P1' }).token}`);
      expect(r.status).toBe(status);
      expect(await r.text()).not.toContain('nope');
      await new Promise<void>((res) => { server.close(() => res()); server.closeAllConnections(); });
    }
    await start(fakeAccount(Buffer.from('x')).account);
  });

  it('a read that fails before any byte is a 502; one that fails later cuts the connection; both close', async () => {
    const big = randomBytes(3 * DOWNLOAD_CHUNK);
    let f = fakeAccount(big, { failReadAt: 0 });
    let links = await start(f.account);
    expect((await fetch(`${base}/download/${links.create({ kind: 'photo', id: 'P1' }).token}`)).status).toBe(502);
    expect(f.calls.at(-1)!.method).toBe('download.close');
    await new Promise<void>((res) => { server.close(() => res()); server.closeAllConnections(); });

    f = fakeAccount(big, { failReadAt: 1 });
    links = await start(f.account);
    await expect((async () => { const r = await fetch(`${base}/download/${links.create({ kind: 'photo', id: 'P1' }).token}`); await r.arrayBuffer(); })()).rejects.toThrow();
    expect(f.calls.at(-1)!.method).toBe('download.close');
  });

  it('HEAD is refused so that it does not prepare a download', async () => {
    const { account, calls } = fakeAccount(Buffer.from('x'));
    const links = await start(account);
    const r = await fetch(`${base}/download/${links.create({ kind: 'photo', id: 'P1' }).token}`, { method: 'HEAD' });
    expect(r.status).toBe(405);
    expect(calls).toEqual([]);
  });
});
