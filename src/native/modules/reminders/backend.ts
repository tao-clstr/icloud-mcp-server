// Pluggable Reminders backend. Pure JSON-serialisable types, no MCP or macOS dependency, so a backend (the native
// EventKit helper, or for example a CalDAV one) can be used with or without the MCP server.

export type Priority = "none" | "low" | "medium" | "high";
export type ListStatus = "open" | "completed" | "all";
export type SortKey = "due" | "priority" | "title" | "created";

export interface ReminderList {
  id: string;
  name: string;
  color?: string;
  isDefault?: boolean;
  allowsModification?: boolean;
  source?: string;
}

export interface ReminderAlarm {
  /** Absolute ISO 8601 date-time with UTC offset. */
  at?: string;
  /** Minutes before the due date-time. */
  minutesBefore?: number;
}

export interface ReminderRecurrence {
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  count?: number;
  /** ISO date (YYYY-MM-DD). */
  until?: string;
}

export interface Reminder {
  /** EventKit calendarItemIdentifier (stable on this Mac). */
  id: string;
  /** EventKit calendarItemExternalIdentifier (stable across devices for synced accounts). */
  externalId?: string;
  listId: string;
  listName?: string;
  title: string;
  notes?: string;
  completed: boolean;
  completionDate?: string;
  /** YYYY-MM-DD (all day) or ISO 8601 date-time with UTC offset. */
  due?: string;
  dueHasTime?: boolean;
  priority?: Priority;
  priorityValue?: number;
  url?: string;
  alarms?: ReminderAlarm[];
  recurrence?: ReminderRecurrence;
  created?: string;
  modified?: string;
}

export interface ListQuery {
  /** List name (case-insensitive) or id. */
  list?: string;
  status?: ListStatus;
  dueFrom?: string;
  dueTo?: string;
  text?: string;
  priority?: Priority;
  sort?: SortKey;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface ListPage {
  reminders: Reminder[];
  total: number;
  count: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface CreateInput {
  title: string;
  notes?: string;
  list?: string;
  due?: string;
  alarm?: string;
  alarmMinutesBefore?: number;
  priority?: Priority;
  url?: string;
  recurrence?: { frequency: ReminderRecurrence["frequency"]; interval?: number; count?: number; until?: string };
}

/** Partial update. `null` clears the field; an absent key leaves it unchanged. */
export interface UpdateInput {
  title?: string;
  notes?: string | null;
  list?: string;
  due?: string | null;
  alarm?: string | null;
  alarmMinutesBefore?: number | null;
  priority?: Priority;
  url?: string | null;
  recurrence?: CreateInput["recurrence"] | null;
}

export interface DryRunResult { dryRun: true; command: string; payload: unknown }
export type Dry<T> = T | DryRunResult;
export function isDryRun(v: unknown): v is DryRunResult {
  return typeof v === "object" && v !== null && (v as { dryRun?: unknown }).dryRun === true;
}

export type AuthState = "notDetermined" | "restricted" | "denied" | "fullAccess" | "writeOnly" | "unknown";
export interface AuthStatus { status: AuthState; granted: boolean; backend?: string }

export interface RemindersBackend {
  readonly id: string;
  authStatus(): Promise<Dry<AuthStatus>>;
  listLists(): Promise<Dry<{ lists: ReminderList[]; count: number }>>;
  list(query: ListQuery): Promise<Dry<ListPage>>;
  get(id: string): Promise<Dry<{ reminder: Reminder }>>;
  create(input: CreateInput): Promise<Dry<{ reminder: Reminder }>>;
  update(id: string, patch: UpdateInput): Promise<Dry<{ reminder: Reminder }>>;
  /** Idempotent: completing a completed reminder reports changed=false. */
  complete(id: string, completed: boolean): Promise<Dry<{ reminder: Reminder; changed: boolean }>>;
  delete(id: string): Promise<Dry<{ deleted: boolean; id: string; title: string }>>;
  createList(name: string, color?: string): Promise<Dry<{ list: ReminderList }>>;
}
