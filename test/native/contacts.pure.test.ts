// Pure TypeScript tests for the Contacts module: no helper, no macOS permission.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { normalizePhone, phonesMatch } from "../../src/native/modules/contacts/phone.js";
import { getBackend, module as contacts } from "../../src/native/modules/contacts/index.js";
import { ConfigSchema } from "../../src/native/config.js";
import { isToolExposed } from "../../src/native/server.js";
import { InvalidInputError } from "../../src/native/lib/errors.js";

const ctx = (config = ConfigSchema.parse({})) => ({ config, appConfig: config.apps.contacts as unknown as Record<string, unknown>, log: () => {} });
const tool = (name: string) => contacts.tools.find((t) => t.name === name)!;

test("normalizePhone keeps digits and a leading plus", () => {
  assert.equal(normalizePhone("+1 (555) 0100"), "+15550100");
  assert.equal(normalizePhone("555-0100"), "5550100");
  assert.equal(normalizePhone(" 07700 900123"), "07700900123");
});

test("phonesMatch tolerates country code, trunk prefix and formatting", () => {
  assert.ok(phonesMatch("555-0100", "+1 (555) 0100"));
  assert.ok(phonesMatch("07700 900123", "+44 7700 900123"));
  assert.ok(!phonesMatch("555-0100", "555-0101"));
  assert.ok(!phonesMatch("012", "0123456"), "fewer than 4 digits never match");
});

test("every contacts tool has four explicit annotations; writes are flagged; nothing deletes", () => {
  const names = contacts.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), [
    "contacts_add_to_group", "contacts_create", "contacts_get", "contacts_get_photo", "contacts_list_group_members",
    "contacts_list_groups", "contacts_search", "contacts_set_photo", "contacts_status", "contacts_update",
  ]);
  for (const t of contacts.tools) {
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
      assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    }
    assert.equal(t.annotations.openWorldHint, false);
    assert.equal(t.write, !t.annotations.readOnlyHint, `${t.name} write flag matches readOnlyHint`);
  }
  for (const n of ["contacts_search", "contacts_get", "contacts_get_photo", "contacts_list_groups", "contacts_list_group_members"]) {
    const a = tool(n).annotations;
    assert.deepEqual([a.readOnlyHint, a.destructiveHint, a.idempotentHint], [true, false, true], n);
  }
  assert.equal(tool("contacts_update").annotations.idempotentHint, true);
  assert.equal(tool("contacts_add_to_group").annotations.idempotentHint, true);
  assert.equal(tool("contacts_create").annotations.destructiveHint, false);
  assert.ok(!names.some((n) => /delete|remove/.test(n)));
});

test("readOnly config hides write tools", () => {
  const ro = ConfigSchema.parse({ readOnly: true });
  const exposed = contacts.tools.filter((t) => isToolExposed(t, ro)).map((t) => t.name).sort();
  assert.deepEqual(exposed, ["contacts_get", "contacts_get_photo", "contacts_list_group_members", "contacts_list_groups", "contacts_search", "contacts_status"]);
});

test("limit defaults to 25 and is capped at 100", () => {
  const search = tool("contacts_search");
  const shape = search.inputSchema as Record<string, { parse(v: unknown): unknown }>;
  assert.equal(shape.limit!.parse(undefined), 25);
  assert.throws(() => shape.limit!.parse(101));
  assert.throws(() => shape.limit!.parse(0));
});

test("search without criteria is rejected before any helper call", async () => {
  await assert.rejects(() => tool("contacts_search").handler({ limit: 25 }, ctx()), InvalidInputError);
  await assert.rejects(() => tool("contacts_search").handler({ phone: "12", limit: 25 }, ctx()), InvalidInputError);
});

test("unknown backend name is rejected; native is the default", () => {
  assert.equal(getBackend({}).name, "native");
  assert.throws(() => getBackend({ backend: "icloud" }), /Unknown contacts backend/);
});

test("dry-run: write tools return the helper request without executing", async () => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  try {
    const r = await tool("contacts_create").handler({ givenName: "Alex", familyName: "Example", phones: [{ label: "mobile", value: "+1 555 0100" }] }, ctx());
    const d = r.structuredContent as { dryRun: boolean; command: string; payload: Record<string, unknown> };
    assert.equal(d.dryRun, true);
    assert.equal(d.command, "contacts.create");
    assert.deepEqual(d.payload.phoneEntries, [{ label: "mobile", value: "+1 555 0100" }]);
    const u = await tool("contacts_update").handler({ id: "x", jobTitle: "" }, ctx());
    assert.equal((u.structuredContent as { command: string }).command, "contacts.update");
    const g = await tool("contacts_add_to_group").handler({ contactId: "a", groupId: "b" }, ctx());
    assert.equal((g.structuredContent as { command: string }).command, "contacts.addToGroup");
  } finally { delete process.env.APPLE_MCP_DRY_RUN; }
});

test("status reports the build fix when the helper binary is missing", async () => {
  const saved = process.env.APPLE_MCP_HELPER;
  process.env.APPLE_MCP_HELPER = "/nonexistent/helper";
  try {
    const s = await contacts.status(ConfigSchema.parse({}));
    // Only meaningful when no packaged/built helper exists in the repo; otherwise the helper is found via fallbacks.
    if (!s.available) assert.match(s.fix ?? "", /build:helper/);
  } finally { if (saved === undefined) delete process.env.APPLE_MCP_HELPER; else process.env.APPLE_MCP_HELPER = saved; }
});
