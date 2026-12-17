// Tests against the compiled Swift helper running its synthetic in-memory backend (APPLE_MCP_HELPER_FAKE=1).
// Skipped when no helper binary is available (CI without Swift). Never touches real contacts or any permission.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHelperPath } from "../../src/native/lib/helper.js";
import { createNativeBackend } from "../../src/native/modules/contacts/native.js";
import { normalizePhone } from "../../src/native/modules/contacts/phone.js";
import { PermissionNeededError, InvalidInputError, NotFoundError } from "../../src/native/lib/errors.js";

const have = resolveHelperPath() !== null;
const skip = have ? false : "no helper binary (set APPLE_MCP_HELPER or run npm run build:helper)";
let dir = "";
const saved: Record<string, string | undefined> = {};
const KEYS = ["APPLE_MCP_HELPER_FAKE", "APPLE_MCP_HELPER_FAKE_STATE", "APPLE_MCP_HELPER_FAKE_AUTH", "APPLE_MCP_HELPER_FAKE_DELAY_MS", "APPLE_MCP_HELPER_CONTACTS_TIMEOUT_MS"];

before(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  dir = mkdtempSync(join(tmpdir(), "apple-mcp-contacts-"));
  process.env.APPLE_MCP_HELPER_FAKE = "1";
  process.env.APPLE_MCP_HELPER_FAKE_STATE = join(dir, "state.json");
});
after(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});

const backend = createNativeBackend({ timeoutMs: 15000 });

test("authStatus is passive and reports the fake backend", { skip }, async () => {
  const a = await backend.authStatus();
  assert.deepEqual(a, { authorized: true, backend: "fake", status: "authorized" });
});

test("search by name, accent-insensitive, with account info", { skip }, async () => {
  const r = await backend.search({ name: "taylor test" });
  assert.equal(r.total, 1);
  const c = r.contacts[0]!;
  assert.equal(c.fullName, "Taylor Tést");
  assert.equal(c.container?.name, "iCloud");
  assert.equal(c.emails.length, 3, "all emails are returned, not just the first");
  assert.equal(c.phones.length, 3);
});

test("duplicates: both records are returned with their own account", { skip }, async () => {
  const r = await backend.search({ name: "Alex Example" });
  assert.equal(r.total, 2);
  assert.deepEqual(r.contacts.map((c) => c.container?.type).sort(), ["cardDAV", "local"]);
  assert.notEqual(r.contacts[0]!.id, r.contacts[1]!.id);
});

test("search by phone ignores formatting and country code", { skip }, async () => {
  for (const q of ["555-0100", "+15550100", "(555) 0100", "1 555 0100"]) {
    const r = await backend.search({ phone: q });
    assert.equal(r.total, 2, q);
  }
  const uk = await backend.search({ phone: "07700 900123" });
  assert.equal(uk.contacts[0]?.givenName, "Taylor");
  const free = await backend.search("555 0102");
  assert.equal(free.contacts[0]?.givenName, "Sam");
  assert.equal(r0(await backend.search({ phone: "555-9999" })), 0);
});
function r0(r: { total: number }) { return r.total; }

test("search by email and organization, including contacts without email", { skip }, async () => {
  assert.equal((await backend.search({ email: "jordan@acme" })).contacts[0]?.givenName, "Jordan");
  assert.equal((await backend.search({ organization: "example" })).total, 3);
  const noEmail = await backend.search({ name: "Sam" });
  assert.deepEqual(noEmail.contacts[0]?.emails, []);
});

test("limit truncates and reports the total", { skip }, async () => {
  const r = await backend.search("e", 2);
  assert.equal(r.count, 2);
  assert.ok(r.total > 2);
  assert.equal(r.truncated, true);
});

test("get returns every useful field", { skip }, async () => {
  const c = await backend.get("fake-contact-001");
  assert.equal(c.uid, c.id);
  assert.equal(c.org, "Example Corp");
  assert.equal(c.jobTitle, "Engineer");
  assert.deepEqual(c.phoneEntries?.map((p) => [p.label, p.normalized]), [["mobile", "+15550100"], ["work", "5550101"]]);
  assert.deepEqual(c.emailEntries?.map((e) => e.label), ["work", "home"]);
  assert.match(c.addresses?.[0] ?? "", /Sampletown/);
  assert.equal(c.urls?.[0]?.label, "homepage");
  assert.equal(c.socialProfiles?.[0]?.service, "Mastodon");
  assert.equal(c.birthday, "1990-04-12");
  assert.equal(c.hasPhoto, true);
  assert.equal(c.notesAvailable, false);
  assert.equal(c.note, undefined);
  assert.equal((await backend.get("fake-contact-003")).birthday, "--07-04");
  assert.equal((await backend.get("fake-contact-003")).hasPhoto, false);
  assert.equal((await backend.get("fake-contact-001")).phoneEntries?.[0]?.normalized, normalizePhone("+1 555 0100"));
});

test("get on an unknown id is not_found", { skip }, async () => {
  await assert.rejects(() => backend.get("nope"), NotFoundError);
});

test("groups and members", { skip }, async () => {
  const { groups } = await backend.listGroups();
  assert.deepEqual(groups.map((g) => [g.name, g.memberCount]), [["Colleagues", 2], ["Family", 2], ["Local Group", 1]]);
  const m = await backend.groupMembers("fake-group-family");
  assert.deepEqual(m.contacts.map((c) => c.givenName), ["Alex", "Sam"]);
  await assert.rejects(() => backend.groupMembers("nope"), NotFoundError);
});

test("create, update (idempotent), add to group, all persisted across helper runs", { skip }, async () => {
  const created = await backend.create({
    givenName: "Riley", familyName: "Created", org: "Synthetic Inc",
    phoneEntries: [{ label: "Mobile", value: "+1 555 0199" }], emails: ["riley@example.com"], birthday: "2000-02-29",
    addressEntries: [{ label: "home", street: "3 Test Lane", city: "Faketon" }],
  });
  assert.match(created.id, /^fake-contact-/);
  assert.equal(created.phoneEntries?.[0]?.label, "mobile", "known labels are canonicalised");
  assert.equal(created.container?.name, "iCloud");

  const patch = { jobTitle: "Tester", phoneEntries: [{ label: "work", value: "555 0198" }] };
  const u1 = await backend.update(created.id, patch);
  const u2 = await backend.update(created.id, patch);
  assert.deepEqual(u2, u1, "same update twice gives the same contact");
  assert.equal(u1.jobTitle, "Tester");
  assert.deepEqual(u1.phones, ["555 0198"], "lists are replaced");
  assert.equal(u1.org, "Synthetic Inc", "omitted fields unchanged");
  const cleared = await backend.update(created.id, { org: "", birthday: "" });
  assert.equal(cleared.org, undefined);
  assert.equal(cleared.birthday, undefined);

  assert.equal((await backend.search({ phone: "555-0198" })).contacts[0]?.id, created.id, "visible to a later search");

  const a1 = await backend.addToGroup(created.id, "fake-group-colleagues");
  assert.equal(a1.added, true);
  const a2 = await backend.addToGroup(created.id, "fake-group-colleagues");
  assert.deepEqual([a2.added, a2.alreadyMember], [false, true]);
  assert.equal((await backend.groupMembers("fake-group-colleagues")).total, 3);
  await assert.rejects(() => backend.addToGroup(created.id, "fake-group-local"), InvalidInputError, "cross-account membership is refused");
});

test("create validates input; notes are rejected", { skip }, async () => {
  await assert.rejects(() => backend.create({ jobTitle: "Nobody" }), InvalidInputError);
  await assert.rejects(() => backend.create({ givenName: "X", birthday: "31/12/2000" }), InvalidInputError);
  await assert.rejects(() => backend.create({ givenName: "X", note: "secret" }), /entitlement/);
});

test("fullName is split into given and family name on create", { skip }, async () => {
  const c = await backend.create({ fullName: "Morgan Q Sample" });
  assert.equal(c.givenName, "Morgan Q");
  assert.equal(c.familyName, "Sample");
});

test("denied authorization maps to PermissionNeededError with the Settings instruction", { skip }, async () => {
  process.env.APPLE_MCP_HELPER_FAKE_AUTH = "denied";
  try {
    await assert.rejects(() => backend.search("alex"), (e: unknown) => e instanceof PermissionNeededError && /System Settings > Privacy & Security > Contacts/.test(e.instruction));
    assert.equal((await backend.authStatus()).status, "denied");
  } finally { delete process.env.APPLE_MCP_HELPER_FAKE_AUTH; }
});

test("the helper enforces its own deadline", { skip }, async () => {
  process.env.APPLE_MCP_HELPER_FAKE_DELAY_MS = "3000";
  process.env.APPLE_MCP_HELPER_CONTACTS_TIMEOUT_MS = "300";
  try {
    await assert.rejects(() => backend.listGroups(), /timed out after 300 ms/);
  } finally { delete process.env.APPLE_MCP_HELPER_FAKE_DELAY_MS; delete process.env.APPLE_MCP_HELPER_CONTACTS_TIMEOUT_MS; }
});

test("the TS timeout kills a stuck helper", { skip }, async () => {
  process.env.APPLE_MCP_HELPER_FAKE_DELAY_MS = "5000";
  try {
    await assert.rejects(() => createNativeBackend({ timeoutMs: 300 }).listGroups(), /timed out after 300 ms/);
  } finally { delete process.env.APPLE_MCP_HELPER_FAKE_DELAY_MS; }
});
