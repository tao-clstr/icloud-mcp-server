// Native macOS backend: EventKit through the Swift helper (`reminders.*` commands). Usable without the MCP server.
// Payloads travel as JSON on the helper's stdin, never as argv, so titles starting with "-" are safe.
import { runHelper } from "../../lib/helper.js";
import { PermissionNeededError } from "../../lib/errors.js";
import type { AuthStatus, CreateInput, ListPage, ListQuery, Reminder, ReminderList, RemindersBackend, UpdateInput } from "./backend.js";
import { grantInstruction } from "./grant.js";

export interface NativeBackendConfig {
  /** Per-call timeout on the TypeScript side. The helper has its own, shorter watchdog (20 s by default). */
  timeoutMs?: number;
}

export function createNativeBackend(config: NativeBackendConfig = {}): RemindersBackend {
  const timeoutMs = config.timeoutMs ?? 30_000;
  async function call<T>(command: string, payload: unknown = {}): Promise<T> {
    try {
      return await runHelper<T>(command, payload, { timeoutMs, app: "Reminders", permissionFix: grantInstruction() });
    } catch (err) {
      if (err instanceof PermissionNeededError) {
        throw new PermissionNeededError("Reminders", err.instruction, `${err.message}. ${err.instruction}`);
      }
      throw err;
    }
  }
  return {
    id: "native",
    authStatus: () => call<AuthStatus>("reminders.authStatus"),
    listLists: () => call<{ lists: ReminderList[]; count: number }>("reminders.lists"),
    list: (q: ListQuery) => call<ListPage>("reminders.list", q),
    get: (id: string) => call<{ reminder: Reminder }>("reminders.get", { id }),
    create: (input: CreateInput) => call<{ reminder: Reminder }>("reminders.create", input),
    update: (id: string, patch: UpdateInput) => call<{ reminder: Reminder }>("reminders.update", { ...patch, id }),
    complete: (id: string, completed: boolean) => call<{ reminder: Reminder; changed: boolean }>("reminders.complete", { id, completed }),
    delete: (id: string) => call<{ deleted: boolean; id: string; title: string }>("reminders.delete", { id }),
    createList: (name: string, color?: string) => call<{ list: ReminderList }>("reminders.createList", { name, ...(color ? { color } : {}) }),
  };
}
