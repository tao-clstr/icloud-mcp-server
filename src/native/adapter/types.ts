// Public types of the adapter: the consumer contract services plus the native-only app backends.
import type { MessagesBackend } from "../modules/messages/backend.js";
import type { MusicBackend } from "../modules/music/backend.js";
import type { NotesBackend } from "../modules/notes/backend.js";
import type { PhotosBackend } from "../modules/photos/backend.js";
import type { ModuleStatus } from "../modules/types.js";
import type { CalendarService, ContactsService, MailService, Reminder, ReminderListOptions, RemindersService } from "./icloud-contract.js";

/** A reminder with the fields EventKit adds on top of the base contract. */
export interface ReminderFull extends Reminder {
  /** Stable across devices for synced accounts. */
  externalId?: string;
  listName?: string;
  url?: string;
  /** ISO 8601, when completed. */
  completionDate?: string;
  /** false when `due` is a date without a time of day. */
  dueHasTime?: boolean;
}

export interface ReminderInput {
  title: string;
  /** List name (case-insensitive) or id. Default: the default list. */
  listId?: string;
  notes?: string;
  /** YYYY-MM-DD or ISO 8601 date-time. */
  due?: string;
  /** 0 none, 1-4 high, 5 medium, 6-9 low (RFC 5545 / EventKit). */
  priority?: number;
  url?: string;
  /** Alert, in minutes before `due` (needs a due date). */
  alarmMinutesBefore?: number;
}

/** `null` clears a field; an absent key leaves it unchanged. */
export interface ReminderPatch {
  title?: string;
  /** Moves the reminder to this list (name or id). */
  listId?: string;
  notes?: string | null;
  due?: string | null;
  priority?: number;
  url?: string | null;
  alarmMinutesBefore?: number | null;
}

/** Base contract + complete reminders (create, update, complete, delete): what CalDAV no longer exposes for iOS 13+ reminders. */
export interface RemindersServiceExtended extends RemindersService {
  list(listId: string | undefined, includeCompleted?: boolean, options?: ReminderListOptions): Promise<ReminderFull[]>;
  get(id: string): Promise<ReminderFull>;
  create(input: ReminderInput): Promise<ReminderFull>;
  update(id: string, patch: ReminderPatch): Promise<ReminderFull>;
  /** Idempotent. `completed` defaults to true. */
  complete(id: string, completed?: boolean): Promise<ReminderFull>;
  delete(id: string): Promise<{ deleted: boolean; id: string; title: string }>;
}

export interface NativeBackend {
  mail: MailService;
  calendar: CalendarService;
  contacts: ContactsService;
  reminders: RemindersServiceExtended;
  /** Raw app backends, behind the same guards (enabled, readOnly, allowSend) as the MCP tools. */
  notes: NotesBackend;
  messages: MessagesBackend;
  photos: PhotosBackend;
  music: MusicBackend;
  /** Optional tool parameters this backend honours, as "<tool>.<option>" (see `OPTION_KEYS` in mcp.ts). */
  supportedOptions: readonly string[];
  /** Passive status of every app (never prompts, never launches an app). */
  status(): Promise<ModuleStatus[]>;
  /** Resolves when at least one enabled app is usable; otherwise throws a short, user-safe error. */
  verify(): Promise<void>;
}

/** Constructor of the error class thrown for user-facing failures. */
export type ErrorCtor = new (message: string) => Error;

export interface AdapterOptions {
  /**
   * The consumer's own `UserError` class. Errors for the user are instances of it, so the consumer's
   * `instanceof UserError` check works. Default: the local `UserError` of ./icloud-contract.js (name "UserError").
   */
  UserError?: ErrorCtor;
}
