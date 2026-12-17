// Native backend: Contacts.framework through the Swift helper (`runHelper("contacts.<cmd>", payload)`).
// Usable without the MCP server: `createNativeBackend()` has no dependency on the server or its config.
import { runHelper, type HelperOptions } from "../../lib/helper.js";
import { fetchContactPhoto, setContactPhoto } from "./photo.js";
import type { ContactsBackend, Contact, ContactInput, AuthStatus, SearchCriteria, SearchResult, Group, GroupMembersResult } from "./backend.js";

export const PERMISSION_FIX =
  "Allow Contacts access in System Settings > Privacy & Security > Contacts for the application that launches this server " +
  "(your terminal or MCP client). If it is not listed, run once from that application: apple-mcp-helper contacts.requestAccess </dev/null";

export interface NativeBackendOptions {
  /** Max time for one helper call (default 30000 ms). The helper has its own, shorter deadline. */
  timeoutMs?: number;
}

export function createNativeBackend(options: NativeBackendOptions = {}): ContactsBackend {
  const opts: HelperOptions = { app: "Contacts", permissionFix: PERMISSION_FIX, timeoutMs: options.timeoutMs ?? 30000 };
  const call = <T>(cmd: string, payload: unknown = {}) => runHelper<T>(`contacts.${cmd}`, payload, opts);
  return {
    name: "native",
    authStatus: () => call<AuthStatus>("authStatus"),
    search(criteria: string | SearchCriteria, limit = 25) {
      const c = typeof criteria === "string" ? { query: criteria } : criteria;
      return call<SearchResult>("search", { ...c, limit });
    },
    async get(id) {
      return unwrap(await call<{ contact: Contact }>("get", { id }));
    },
    async create(input: ContactInput) {
      return unwrap(await call<{ contact: Contact }>("create", withFullName(input)));
    },
    async update(id, input) {
      return unwrap(await call<{ contact: Contact }>("update", { ...withFullName(input), id }));
    },
    listGroups: () => call<{ groups: Group[]; count: number }>("listGroups"),
    groupMembers: (groupId, limit = 25) => call<GroupMembersResult>("groupMembers", { groupId, limit }),
    addToGroup: (contactId, groupId) => call("addToGroup", { contactId, groupId }),
    getPhoto: (id, opts) => fetchContactPhoto(call, id, opts),
    setPhoto: (id, path) => setContactPhoto(call, id, path),
  };
}

/** Extract the contact from a helper reply; a dry-run reply ({ dryRun: true, ... }) is passed through untouched. */
function unwrap(r: { contact: Contact }): Contact {
  return (r && "contact" in r ? r.contact : r) as Contact;
}

/** The helper stores split names; a bare `fullName` is split on the last space when no given/family name is set. */
function withFullName(input: ContactInput): ContactInput {
  const { fullName, ...rest } = input;
  if (fullName && rest.givenName === undefined && rest.familyName === undefined) {
    const t = fullName.trim();
    const i = t.lastIndexOf(" ");
    return i < 0 ? { ...rest, givenName: t } : { ...rest, givenName: t.slice(0, i), familyName: t.slice(i + 1) };
  }
  return rest;
}

/**
 * Explicit permission request. This is the ONLY function that can make macOS show the Contacts prompt.
 * It must be wired to a documented CLI gesture and never be called from an MCP tool handler.
 */
export async function requestContactsAccess(): Promise<{ granted: boolean; status: string; backend: string }> {
  return runHelper("contacts.requestAccess", {}, { app: "Contacts", permissionFix: PERMISSION_FIX, timeoutMs: 120000 });
}
