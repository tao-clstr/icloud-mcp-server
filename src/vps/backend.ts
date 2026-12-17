/* The VPS backend: Mail, Calendar and Contacts go through the standard protocol backend (IMAP, CalDAV, CardDAV) with the
 * app-specific password stored on the data volume; Reminders come from the sidecar (CloudKit, iOS 13+ reminders). */
import { createBackend } from '../backend.js';
import { UserError, type Backend, type CalendarService, type ContactsService, type Creds, type MailService, type Reminder, type ReminderList, type ReminderListOptions, type RemindersService } from '../types.js';
import type { ParamsOf, ReminderItem } from './protocol.js';
import type { VpsAccount } from './types.js';

const PRIORITY: Record<ReminderItem['priority'], number> = { none: 0, high: 1, medium: 5, low: 9 };

export function toReminder(r: ReminderItem): Reminder {
  return { id: r.id, listId: r.list_id, title: r.title, completed: r.completed, ...(r.due ? { due: r.due } : {}), ...(r.notes ? { notes: r.notes } : {}), priority: PRIORITY[r.priority] ?? 0 };
}

/** Options of `reminders_list` this backend honours. */
export const VPS_SUPPORTED_OPTIONS: readonly string[] = [
  'reminders_list.status', 'reminders_list.due_from', 'reminders_list.due_to', 'reminders_list.text', 'reminders_list.priority',
  'reminders_list.sort', 'reminders_list.order', 'reminders_list.limit', 'reminders_list.offset',
];

const NO_APP_PASSWORD = 'Mail, Calendar and Contacts are not available on this server: no app-specific password is stored. Create one at appleid.apple.com (Sign-In and Security, App-Specific Passwords) and run the setup again to add it.';

/** Builds `Backend['mail' | 'calendar' | 'contacts']` as a lazy proxy: every method resolves the protocol backend when called. */
function lazyService<T extends object>(get: () => Promise<T>, names: readonly (keyof T)[]): T {
  const out = {} as Record<string, unknown>;
  for (const n of names) out[n as string] = async (...args: unknown[]) => (await get() as Record<string, (...a: unknown[]) => unknown>)[n as string]!(...args);
  return out as T;
}

export interface VpsBackendOptions { /** Tests: replaces the standard protocol backend. */ protocolFactory?: (c: Creds) => Backend }

export function createVpsCompositeBackend(account: VpsAccount, o: VpsBackendOptions = {}): Backend {
  const factory = o.protocolFactory ?? createBackend;
  let cached: { key: string; backend: Backend } | undefined;
  const protocol = async (): Promise<Backend> => {
    const c = await account.protocolCreds();
    if (!c) throw new UserError(NO_APP_PASSWORD);
    const key = `${c.appleId}\n${c.appPassword}`;
    if (cached?.key !== key) cached = { key, backend: factory({ appleId: c.appleId, appPassword: c.appPassword }) };
    return cached.backend;
  };

  const mail = lazyService<MailService>(async () => (await protocol()).mail, ['listFolders', 'search', 'read', 'setSeen', 'move', 'createDraft', 'send']);
  const calendar = lazyService<CalendarService>(async () => (await protocol()).calendar, ['listCalendars', 'listEvents', 'createEvent', 'updateEvent', 'deleteEvent']);
  const contacts = lazyService<ContactsService>(async () => (await protocol()).contacts, ['search', 'get', 'create', 'update']);

  const reminders: RemindersService = {
    async listLists() {
      const r = await account.call('reminders.list_lists', {});
      const lists: ReminderList[] = r.lists.map((l) => ({ id: l.id, name: l.name }));
      return { lists };
    },
    async list(listId, includeCompleted = false, options: ReminderListOptions = {}) {
      const status = options.status ?? (includeCompleted ? 'all' : 'open');
      const offset = options.offset ?? 0;
      const clientSide = options.priority !== undefined || options.sort !== undefined || options.status === 'completed';
      const params: ParamsOf<'reminders.list'> = { include_completed: status !== 'open' };
      if (listId) params.list_id = listId;
      if (options.dueFrom) params.due_from = options.dueFrom;
      if (options.dueTo) params.due_to = options.dueTo;
      if (options.text) params.text = options.text;
      // The sidecar cuts at `limit` before our own filter and sort, so those need the whole list; a plain page can be asked for directly.
      if (options.limit !== undefined && !clientSide) params.limit = options.limit + offset;
      const res = await account.call('reminders.list', params);
      let items = res.reminders;
      if (status === 'completed') items = items.filter((r) => r.completed);
      else if (status === 'open') items = items.filter((r) => !r.completed);
      if (options.priority) items = items.filter((r) => r.priority === options.priority);
      if (options.sort) {
        const key = options.sort;
        const dir = options.order === 'desc' ? -1 : 1;
        const val = (r: ReminderItem): string | number => key === 'due' ? (r.due ? Date.parse(r.due) : Number.POSITIVE_INFINITY) : key === 'priority' ? PRIORITY[r.priority] : key === 'title' ? r.title.toLowerCase() : r.created ? Date.parse(r.created) : 0;
        items = [...items].sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * dir; });
      } else if (options.order === 'desc') {
        items = [...items].reverse();
      }
      if (offset) items = items.slice(offset);
      if (options.limit !== undefined) items = items.slice(0, options.limit);
      return items.map(toReminder);
    },
  };

  return {
    mail, calendar, contacts, reminders,
    supportedOptions: VPS_SUPPORTED_OPTIONS,
    async verify() {
      const s = await account.status({ refresh: true });
      if (s.state !== 'ok') throw new UserError(s.message);
      const c = await account.protocolCreds();
      if (c) await (await protocol()).verify();
    },
  };
}
