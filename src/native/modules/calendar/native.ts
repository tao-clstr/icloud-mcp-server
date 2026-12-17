// Native macOS backend: EventKit through the Swift helper (`runHelper("calendar.<command>", payload)`).
// Usable without the MCP server: `createNativeBackend().listEvents({...})`.
import { runHelper } from "../../lib/helper.js";
import type {
  AuthState, CalEvent, CalendarBackend, CalendarInfo, CreateResult, DeleteResult, EventInput, EventPatch, EventRef,
  ListEventsQuery, ListEventsResult, Span, UpdateResult,
} from "./backend.js";

export const PERMISSION_FIX =
  "Open System Settings > Privacy & Security > Calendars and allow full access for the application that launches this server " +
  "(your terminal or MCP client; add it with the + button if it is not listed), then restart that application. " +
  "To trigger the one-time macOS prompt from a terminal, run: icloud-mcp-server grant calendar";

export interface NativeOptions {
  /** Hard timeout for one helper call (default 30000 ms). The helper also has its own watchdog. */
  timeoutMs?: number;
}

export function createNativeBackend(opts: NativeOptions = {}): CalendarBackend {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const call = <T>(command: string, payload: Record<string, unknown> = {}, ms = timeoutMs): Promise<T> =>
    runHelper<T>(`calendar.${command}`, { ...payload, timeoutSeconds: Math.max(1, Math.floor(ms / 1000) - 5) }, { app: "calendar", permissionFix: PERMISSION_FIX, timeoutMs: ms });

  return {
    name: "native",
    async authStatus() {
      return call<{ status: AuthState; backend: string }>("authStatus", {}, 10000);
    },
    async listCalendars() {
      return (await call<{ calendars: CalendarInfo[] }>("listCalendars")).calendars;
    },
    listEvents(q: ListEventsQuery) {
      return call<ListEventsResult>("listEvents", { ...q });
    },
    async getEvent(ref: EventRef) {
      return (await call<{ event: CalEvent }>("getEvent", { ...ref })).event;
    },
    createEvent(input: EventInput) {
      return call<CreateResult>("createEvent", { ...input });
    },
    updateEvent(ref: EventRef, patch: EventPatch, span: Span) {
      return call<UpdateResult>("updateEvent", { ...ref, ...patch, span });
    },
    deleteEvent(ref: EventRef, span: Span) {
      return call<DeleteResult>("deleteEvent", { ...ref, span });
    },
  };
}
