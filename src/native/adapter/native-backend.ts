// createAppleNativeBackend(config): the consumer's Mail/Calendar/Contacts/Reminders services backed by the native
// macOS modules (Mail's local store, EventKit, Contacts.framework), plus the apps that have no iCloud-protocol equivalent.
import { ConfigSchema, type AppConfig } from "../config.js";
import { createNativeBackend as createCalendar } from "../modules/calendar/native.js";
import { createNativeBackend as createContacts } from "../modules/contacts/native.js";
import { createNativeBackend as createMail } from "../modules/mail/native.js";
import { createBackend as createNotes } from "../modules/notes/index.js";
import { createNativeBackend as createMusic } from "../modules/music/native.js";
import { createBackend as createPhotos } from "../modules/photos/index.js";
import { getBackend as getMessages } from "../modules/messages/index.js";
import { createNativeBackend as createReminders } from "../modules/reminders/native.js";
import { isDryRun as isReminderDryRun } from "../modules/reminders/backend.js";
import type { MailFolder as NativeMailFolder, MailSummary as NativeMailSummary } from "../modules/mail/backend.js";
import { ALL_MODULES } from "../modules/index.js";
import type { ModuleStatus } from "../modules/types.js";
import type { CreateInput, UpdateInput } from "../modules/reminders/backend.js";
import type { ContactInput } from "../modules/contacts/backend.js";
import { normalizeDue } from "../modules/reminders/schemas.js";
import { decodeEventId, priorityLabel, SPECIAL_USE_ALIASES, toContractEvent, toFullReminder } from "./convert.js";
import { guardMessages, guardPhotos, guarded, makeGuard, MUSIC_WRITES, NOTES_WRITES, type Guard } from "./guard.js";
import {
  UserError, type CalendarInfo, type ContactCreateOptions, type CalendarService, type CalEvent, type Contact, type ContactsService, type EventInput,
  type MailFolder, type MailMessage, type MailService, type MailSummary, type ReminderList,
} from "./icloud-contract.js";
import type { AdapterOptions, NativeBackend, RemindersServiceExtended } from "./types.js";

/** Every optional tool parameter this backend honours ("<tool>.<option>"); the same list as `OPTION_KEYS` of the MCP tool layer. */
export const NATIVE_OPTIONS: readonly string[] = [
  "mail_list_folders.account", "mail_search.search_body", "mail_search.all_folders", "mail_create_draft.account", "mail_send.account",
  "calendar_list_events.calendar_ids", "calendar_list_events.text", "calendar_list_events.timezone", "calendar_list_events.limit", "calendar_list_events.offset",
  "calendar_create_event.url", "calendar_create_event.alarms", "calendar_create_event.recurrence",
  "calendar_update_event.url", "calendar_update_event.alarms", "calendar_update_event.recurrence", "calendar_update_event.span", "calendar_update_event.calendar_id", "calendar_update_event.clear_fields",
  "calendar_delete_event.span",
  "contacts_search.name", "contacts_search.email", "contacts_search.phone", "contacts_search.organization",
  ...["contacts_create", "contacts_update"].flatMap((t) => ["middle_name", "name_prefix", "name_suffix", "nickname", "department", "job_title", "addresses", "urls", "social_profiles"].map((o) => `${t}.${o}`)),
  "contacts_create.container_id",
  ...["status", "due_from", "due_to", "text", "priority", "sort", "order", "limit", "offset"].map((o) => `reminders_list.${o}`),
];

const PAGE = 200;
const MAX_PAGES = 10;

/** A backend reply that is a dry-run marker (APPLE_MCP_DRY_RUN=1): nothing was executed, so there is no data to return. */
function real<T>(v: T, guard: Guard): Exclude<T, { dryRun: true }> {
  if (isReminderDryRun(v)) return guard.fail("Dry run (APPLE_MCP_DRY_RUN=1): the operation was not executed.");
  return v as Exclude<T, { dryRun: true }>;
}

/* ---------------- Mail ---------------- */

function mailService(config: AppConfig, guard: Guard): MailService {
  const native = createMail(config);
  const read = <T>(fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.use("mail"); return fn(); });
  const write = <T>(what: string, fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.write("mail", what); return fn(); });

  /** Folder paths a consumer-supplied folder can mean: an exact "<Account>/<Mailbox>" path, or a bare name such as "INBOX" in every account. */
  async function candidates(folder: string): Promise<{ paths: string[]; folders: NativeMailFolder[] }> {
    const folders = await native.listFolders();
    const wanted = folder.trim().replace(/\/+$/, "").toLowerCase();
    const exact = folders.find((f) => f.path.toLowerCase() === wanted);
    if (exact) return { paths: [exact.path], folders };
    const alias = SPECIAL_USE_ALIASES[wanted];
    const hits = folders.filter((f) => f.path.split("/").slice(1).join("/").toLowerCase() === wanted || (alias !== undefined && f.specialUse === alias));
    if (!hits.length) guard.fail(`Folder "${folder}" not found. Use mail_list_folders for valid paths ("<Account>/<Mailbox>").`);
    return { paths: hits.map((f) => f.path), folders };
  }

  /** Tries each candidate folder in turn: a message id (row id) lives in exactly one of them. */
  async function inFolder<T>(folder: string, fn: (path: string) => Promise<T>): Promise<T> {
    const { paths } = await candidates(folder);
    let lastNotFound: unknown;
    for (const p of paths) {
      try {
        return await fn(p);
      } catch (e) {
        if ((e as Error).name !== "NotFoundError" || paths.length === 1) throw e;
        lastNotFound = e;
      }
    }
    throw lastNotFound;
  }

  return {
    listFolders: (options) => read(async (): Promise<MailFolder[]> => {
      const folders = await native.listFolders();
      const wanted = options?.account?.trim().toLowerCase();
      return wanted ? folders.filter((f) => f.account.toLowerCase() === wanted || f.accountId.toLowerCase() === wanted) : folders;
    }),
    search: (q, options) => read(async (): Promise<MailSummary[]> => {
      const limit = q.limit;
      const { folder: given, ...rest } = q;
      const folder = options?.allFolders ? undefined : given;
      const base = { ...rest, ...(options?.searchBody ? { searchBody: true } : {}), ...(folder !== undefined ? { folder } : {}) };
      if (folder === undefined) return native.search(base);
      const { paths } = await candidates(folder);
      const lists = await Promise.all(paths.map((p) => native.search({ ...base, folder: p })));
      const merged: NativeMailSummary[] = lists.flat().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
      return limit ? merged.slice(0, limit) : merged;
    }),
    read: (folder, uid, maxChars) => read(async (): Promise<MailMessage> => inFolder(folder, (p) => native.read(p, uid, maxChars))),
    setSeen: (folder, uid, seen) => write("changing the read flag", () => inFolder(folder, (p) => native.setSeen(p, uid, seen))),
    move: (folder, uid, destination) => write("moving mail", async () => {
      const { paths: sources, folders } = await candidates(folder);
      const dest = await candidates(destination);
      let target = dest.paths[0]!;
      if (dest.paths.length > 1) {
        // A bare destination name that exists in several accounts: stay in the account of the source folder.
        const sourceAccount = folders.find((f) => f.path === sources[0])?.accountId;
        const same = dest.paths.filter((p) => dest.folders.find((f) => f.path === p)?.accountId === sourceAccount);
        if (same.length !== 1) guard.fail(`Destination "${destination}" exists in several accounts; use the full path: ${dest.paths.join(" | ")}`);
        target = same[0]!;
      }
      return inFolder(folder, (p) => native.move(p, uid, target));
    }),
    createDraft: (m, options) => write("creating a draft", () => native.createDraft({ ...m, ...(options?.account ? { account: options.account } : {}) })),
    // The send gate (allowSend) is checked before anything else, whatever the options are.
    send: (m, options) => guard.run(async () => { guard.send("mail"); return native.send({ ...m, ...(options?.account ? { account: options.account } : {}) }); }),
  };
}

/* ---------------- Calendar ---------------- */

const NO_ATTENDEES =
  "Attendees cannot be added through EventKit (macOS exposes them read-only). Create the event without attendees, or invite people from the Calendar app.";

function calendarService(guard: Guard): CalendarService {
  const native = createCalendar();
  const read = <T>(fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.use("calendar"); return fn(); });
  const write = <T>(what: string, fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.write("calendar", what); return fn(); });
  const fields = (e: Partial<EventInput>) => {
    if (e.attendees?.length) guard.fail(NO_ATTENDEES);
    const { attendees: _a, ...rest } = e;
    return rest;
  };
  return {
    listCalendars: () => read(async (): Promise<CalendarInfo[]> => real(await native.listCalendars(), guard)),
    listEvents: (calendarId, start, end, options) => read(async (): Promise<CalEvent[]> => {
      const ids = [...new Set([...(calendarId ? [calendarId] : []), ...(options?.calendarIds ?? [])])];
      const filter = {
        start, end, ...(ids.length ? { calendarIds: ids } : {}),
        ...(options?.text ? { text: options.text } : {}), ...(options?.timezone ? { timezone: options.timezone } : {}),
      };
      // An explicit limit or offset asks for one page; otherwise every page is read (up to MAX_PAGES).
      if (options?.limit !== undefined || options?.offset !== undefined) {
        return real(await native.listEvents({ ...filter, limit: options.limit ?? PAGE, offset: options.offset ?? 0 }), guard).events.map(toContractEvent);
      }
      const out: CalEvent[] = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = real(await native.listEvents({ ...filter, limit: PAGE, offset: page * PAGE }), guard);
        out.push(...r.events.map(toContractEvent));
        if (!r.truncated || r.events.length === 0) break;
      }
      return out;
    }),
    createEvent: (calendarId, e, options) => write("creating an event", async () => {
      const r = real(await native.createEvent({ ...fields(e), ...(options?.url ? { url: options.url } : {}), ...(options?.alarms ? { alarms: options.alarms } : {}), ...(options?.recurrence ? { recurrence: options.recurrence } : {}), title: e.title, start: e.start, calendarId }), guard);
      return toContractEvent(r.event);
    }),
    updateEvent: (eventId, patch, options) => write("updating an event", async () => {
      const ref = decodeEventId(eventId);
      const cleared = Object.fromEntries((options?.clearFields ?? []).map((f) => [f, null]));
      const extra = {
        ...(options?.url ? { url: options.url } : {}), ...(options?.alarms ? { alarms: options.alarms } : {}), ...(options?.recurrence ? { recurrence: options.recurrence } : {}),
        ...(options?.calendarId ? { calendarId: options.calendarId } : {}),
      };
      for (const f of options?.clearFields ?? []) if (f in extra || (patch as Record<string, unknown>)[f] !== undefined) guard.fail(`${f} cannot be set and cleared in the same call.`);
      const r = real(await native.updateEvent(ref, { ...fields(patch), ...extra, ...cleared } as never, options?.span ?? "this_event"), guard);
      if (r.status !== "updated") guard.fail(`The event was not updated${r.mismatches.length ? ` (${r.mismatches.join("; ")})` : ""}. Check the calendar before retrying.`);
      return toContractEvent(r.event ?? (await native.getEvent(ref)));
    }),
    deleteEvent: (eventId, options) => write("deleting an event", async () => {
      const r = real(await native.deleteEvent(decodeEventId(eventId), options?.span ?? "this_event"), guard);
      if (r.status !== "deleted") guard.fail("The event was not deleted. Check the calendar before retrying.");
    }),
  };
}

/* ---------------- Contacts ---------------- */

/** The contract's `addresses` are the native `addressEntries`; every other extra has the same name. */
function nativeContactFields(options: ContactCreateOptions | undefined): ContactInput {
  if (!options) return {};
  const { addresses, ...rest } = options;
  return { ...rest, ...(addresses ? { addressEntries: addresses } : {}) };
}

function contactsService(guard: Guard): ContactsService {
  const native = createContacts();
  const read = <T>(fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.use("contacts"); return fn(); });
  const write = <T>(what: string, fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.write("contacts", what); return fn(); });
  return {
    search: (query, limit, options) => read(async (): Promise<Contact[]> => {
      const hasFilter = !!options && Object.values(options).some((v) => typeof v === "string" && v.trim());
      if (!hasFilter) return real(await native.search(query, limit), guard).contacts;
      return real(await native.search({ ...(query.trim() ? { query } : {}), ...options }, limit), guard).contacts;
    }),
    get: (id) => read(async (): Promise<Contact> => real(await native.get(id), guard)),
    create: (c, options) => write("creating a contact", async () => real(await native.create({ ...c, ...nativeContactFields(options) }), guard)),
    update: (id, patch, options) => write("updating a contact", async () => real(await native.update(id, { ...patch, ...nativeContactFields(options) }), guard)),
  };
}

/* ---------------- Reminders ---------------- */

function remindersService(guard: Guard): RemindersServiceExtended {
  const native = createReminders();
  const read = <T>(fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.use("reminders"); return fn(); });
  const write = <T>(what: string, fn: () => Promise<T>): Promise<T> => guard.run(async () => { guard.write("reminders", what); return fn(); });
  return {
    listLists: () => read(async (): Promise<{ lists: ReminderList[]; unavailableReason?: string }> => {
      const { lists } = real(await native.listLists(), guard);
      const mapped = lists.map((l) => ({ id: l.id, name: l.name }));
      return mapped.length ? { lists: mapped } : { lists: [], unavailableReason: "No reminder list is visible to EventKit on this Mac." };
    }),
    list: (listId, includeCompleted = false, options) => read(async () => {
      const due = (what: string, v: string | undefined) => {
        if (v === undefined) return {};
        const n = normalizeDue(v);
        return n === null ? guard.fail(`${what} must be an ISO 8601 date (YYYY-MM-DD) or date-time with a UTC offset (got "${v}").`) : { [what]: n };
      };
      const filter = {
        ...(listId ? { list: listId } : {}),
        status: options?.status ?? (includeCompleted ? "all" : "open"),
        ...due("dueFrom", options?.dueFrom), ...due("dueTo", options?.dueTo),
        ...(options?.text ? { text: options.text } : {}), ...(options?.priority ? { priority: options.priority } : {}),
        ...(options?.sort ? { sort: options.sort } : {}), ...(options?.order ? { order: options.order } : {}),
      };
      if (options?.limit !== undefined || options?.offset !== undefined) {
        return real(await native.list({ ...filter, limit: options.limit ?? PAGE, offset: options.offset ?? 0 }), guard).reminders.map(toFullReminder);
      }
      const out = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = real(await native.list({ ...filter, limit: PAGE, offset: page * PAGE }), guard);
        out.push(...r.reminders.map(toFullReminder));
        if (!r.hasMore || r.reminders.length === 0) break;
      }
      return out;
    }),
    get: (id) => read(async () => toFullReminder(real(await native.get(id), guard).reminder)),
    create: (input) => write("creating a reminder", async () => {
      const { listId, priority, ...rest } = input;
      const body: CreateInput = { ...rest, ...(listId ? { list: listId } : {}), ...(priority !== undefined ? { priority: priorityLabel(priority) } : {}) };
      return toFullReminder(real(await native.create(body), guard).reminder);
    }),
    update: (id, patch) => write("updating a reminder", async () => {
      const { listId, priority, ...rest } = patch;
      const body: UpdateInput = { ...rest, ...(listId ? { list: listId } : {}), ...(priority !== undefined ? { priority: priorityLabel(priority) } : {}) };
      return toFullReminder(real(await native.update(id, body), guard).reminder);
    }),
    complete: (id, completed = true) => write("completing a reminder", async () => toFullReminder(real(await native.complete(id, completed), guard).reminder)),
    delete: (id) => write("deleting a reminder", async () => real(await native.delete(id), guard)),
  };
}

/* ---------------- NativeBackend ---------------- */

export function createAppleNativeBackend(config: Partial<AppConfig> = {}, options: AdapterOptions = {}): NativeBackend {
  const cfg = ConfigSchema.parse(config);
  const Err = options.UserError ?? UserError;
  const guard = makeGuard(cfg, Err);

  async function status(): Promise<ModuleStatus[]> {
    return Promise.all(
      ALL_MODULES.map(async (m): Promise<ModuleStatus> => {
        if (!cfg.apps[m.id].enabled) return { app: m.id, available: false, permission: "unknown", detail: "Disabled in the configuration." };
        if (process.platform !== "darwin") return { app: m.id, available: false, permission: "unknown", detail: "The native backend needs macOS." };
        try {
          return await m.status(cfg);
        } catch (e) {
          return { app: m.id, available: false, permission: "unknown", detail: `Status check failed: ${(e as Error).message.split("\n")[0]}` };
        }
      }),
    );
  }

  return {
    mail: mailService(cfg, guard),
    calendar: calendarService(guard),
    contacts: contactsService(guard),
    reminders: remindersService(guard),
    notes: guarded(createNotes(cfg.apps.notes as unknown as Record<string, unknown>), guard, (m) => (NOTES_WRITES.has(m) ? guard.write("notes", `${m}`) : guard.use("notes"))),
    messages: guardMessages(getMessages(cfg), cfg, guard),
    photos: guardPhotos(createPhotos(cfg.apps.photos as unknown as Record<string, unknown>), guard, cfg),
    music: guarded(createMusic(), guard, (m) => (MUSIC_WRITES.has(m) ? guard.write("music", `${m}`) : guard.use("music"))),
    supportedOptions: NATIVE_OPTIONS,
    status,
    async verify() {
      if (process.platform !== "darwin") throw new Err("The native Apple backend needs macOS.");
      const all = await status();
      const usable = all.filter((s) => s.available && s.permission !== "denied");
      if (usable.length) return;
      const why = all.filter((s) => cfg.apps[s.app].enabled).map((s) => `${s.app}: ${s.fix ?? s.detail}`).join("; ");
      throw new Err(`No Apple app is usable. ${why || "Every app is disabled in the configuration."}`.slice(0, 400));
    },
  };
}

