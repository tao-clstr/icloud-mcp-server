/* Small WebDAV transport on top of `fetch`: Basic authentication, manual redirects, and errors that carry the HTTP
 * status. The credentials are only ever sent over https to icloud.com hosts, or to the exact server the caller
 * configured (tests, self-hosted DAV); a redirect to anywhere else is followed without them. */
import { UserError } from '../types.js';
import type { Creds } from '../types.js';

/** Workers free plan: 50 sub-requests and 6 simultaneous outgoing connections per invocation. */
export const WORKER_MAX_SUBREQUESTS = 45; // headroom below the platform limit of 50
export const WORKER_MAX_CONCURRENT = 6;

export const isWorkersRuntime = (): boolean =>
  typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';

/** Wraps fetch with a concurrency cap and a per-call request budget. One instance per service call, never global. */
export function createLimitedFetch(maxRequests = WORKER_MAX_SUBREQUESTS, maxConcurrent = WORKER_MAX_CONCURRENT): typeof fetch {
  let used = 0, active = 0;
  const waiting: Array<() => void> = [];
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (++used > maxRequests) throw new UserError('This request needs too many iCloud round-trips for one call; try a narrower request.');
    if (active >= maxConcurrent) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try { return await globalThis.fetch(input, init); }
    finally { active--; waiting.shift()?.(); }
  }) as typeof fetch;
}

/** A failed DAV request. `message` contains the HTTP status so that error mapping by text keeps working. */
export class DavError extends Error {
  constructor(readonly status: number, readonly what: string) {
    super(`${what} (HTTP ${status})`);
    this.name = 'DavError';
  }
}

export interface DavResult { status: number; text: string; headers: Headers; url: string }
export interface DavRequestInit { depth?: '0' | '1'; body?: string; headers?: Record<string, string>; contentType?: string }

const MAX_REDIRECTS = 5;

export const isIcloudHost = (h: string): boolean => h === 'icloud.com' || h.endsWith('.icloud.com');

/** UTF-8 safe Base64 (btoa alone rejects non-Latin-1 characters). */
function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export interface DavHttp {
  request(method: string, url: string, init?: DavRequestInit): Promise<DavResult>;
  /** Same, but throws a DavError for any status that is not 2xx. */
  ok(method: string, url: string, init?: DavRequestInit, what?: string): Promise<DavResult>;
  /** True when the credentials may be sent to this URL. */
  mayAuthenticate(url: string): boolean;
}

export function createDavHttp(creds: Creds, baseUrl: string, fetchImpl?: typeof fetch): DavHttp {
  const f: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const authorization = `Basic ${base64(`${creds.appleId}:${creds.appPassword}`)}`;
  const baseOrigin = new URL(baseUrl).origin;

  const mayAuthenticate = (url: string): boolean => {
    const u = new URL(url);
    return u.origin === baseOrigin || (u.protocol === 'https:' && isIcloudHost(u.hostname));
  };

  async function request(method: string, url: string, init: DavRequestInit = {}): Promise<DavResult> {
    let target = url;
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = { ...init.headers };
      if (mayAuthenticate(target)) headers['Authorization'] = authorization;
      if (init.depth !== undefined) headers['Depth'] = init.depth;
      if (init.body !== undefined) headers['Content-Type'] = init.contentType ?? 'application/xml; charset=utf-8';
      const res = await f(target, { method, headers, body: init.body, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!loc || hop >= MAX_REDIRECTS) throw new DavError(res.status, 'iCloud redirected the request too many times');
        // Same method and body on the next hop (PROPFIND / REPORT / PUT must not turn into GET).
        const next = new URL(loc, target);
        if (next.protocol !== 'https:' && next.origin !== baseOrigin) throw new UserError('iCloud redirected to an insecure address; refusing to follow it.');
        target = next.href;
        continue;
      }
      return { status: res.status, text: await res.text(), headers: res.headers, url: target };
    }
  }

  return {
    request,
    mayAuthenticate,
    async ok(method, url, init, what = `${method} request`) {
      const r = await request(method, url, init);
      if (r.status < 200 || r.status >= 300) {
        if (r.status === 401) throw new UserError('Apple rejected these credentials.');
        throw new DavError(r.status, `iCloud refused to ${what}`);
      }
      return r;
    },
  };
}

/** Resolves an href from a multistatus against the URL it answered; the result is normalised (no default port, escaped). */
export const resolveHref = (href: string, base: string): string => new URL(href, base).href;

export const ensureSlash = (u: string): string => (u.endsWith('/') ? u : u + '/');
