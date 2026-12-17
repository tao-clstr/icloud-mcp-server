// Calendar backend contract. Pure, JSON-serialisable types: a backend (native EventKit today, CalDAV later)
// implements `CalendarBackend`; the MCP tools in `tools.ts` only talk to this interface.

export type AuthState = "granted" | "denied" | "restricted" | "not_determined" | "write_only" | "unknown";

export interface CalendarInfo {
  id: string;
  name: string;
  /** "#RRGGBB" when known. */
  color?: string;
  /** iCalendar component types the calendar holds, e.g. ["VEVENT"]. */
  components: string[];
  /** true for subscribed, shared read-only or immutable calendars. */
  readOnly: boolean;
  account?: string;
  accountType?: string;
  type?: string;
  subscribed?: boolean;
}

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export interface Recurrence {
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  interval?: number;
  daysOfWeek?: Weekday[];
  /** Total number of occurrences. Mutually exclusive with `until`. */
  count?: number;
  /** ISO 8601 date or date-time. */
  until?: string;
}

export interface Attendee {
  name?: string;
  email?: string;
  status: string;
  isOrganizer: boolean;
}

export interface CalEvent {
  /** eventIdentifier (shared by every occurrence of a recurring series). */
  id: string;
  calendarId: string;
  calendarName?: string;
  /** External (cross-device) identifier of the series. */
  uid: string;
  title: string;
  /** ISO 8601 with UTC offset in the event time zone. For all-day events: local midnight. */
  start: string;
  /** Exclusive end for all-day events. */
  end?: string;
  allDay: boolean;
  /** IANA time zone used to render `start` and `end`. */
  timezone?: string;
  location?: string;
  description?: string;
  url?: string;
  recurrence?: Recurrence;
  attendees?: Attendee[];
  alarms?: { minutesBefore: number }[];
  isRecurring?: boolean;
  isDetached?: boolean;
  /** For recurring events: the start of THIS occurrence; pass it back as `occurrenceDate`. */
  occurrenceDate?: string;
  availability?: string;
  status?: string;
  etag?: string;
}

export interface EventInput {
  title: string;
  /** Date (YYYY-MM-DD) or ISO 8601 date-time. */
  start: string;
  end?: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  url?: string;
  timezone?: string;
  /** Minutes before the start. */
  alarms?: number[];
  calendarId?: string;
  recurrence?: Recurrence;
}

/** `null` clears a field. */
export interface EventPatch {
  title?: string;
  start?: string;
  end?: string;
  allDay?: boolean;
  location?: string | null;
  description?: string | null;
  url?: string | null;
  timezone?: string;
  alarms?: number[];
  calendarId?: string;
  recurrence?: Recurrence | null;
}

export type Span = "this_event" | "future_events";

export interface EventRef {
  /** eventIdentifier or external identifier (uid). */
  id: string;
  /** Start of the occurrence, for recurring events. */
  occurrenceDate?: string;
}

export interface ListEventsQuery {
  start: string;
  end: string;
  calendarIds?: string[];
  text?: string;
  limit?: number;
  offset?: number;
  timezone?: string;
}

export interface ListEventsResult {
  events: CalEvent[];
  total: number;
  truncated: boolean;
  range: { start: string; end: string };
}

export interface CreateResult {
  status: "created" | "not_verified";
  verified: boolean;
  event: CalEvent;
}

export interface UpdateResult {
  status: "updated" | "not_applied";
  verified: boolean;
  span: Span;
  mismatches: string[];
  seriesOccurrencesChecked: number;
  seriesOccurrencesMatching: number;
  event?: CalEvent;
}

export interface DeleteResult {
  status: "deleted" | "not_deleted";
  verified: boolean;
  span: Span;
  deletedId: string;
  occurrenceDate?: string;
  /** Occurrences still present after the deletion, re-read from a fresh store. */
  remainingOccurrences: number;
  checkedUntil: string;
}

export interface CalendarBackend {
  readonly name: string;
  /** Passive: must never trigger a permission prompt. */
  authStatus(): Promise<{ status: AuthState; backend: string }>;
  listCalendars(): Promise<CalendarInfo[]>;
  listEvents(q: ListEventsQuery): Promise<ListEventsResult>;
  getEvent(ref: EventRef): Promise<CalEvent>;
  createEvent(input: EventInput): Promise<CreateResult>;
  updateEvent(ref: EventRef, patch: EventPatch, span: Span): Promise<UpdateResult>;
  deleteEvent(ref: EventRef, span: Span): Promise<DeleteResult>;
}
