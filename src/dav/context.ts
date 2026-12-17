/* Wiring shared by the calendar, reminders and contacts services. */
import type { Creds } from '../types.js';
import type { DavKind, DavMetaCache } from './cache.js';
import type { DavContext } from './discovery.js';
import type { PhoneIndexer } from '../phoneIndex.js';
import { createDavHttp, createLimitedFetch, isWorkersRuntime } from './http.js';

/** Overrides the server endpoints (tests, self-hosted DAV). Defaults to the iCloud hosts. */
export interface DavEndpoints {
  caldavUrl?: string;
  carddavUrl?: string;
  /** Custom fetch for every DAV request. Default: plain fetch on Node, a throttled/counted fetch inside Cloudflare Workers. */
  fetch?: typeof fetch;
  /** Cache for the discovery metadata (home URLs and collection lists). Default: none, every call discovers again. */
  cache?: DavMetaCache;
  /** Index of the phone numbers of an address book (Durable Object in the Worker, memory on Node). Without one a number search reads the whole book. */
  phoneIndex?: PhoneIndexer;
  /** Clock in milliseconds; tests only. */
  now?: () => number;
}

/** One context per service call: the request budget of the Workers fetch wrapper is per call. */
export function davContext(creds: Creds, kind: DavKind, baseUrl: string, opts?: DavEndpoints): DavContext {
  const f = opts?.fetch ?? (isWorkersRuntime() ? createLimitedFetch() : undefined);
  return {
    http: createDavHttp(creds, baseUrl, f),
    baseUrl,
    creds,
    kind,
    ...(opts?.cache ? { cache: opts.cache } : {}),
    now: opts?.now ?? Date.now,
  };
}
