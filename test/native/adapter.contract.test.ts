// The adapter against the consumer's contract: compile-time conformance (checked by `npm run lint`), the public API
// surface, name collisions, and repository hygiene of the adapter sources.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigSchema } from "../../src/native/config.js";
import {
  CONSUMER_TOOL_NAMES, NATIVE_ONLY_APPS, UserError, createAppleNativeBackend, getNativeToolDefs, nativeToolNameCollisions, registerNativeTools,
} from "../../src/native/adapter/index.js";
import type { Backend as HostBackend } from "../../src/types.js";
import type { Backend, CalendarService, ContactsService, MailService, RemindersService } from "../../src/native/adapter/icloud-contract.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Compile-time conformance: this assignment is the test (`tsc --noEmit -p tsconfig.test.json`).
const native = createAppleNativeBackend();
export const conforms: Pick<Backend, "mail" | "calendar" | "contacts" | "reminders"> = native;
export const parts: [MailService, CalendarService, ContactsService, RemindersService] = [native.mail, native.calendar, native.contacts, native.reminders];
// The whole consumer Backend is satisfied as well (extra members are fine).
export const full: Backend = native;
// `verify` has the contract's signature too.
export const verify: Backend["verify"] = native.verify;

test("the native backend exposes the contract services, the native-only apps, status and verify", () => {
  for (const k of ["mail", "calendar", "contacts", "reminders", "notes", "messages", "photos", "music"] as const) assert.equal(typeof native[k], "object", k);
  assert.equal(typeof native.status, "function");
  assert.equal(typeof native.verify, "function");
  for (const m of ["listFolders", "search", "read", "setSeen", "move", "createDraft", "send"] as const) assert.equal(typeof native.mail[m], "function", `mail.${m}`);
  for (const m of ["listCalendars", "listEvents", "createEvent", "updateEvent", "deleteEvent"] as const) assert.equal(typeof native.calendar[m], "function", `calendar.${m}`);
  for (const m of ["search", "get", "create", "update"] as const) assert.equal(typeof native.contacts[m], "function", `contacts.${m}`);
  for (const m of ["listLists", "list", "get", "create", "update", "complete", "delete"] as const) assert.equal(typeof native.reminders[m], "function", `reminders.${m}`);
});

test("the contract's UserError is a plain Error subclass named UserError", () => {
  const e = new UserError("x");
  assert.ok(e instanceof Error);
  assert.equal(e.name, "UserError");
});

test("the consumer's own UserError class can be injected", async () => {
  class OtherUserError extends Error {}
  const b = createAppleNativeBackend({ readOnly: true }, { UserError: OtherUserError });
  await assert.rejects(() => b.reminders.create({ title: "x" }), (e: unknown) => e instanceof OtherUserError && /Read-only/.test((e as Error).message));
});

test("an invalid configuration is rejected at construction", () => {
  assert.throws(() => createAppleNativeBackend({ maxResponseChars: -1 }));
});

test("tool names: generic ones collide with the consumer's, the native-only apps do not", () => {
  const collisions = nativeToolNameCollisions({});
  for (const n of ["mail_search", "mail_read", "calendar_list_events", "contacts_search", "reminders_list"]) assert.ok(collisions.includes(n), n);
  assert.ok(collisions.every((n) => CONSUMER_TOOL_NAMES.includes(n)));
  assert.deepEqual(nativeToolNameCollisions({}, CONSUMER_TOOL_NAMES, { apps: NATIVE_ONLY_APPS }), []);
  // a prefix removes every collision too
  assert.deepEqual(nativeToolNameCollisions({}, CONSUMER_TOOL_NAMES, { namePrefix: "apple_" }), []);
});

test("getNativeToolDefs honours readOnly, enabled apps and send gates", () => {
  const names = (c: Parameters<typeof getNativeToolDefs>[0]) => getNativeToolDefs(c).map((t) => t.name);
  const all = names({});
  assert.ok(all.includes("notes_create") && all.includes("music_play") && all.includes("reminders_create"));
  assert.ok(!all.includes("mail_send") && !all.includes("messages_send"), "send tools are off by default");
  const sending = names({ apps: ConfigSchema.parse({ apps: { mail: { allowSend: true }, messages: { allowSend: true } } }).apps });
  assert.ok(sending.includes("mail_send") && sending.includes("messages_send"));
  const ro = names({ readOnly: true, apps: ConfigSchema.parse({ apps: { mail: { allowSend: true }, messages: { allowSend: true } } }).apps });
  for (const n of ["notes_create", "reminders_delete", "calendar_create_event", "contacts_update", "mail_move", "mail_send", "messages_send", "music_play"]) assert.ok(!ro.includes(n), `${n} hidden in readOnly`);
  assert.ok(ro.includes("notes_search") && ro.includes("calendar_list_events"));
  const off = names({ apps: ConfigSchema.parse({ apps: { notes: { enabled: false } } }).apps });
  assert.ok(!off.some((n) => n.startsWith("notes_")));
});

test("registerNativeTools registers on an existing McpServer; a duplicate name fails loudly", () => {
  const server = new McpServer({ name: "host", version: "0.0.0" });
  server.registerTool("mail_search", { inputSchema: { q: z.string() } }, async () => ({ content: [] }));
  assert.throws(() => registerNativeTools(server, {}), /already registered/i);
  const fresh = new McpServer({ name: "host", version: "0.0.0" });
  const names = registerNativeTools(fresh, {}, { apps: NATIVE_ONLY_APPS });
  assert.ok(names.includes("notes_search") && names.includes("messages_list_chats") && names.includes("photos_search") && names.includes("music_now_playing"));
  assert.ok(names.every((n) => /^(notes|messages|photos|music|files|safari|voicememos|shortcuts|books|podcasts|iwork|maps)_/.test(n)));
});

test("the contract mirror has the header and imports nothing; adapter sources are free of local paths", () => {
  const dir = join(root, "src", "native", "adapter");
  const contract = readFileSync(join(dir, "icloud-contract.ts"), "utf8");
  assert.match(contract.split("\n")[0]!, /mirrors the consumer's contract; keep in sync/i);
  assert.ok(!/^\s*import\s/m.test(contract), "icloud-contract.ts has no imports");
  const banned = [new RegExp(["/Us", "ers/"].join("")), new RegExp(["Brain", "OS"].join(""), "i")];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const re of banned) assert.ok(!re.test(text), `${f} matches ${re}`);
  }
});

test("the native backend satisfies this package's own Backend contract (checked by tsc)", () => {
  const b: HostBackend = createAppleNativeBackend({});
  assert.equal(typeof b.verify, "function");
});
