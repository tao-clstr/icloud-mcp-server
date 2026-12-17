/* Mirrors the consumer's contract; keep in sync.
 *
 * Local copy of the service contract of the MCP server that this package is meant to back (a server whose Backend is
 * made of Mail, Calendar, Contacts and Reminders services plus verify()). It is copied, never imported, so the two
 * packages have no dependency on each other: structural typing makes the services interchangeable.
 * Every service method takes plain JSON-serialisable input and returns plain JSON-serialisable output. */

/* ---------------- Mail ---------------- */
export interface MailFolder { path: string; name: string; specialUse?: string; messages?: number; unseen?: number }
export interface MailSummary { folder: string; uid: number; subject: string; from: string; to: string[]; date: string; seen: boolean; flagged: boolean; hasAttachments: boolean }
export interface MailAttachment { filename: string; contentType: string; size: number }
export interface MailMessage extends MailSummary { cc: string[]; messageId?: string; text: string; /** true when text was cut at maxChars */ truncated: boolean; attachments: MailAttachment[] }
export interface MailSearchQuery { folder?: string; text?: string; from?: string; to?: string; subject?: string; since?: string; before?: string; unseenOnly?: boolean; limit?: number }
export interface OutgoingMail { to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html?: string; inReplyTo?: string }
export interface MailService {
  listFolders(options?: FolderListOptions): Promise<MailFolder[]>;
  search(q: MailSearchQuery, options?: MailSearchOptions): Promise<MailSummary[]>;
  read(folder: string, uid: number, maxChars?: number): Promise<MailMessage>;
  setSeen(folder: string, uid: number, seen: boolean): Promise<void>;
  move(folder: string, uid: number, destination: string): Promise<{ folder: string; uid?: number }>;
  /** Saves a draft. Does not send. */
  createDraft(m: OutgoingMail, options?: MailSenderOptions): Promise<{ folder: string; uid?: number }>;
  /** Sends the message. */
  send(m: OutgoingMail, options?: MailSenderOptions): Promise<{ messageId: string; accepted: string[] }>;
}

/* ---------------- Calendar ---------------- */
export interface CalendarInfo { id: string; name: string; color?: string; /** VEVENT / VTODO */ components: string[]; readOnly: boolean }
export interface CalEvent { id: string; calendarId: string; uid: string; title: string; start: string; end?: string; allDay: boolean; location?: string; description?: string; recurrence?: string; attendees?: string[]; url?: string; etag?: string }
export interface EventInput { title: string; start: string; end?: string; allDay?: boolean; location?: string; description?: string; timezone?: string; attendees?: string[] }
export interface CalendarService {
  listCalendars(): Promise<CalendarInfo[]>;
  /** start/end ISO 8601. Recurring events are expanded into occurrences within the window. */
  listEvents(calendarId: string | undefined, start: string, end: string, options?: EventListOptions): Promise<CalEvent[]>;
  createEvent(calendarId: string, e: EventInput, options?: EventCreateOptions): Promise<CalEvent>;
  updateEvent(eventId: string, patch: Partial<EventInput>, options?: EventUpdateOptions): Promise<CalEvent>;
  deleteEvent(eventId: string, options?: EventDeleteOptions): Promise<void>;
}

/* ---------------- Contacts ---------------- */
export interface Contact { id: string; uid: string; fullName: string; givenName?: string; familyName?: string; org?: string; emails: string[]; phones: string[]; addresses?: string[]; birthday?: string; note?: string; etag?: string }
export interface ContactInput { givenName?: string; familyName?: string; fullName?: string; org?: string; emails?: string[]; phones?: string[]; note?: string; birthday?: string }
export interface ContactsService {
  /** `query` is empty when the search only uses the filters of `options`. */
  search(query: string, limit?: number, options?: ContactSearchOptions): Promise<Contact[]>;
  get(contactId: string): Promise<Contact>;
  create(c: ContactInput, options?: ContactCreateOptions): Promise<Contact>;
  update(contactId: string, patch: ContactInput, options?: ContactExtras): Promise<Contact>;
}

/* ---------------- Reminders ---------------- */
export interface Reminder { id: string; listId: string; title: string; due?: string; completed: boolean; notes?: string; priority?: number }
export interface ReminderList { id: string; name: string }
export interface RemindersService {
  /** Empty array + `unavailableReason` when no reminder list is available. */
  listLists(): Promise<{ lists: ReminderList[]; unavailableReason?: string }>;
  list(listId: string | undefined, includeCompleted?: boolean, options?: ReminderListOptions): Promise<Reminder[]>;
}

/* ---------------- Optional options (second/third argument of some service methods) ----------------
 * Options come from optional tool parameters that only some backends honour. A backend lists the ones it handles in
 * `Backend.supportedOptions` as "<tool>.<option>" (snake_case, e.g. "mail_search.search_body"); the tool layer drops
 * every other option and reports it in the `notes` field of the result. A service never receives an unsupported option. */
export interface FolderListOptions { /** Only the folders of this account (display name or id). */ account?: string }
export interface MailSearchOptions { /** Also scan downloaded message bodies for `text` (slower). */ searchBody?: boolean; /** Ignore `folder` and search every folder of every account. */ allFolders?: boolean }
export interface MailSenderOptions { /** Sender account (display name or id). */ account?: string }
export interface EventListOptions { /** Several calendars at once (ids or names); combined with `calendarId`. */ calendarIds?: string[]; text?: string; timezone?: string; /** With `limit` or `offset`, a single page is returned instead of every event. */ limit?: number; offset?: number }
export interface EventRecurrence { frequency: 'daily' | 'weekly' | 'monthly' | 'yearly'; interval?: number; daysOfWeek?: ('mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun')[]; count?: number; until?: string }
export interface EventCreateOptions { url?: string; /** Minutes before the start. */ alarms?: number[]; recurrence?: EventRecurrence }
export interface EventUpdateOptions extends EventCreateOptions {
  span?: 'this_event' | 'future_events';
  /** Moves the event to this calendar. */
  calendarId?: string;
  /** Fields to clear (set to nothing). */
  clearFields?: ('location' | 'description' | 'url' | 'recurrence')[];
}
export interface EventDeleteOptions { span?: 'this_event' | 'future_events' }
export interface ContactSearchOptions { name?: string; email?: string; phone?: string; organization?: string }
export interface PostalAddressInput { label?: string; street?: string; city?: string; state?: string; postalCode?: string; country?: string; isoCountryCode?: string }
export interface ContactExtras {
  middleName?: string; namePrefix?: string; nameSuffix?: string; nickname?: string; department?: string; jobTitle?: string;
  addresses?: PostalAddressInput[]; urls?: { label?: string; value: string }[]; socialProfiles?: { service: string; username: string; url?: string }[];
}
export interface ContactCreateOptions extends ContactExtras { /** Account to create the contact in. */ containerId?: string }
export interface ReminderListOptions {
  status?: 'open' | 'completed' | 'all'; dueFrom?: string; dueTo?: string; text?: string; priority?: 'none' | 'low' | 'medium' | 'high';
  sort?: 'due' | 'priority' | 'title' | 'created'; order?: 'asc' | 'desc'; limit?: number; offset?: number;
}

export interface Backend {
  mail: MailService;
  calendar: CalendarService;
  contacts: ContactsService;
  reminders: RemindersService;
  /** Checks that the backend is usable. Throws a short, user-safe Error on failure. */
  verify(): Promise<void>;
  /** Options ("<tool>.<option>", snake_case) this backend honours. */
  supportedOptions?: readonly string[];
}

/** Thrown for failures whose message is safe to show to the model / the user. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

/** Tool names registered by the consumer server (used to detect collisions with the native tools). */
export const CONSUMER_TOOL_NAMES: readonly string[] = [
  "mail_list_folders", "mail_search", "mail_read", "mail_mark_read", "mail_move", "mail_create_draft", "mail_send",
  "calendar_list_calendars", "calendar_list_events", "calendar_create_event", "calendar_update_event", "calendar_delete_event",
  "contacts_search", "contacts_get", "contacts_create", "contacts_update",
  "reminders_list_lists", "reminders_list",
];
