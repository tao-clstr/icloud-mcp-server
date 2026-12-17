import type { Backend, Creds, MailService } from '../types.js';
import { createCalendarService } from '../calendar.js';
import { createContactsService } from '../contacts.js';
import { createRemindersService } from '../reminders.js';
import type { DavMetaCache } from '../dav/cache.js';
import { createDoPhoneIndex } from '../phoneIndex.js';
import { createDavCache, DAV_CACHE_OBJECT, davMemo } from './davCache.js';
import type { Env } from './env.js';
import type { StoreRpc } from './store.js';

/** Collection lists read from the Durable Object in the last 30 seconds (memory of this isolate only). */
const metaMemo = davMemo();

/** The mail service is loaded when a mail tool is first used: IMAP, SMTP and MIME parsing are big modules that a
 *  calendar, contacts or reminders call never needs. Every method is forwarded as is. */
function lazyMail(load: () => Promise<MailService>): MailService {
  let svc: Promise<MailService> | undefined;
  return new Proxy({} as MailService, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : async (...args: unknown[]) => {
      const s = await (svc ??= load());
      return (s[name as keyof MailService] as (...a: unknown[]) => unknown)(...args);
    }),
  });
}

/** Builds the per-request backend. Credentials come only from the Worker secrets. The services are created when a tool first uses
 *  them: `initialize` and `tools/list` never do, and a calendar call has no use for the contacts service. */
export function createWorkerBackend(env: Env): Backend {
  const creds: Creds = { appleId: env.ICLOUD_APPLE_ID, appPassword: env.ICLOUD_APP_PASSWORD };
  let dav: { cache?: DavMetaCache; phoneIndex?: ReturnType<typeof createDoPhoneIndex> } | undefined | null = null;
  const davOptions = () => {
    if (dav !== null) return dav;
    const cache: DavMetaCache | undefined = env.OAUTH_STORE
      ? createDavCache(() => env.OAUTH_STORE.get(env.OAUTH_STORE.idFromName(DAV_CACHE_OBJECT)) as unknown as Pick<StoreRpc, 'get' | 'put' | 'delete'>, undefined, metaMemo)
      : undefined;
    const phoneIndex = env.OAUTH_STORE ? createDoPhoneIndex(env.OAUTH_STORE as never) : undefined;
    return (dav = cache || phoneIndex ? { ...(cache ? { cache } : {}), ...(phoneIndex ? { phoneIndex } : {}) } : undefined);
  };
  let calendar: Backend['calendar'] | undefined, contacts: Backend['contacts'] | undefined, reminders: Backend['reminders'] | undefined;
  return {
    mail: lazyMail(async () => (await import('./mail.js')).createWorkerMailService(creds, env.ICLOUD_SEND_FROM ? { sendFrom: env.ICLOUD_SEND_FROM } : undefined)),
    get calendar() { return (calendar ??= createCalendarService(creds, davOptions())); },
    get contacts() { return (contacts ??= createContactsService(creds, davOptions())); },
    get reminders() { return (reminders ??= createRemindersService(creds, davOptions())); },
    /** The credentials are checked when a tool runs; there is no setup step in the Worker. */
    async verify() {},
  };
}
