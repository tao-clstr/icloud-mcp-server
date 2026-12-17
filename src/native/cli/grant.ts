// `grantApp(app)`: the only code path that may show a macOS permission prompt. It is meant to be called by a human
// gesture (a terminal command, the setup wizard) and is never reachable from an MCP tool.
import { requestCalendarAccess } from "../modules/calendar/request-access.js";
import { requestContactsAccess } from "../modules/contacts/native.js";
import { requestPhotosAccess } from "../modules/photos/request-access.js";
import { requestRemindersAccess } from "../modules/reminders/grant.js";

export const GRANTABLE = ["reminders", "calendar", "contacts", "photos"] as const;
export type Grantable = (typeof GRANTABLE)[number];

export interface GrantResult { granted: boolean; status: string; note?: string }
export type Requesters = Record<Grantable, () => Promise<GrantResult>>;

export interface GrantOutcome extends GrantResult {
  app: Grantable;
  /** true when nothing was requested (dry run). */
  dryRun: boolean;
  /** Where to enable the permission by hand, set when it was not granted. */
  fix?: string;
}

export const SETTINGS: Record<Grantable, string> = {
  reminders: "System Settings > Privacy & Security > Reminders",
  calendar: "System Settings > Privacy & Security > Calendars",
  contacts: "System Settings > Privacy & Security > Contacts",
  photos: "System Settings > Privacy & Security > Photos",
};

export const REQUESTERS: Requesters = {
  reminders: async () => {
    const r = await requestRemindersAccess();
    return { granted: r.granted, status: r.status };
  },
  calendar: async () => {
    const status = await requestCalendarAccess();
    return { granted: status === "granted", status };
  },
  contacts: async () => {
    const r = await requestContactsAccess();
    return { granted: r.granted, status: r.status };
  },
  photos: async () => {
    const r = await requestPhotosAccess();
    return { granted: r.granted, status: r.status, ...(r.limited ? { note: "limited: only selected photos are visible" } : {}) };
  },
};

export function isGrantable(app: string | undefined): app is Grantable {
  return (GRANTABLE as readonly string[]).includes(app ?? "");
}

/**
 * Asks macOS for access to one app (this shows the system prompt) and reports the outcome. Throws an Error for an
 * unknown app. With `dryRun` nothing is requested. `requesters` is injectable for tests.
 */
export async function grantApp(app: string, opts: { dryRun?: boolean } = {}, requesters: Requesters = REQUESTERS): Promise<GrantOutcome> {
  if (!isGrantable(app)) throw new Error(`Unknown app "${app}". Apps that need an explicit grant: ${GRANTABLE.join(", ")}.`);
  if (opts.dryRun) return { app, granted: false, status: "not_requested", dryRun: true };
  const r = await requesters[app]();
  return { app, ...r, dryRun: false, ...(r.granted ? {} : { fix: SETTINGS[app] }) };
}
