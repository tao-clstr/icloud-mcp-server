// Public API of `<package>/native`: a native macOS backend for an MCP server that already speaks Mail, Calendar,
// Contacts and Reminders services, plus Notes, Messages, Photos and Music.
export { createAppleNativeBackend } from "./native-backend.js";
export { getNativeToolDefs, nativeToolNameCollisions, registerNativeTools, NATIVE_ONLY_APPS, type NativeToolOptions } from "./tools.js";
export type {
  AdapterOptions, ErrorCtor, NativeBackend, ReminderFull, ReminderInput, ReminderPatch, RemindersServiceExtended,
} from "./types.js";
export { UserError, CONSUMER_TOOL_NAMES } from "./icloud-contract.js";
export type {
  Backend, CalEvent, CalendarInfo, CalendarService, Contact, ContactInput, ContactsService, EventInput, MailAttachment, MailFolder,
  MailMessage, MailSearchQuery, MailService, MailSummary, OutgoingMail, Reminder, ReminderList, RemindersService,
} from "./icloud-contract.js";
export type { AppConfig } from "../config.js";
export type { ModuleStatus, ToolDef, AppId } from "../modules/types.js";
