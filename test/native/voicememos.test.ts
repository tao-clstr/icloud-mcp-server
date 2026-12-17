// Voice Memos tests: synthetic CloudRecordings.db + synthetic MP4/QuickTime files built here. No real data.
import { test, describe, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidInputError } from "../../src/native/lib/errors.js";
import { readTranscript, segmentsToText, segmentsToTimedText, parseTsrpJson } from "../../src/native/modules/voicememos/mp4.js";
import { fold, sanitizeExportName } from "../../src/native/modules/voicememos/store.js";
import { module as vm } from "../../src/native/modules/voicememos/index.js";
import type { AppConfig } from "../../src/native/config.js";

// ---- synthetic MP4 builders -------------------------------------------------------------------------------
const atom = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, "latin1");
  return Buffer.concat([h, body]);
};
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const dataAtom = (payload: Buffer) => atom("data", u32(0), u32(0), payload);

function tsrpJson(words: Array<[string, number, number]>): string {
  const runs: Array<string | number> = [];
  const attributeTable = words.map(([w, s, e], i) => { runs.push(w, i); return { timeRange: [s, e] }; });
  return JSON.stringify({ attributedString: { runs, attributeTable }, locale: { identifier: "fr_FR", current: 1 } });
}

/** QuickTime style: moov/trak/meta{hdlr,keys,ilst} with the key "com.apple.VoiceMemos.tsrp". */
function qtaWithKeys(json: string): Buffer {
  const name = Buffer.from("com.apple.VoiceMemos.tsrp");
  const keys = atom("keys", u32(0), u32(1), atom("mdta", name));
  const item = Buffer.concat([u32(8 + dataAtom(Buffer.from(json)).length), u32(1), dataAtom(Buffer.from(json))]);
  const meta = atom("meta", atom("hdlr", Buffer.alloc(24)), keys, atom("ilst", item));
  return Buffer.concat([atom("ftyp", Buffer.from("qt  ")), atom("mdat", Buffer.alloc(100, 7)), atom("moov", atom("mvhd", Buffer.alloc(100)), atom("trak", atom("tkhd", Buffer.alloc(84)), meta))]);
}

/** Classic layout from the brief: moov/udta/meta(version+flags)/ilst/tsrp. */
function m4aWithUdta(json: string): Buffer {
  const meta = atom("meta", u32(0), atom("hdlr", Buffer.alloc(24)), atom("ilst", atom("tsrp", dataAtom(Buffer.from(json)))));
  return Buffer.concat([atom("ftyp", Buffer.from("M4A ")), atom("moov", atom("mvhd", Buffer.alloc(100)), atom("udta", meta)), atom("mdat", Buffer.alloc(50, 1))]);
}

const plainM4a = (): Buffer => Buffer.concat([atom("ftyp", Buffer.from("M4A ")), atom("moov", atom("mvhd", Buffer.alloc(100))), atom("mdat", Buffer.alloc(10))]);

// ---- fixture ----------------------------------------------------------------------------------------------
let root: string;
let rec: string;
let exportDir: string;
const SEC_2024 = 7.2e8; // Apple seconds (2023-10-27 UTC)

function config(over: Record<string, unknown> = {}): AppConfig {
  return { readOnly: false, maxResponseChars: 60000, apps: { voicememos: { enabled: true, backend: "native", dbPath: join(rec, "CloudRecordings.db"), exportDir, ...over } } } as unknown as AppConfig;
}
async function call(name: string, args: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const tool = vm.tools.find((t) => t.name === name)!;
  const cfg = config(over);
  const parsed = (await import("zod")).z.object(tool.inputSchema).parse(args);
  return tool.handler(parsed, { config: cfg, appConfig: cfg.apps.voicememos as Record<string, unknown>, log() {} });
}
const sc = (r: any) => r.structuredContent as any;

before(() => {
  root = mkdtempSync(join(tmpdir(), "vm-test-"));
  rec = join(root, "Recordings");
  exportDir = join(root, "out");
  mkdirSync(rec);
  const words = (s: string): Array<[string, number, number]> => s.split(" ").map((w, i) => [` ${w}`, i * 0.5, i * 0.5 + 0.4]);
  writeFileSync(join(rec, "a.qta"), qtaWithKeys(tsrpJson(words("Réunion budget avec Éloïse demain matin"))));
  writeFileSync(join(rec, "b.m4a"), m4aWithUdta(tsrpJson(words("idée de recette tarte aux pommes"))));
  writeFileSync(join(rec, "c.m4a"), plainM4a());
  const db = new DatabaseSync(join(rec, "CloudRecordings.db"));
  db.exec(`CREATE TABLE ZFOLDER (Z_PK INTEGER PRIMARY KEY, ZCOUNTOFRECORDINGS INTEGER, ZENCRYPTEDNAME VARCHAR, ZUUID VARCHAR);
    CREATE TABLE ZCLOUDRECORDING (Z_PK INTEGER PRIMARY KEY, ZFOLDER INTEGER, ZDATE TIMESTAMP, ZDURATION FLOAT, ZEVICTIONDATE TIMESTAMP, ZLOCALDURATION FLOAT,
      ZCUSTOMLABEL VARCHAR, ZENCRYPTEDTITLE VARCHAR, ZPATH VARCHAR, ZUNIQUEID VARCHAR);
    INSERT INTO ZFOLDER VALUES (1, 2, 'Work', 'f1');
    INSERT INTO ZCLOUDRECORDING VALUES (1, 1, ${SEC_2024}, 12.5, NULL, 12.5, 'Point équipe', NULL, 'a.qta', 'ID-A');
    INSERT INTO ZCLOUDRECORDING VALUES (2, NULL, ${SEC_2024 + 86400 * 10}, 30, NULL, 30, 'Cuisine', NULL, 'b.m4a', 'ID-B');
    INSERT INTO ZCLOUDRECORDING VALUES (3, NULL, ${SEC_2024 + 86400 * 20}, 5, NULL, 5, NULL, NULL, 'c.m4a', 'ID-C');
    INSERT INTO ZCLOUDRECORDING VALUES (4, NULL, ${SEC_2024 + 86400 * 30}, 60, 1, 0, 'Dans iCloud', NULL, 'gone.m4a', 'ID-D');
    INSERT INTO ZCLOUDRECORDING VALUES (5, NULL, ${SEC_2024 + 86400 * 40}, 8, NULL, 8, 'Sans fichier', NULL, NULL, 'ID-E');`);
  db.close();
});
after(() => rmSync(root, { recursive: true, force: true }));

// ---- parser -----------------------------------------------------------------------------------------------
describe("voicememos: mp4 parser", () => {
  test("reads the transcript from the keys/ilst layout (.qta) and the udta/tsrp layout (.m4a)", () => {
    const a = readTranscript(join(rec, "a.qta"));
    assert.equal(a.status, "found");
    if (a.status === "found") {
      assert.equal(segmentsToText(a.segments), "Réunion budget avec Éloïse demain matin");
      assert.equal(a.locale, "fr_FR");
      assert.equal(a.segments[1]!.start, 0.5);
    }
    const b = readTranscript(join(rec, "b.m4a"));
    assert.equal(b.status, "found");
    if (b.status === "found") assert.equal(segmentsToText(b.segments), "idée de recette tarte aux pommes");
  });

  test("a file without tsrp is absent; garbage is unsupported; broken JSON is unsupported", () => {
    assert.equal(readTranscript(join(rec, "c.m4a")).status, "absent");
    writeFileSync(join(root, "junk.m4a"), Buffer.from("not an mp4 file at all"));
    assert.equal(readTranscript(join(root, "junk.m4a")).status, "unsupported");
    writeFileSync(join(root, "bad.m4a"), m4aWithUdta("{not json"));
    const r = readTranscript(join(root, "bad.m4a"));
    assert.equal(r.status, "unsupported");
  });

  test("a truncated atom does not throw", () => {
    const buf = m4aWithUdta(tsrpJson([[" x", 0, 1]]));
    writeFileSync(join(root, "cut.m4a"), buf.subarray(0, 60));
    assert.doesNotThrow(() => readTranscript(join(root, "cut.m4a")));
  });

  test("timed text groups words into lines on pauses", () => {
    const { segments } = parseTsrpJson(tsrpJson([[" un", 0, 0.5], [" deux", 0.5, 1], [" trois", 5, 5.5], [" quatre", 5.5, 6]]));
    assert.equal(segmentsToTimedText(segments), "[00:00] un deux\n[00:05] trois quatre");
  });

  test("parseTsrpJson accepts the plain-string attributedString (no recognised speech)", () => {
    assert.deepEqual(parseTsrpJson(JSON.stringify({ attributedString: "", locale: { identifier: "fr_FR" } })).segments, []);
  });

  test("parseTsrpJson accepts the inline [text, {timeRange}] variant", () => {
    const r = parseTsrpJson(JSON.stringify({ attributedString: [" bon", { timeRange: [1, 2] }, "jour", { timeRange: [2, 3] }] }));
    assert.equal(segmentsToText(r.segments), "bonjour");
    assert.equal(r.segments[1]!.start, 2);
  });

  test("parseTsrpJson rejects an unknown shape", () => {
    assert.throws(() => parseTsrpJson(JSON.stringify({ foo: 1 })));
  });
});

describe("voicememos: helpers", () => {
  test("fold removes accents and case, keeping an index map", () => {
    const f = fold("Éloïse ÇA");
    assert.equal(f.folded, "eloise ca");
    assert.equal(f.map.length, f.folded.length);
  });
  test("sanitizeExportName accepts plain names and refuses paths", () => {
    assert.equal(sanitizeExportName("note.m4a"), "note");
    for (const bad of ["../x", "a/b", "/etc/x", ".hidden", "", "a\\b", "~x"]) assert.throws(() => sanitizeExportName(bad), InvalidInputError, bad);
  });
});

// ---- tools ------------------------------------------------------------------------------------------------
describe("voicememos: tools", () => {
  test("tool list and annotations", () => {
    assert.deepEqual(vm.tools.map((t) => t.name).sort(), ["voicememos_export", "voicememos_get_transcript", "voicememos_list", "voicememos_search", "voicememos_status"]);
    for (const t of vm.tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    const exp = vm.tools.find((t) => t.name === "voicememos_export")!;
    assert.equal(exp.write, false);
    assert.equal(exp.annotations.readOnlyHint, false);
    for (const n of ["voicememos_list", "voicememos_search", "voicememos_get_transcript"]) assert.equal(vm.tools.find((t) => t.name === n)!.annotations.readOnlyHint, true);
  });

  test("status is passive and reports granted", async () => {
    const s = await vm.status(config());
    assert.equal(s.available, true);
    assert.equal(s.permission, "granted");
    assert.match(s.detail, /5 memo/);
  });

  test("status reports a missing database without throwing", async () => {
    const s = await vm.status(config({ dbPath: join(root, "nope", "CloudRecordings.db") }));
    assert.equal(s.available, false);
  });

  test("list: newest first, flags, folder, pagination", async () => {
    const r = sc(await call("voicememos_list", { limit: 2 }));
    assert.equal(r.total, 5);
    assert.equal(r.items.length, 2);
    assert.equal(r.hasMore, true);
    assert.equal(r.items[0].id, "ID-E");
    const all = sc(await call("voicememos_list", {}));
    const byId = Object.fromEntries(all.items.map((m: any) => [m.id, m]));
    assert.equal(byId["ID-A"].title, "Point équipe");
    assert.equal(byId["ID-A"].folder, "Work");
    assert.equal(byId["ID-A"].hasTranscript, true);
    assert.equal(byId["ID-A"].durationSeconds, 12.5);
    assert.equal(byId["ID-A"].sizeBytes, statSync(join(rec, "a.qta")).size);
    assert.equal(byId["ID-C"].hasTranscript, false);
    assert.equal(byId["ID-C"].title, "c");
    assert.equal(byId["ID-D"].fileAvailable, false);
    assert.equal(byId["ID-D"].sizeBytes, null);
    assert.equal(byId["ID-E"].fileAvailable, false);
    const page2 = sc(await call("voicememos_list", { limit: 2, offset: 4 }));
    assert.equal(page2.items.length, 1);
    assert.equal(page2.hasMore, false);
  });

  test("list: date filter", async () => {
    const day = (n: number) => new Date((SEC_2024 + 978307200 + 86400 * n) * 1000).toISOString().slice(0, 10);
    const r = sc(await call("voicememos_list", { since: day(10), until: day(20) }));
    assert.deepEqual(r.items.map((m: any) => m.id).sort(), ["ID-B", "ID-C"]);
    await assert.rejects(call("voicememos_list", { since: "garbage" }), InvalidInputError);
  });

  test("search: accent/case insensitive over transcript and title, all words must match", async () => {
    const t = sc(await call("voicememos_search", { query: "ELOISE budget" }));
    assert.deepEqual(t.items.map((m: any) => m.id), ["ID-A"]);
    assert.deepEqual(t.items[0].matchedIn, ["transcript"]);
    assert.match(t.items[0].snippet, /Éloïse/);
    const title = sc(await call("voicememos_search", { query: "equipe" }));
    assert.deepEqual(title.items.map((m: any) => m.id), ["ID-A"]);
    assert.deepEqual(title.items[0].matchedIn, ["title"]);
    const mixed = sc(await call("voicememos_search", { query: "cuisine pommes" }));
    assert.deepEqual(mixed.items.map((m: any) => m.id), ["ID-B"]);
    assert.equal(sc(await call("voicememos_search", { query: "introuvable" })).total, 0);
    assert.equal(sc(await call("voicememos_search", { query: "pommes", scope: "title" })).total, 0);
    assert.equal(sc(await call("voicememos_search", { query: "cuisine", scope: "transcript" })).total, 0);
  });

  test("get_transcript: text, timestamps, truncation, and honest absence", async () => {
    const plain = sc(await call("voicememos_get_transcript", { id: "ID-A" }));
    assert.equal(plain.hasTranscript, true);
    assert.equal(plain.text, "Réunion budget avec Éloïse demain matin");
    assert.equal(plain.truncated, false);
    const timed = sc(await call("voicememos_get_transcript", { id: "ID-A", withTimestamps: true }));
    assert.match(timed.text, /^\[00:00\] Réunion/);
    const cut = sc(await call("voicememos_get_transcript", { id: "ID-A", maxChars: 100 }));
    assert.equal(cut.truncated, false);
    const long = join(rec, "long.m4a");
    writeFileSync(long, m4aWithUdta(tsrpJson(Array.from({ length: 200 }, (_, i): [string, number, number] => [` mot${i}`, i, i + 0.5]))));
    const db = new DatabaseSync(join(rec, "CloudRecordings.db"));
    db.exec(`INSERT INTO ZCLOUDRECORDING VALUES (9, NULL, ${SEC_2024 + 1}, 1, NULL, 1, 'Long', NULL, 'long.m4a', 'ID-L')`);
    db.close();
    const trunc = sc(await call("voicememos_get_transcript", { id: "ID-L", maxChars: 100 }));
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.text.length, 100);
    assert.ok(trunc.totalChars > 100);
    const none = sc(await call("voicememos_get_transcript", { id: "ID-C" }));
    assert.equal(none.hasTranscript, false);
    assert.match(none.reason, /no tsrp/);
    assert.equal(sc(await call("voicememos_get_transcript", { id: "ID-D" })).hasTranscript, false);
    await assert.rejects(call("voicememos_get_transcript", { id: "ID-NOPE" }), /No voice memo/);
  });

  test("export copies the audio, never overwrites, and refuses paths", async () => {
    const r = sc(await call("voicememos_export", { id: "ID-B", fileName: "recette" }));
    assert.equal(r.path, join(exportDir, "recette.m4a"));
    assert.deepEqual(readFileSync(r.path), readFileSync(join(rec, "b.m4a")));
    const again = sc(await call("voicememos_export", { id: "ID-B", fileName: "recette" }));
    assert.equal(again.path, join(exportDir, "recette-2.m4a"));
    const dflt = sc(await call("voicememos_export", { id: "ID-A" }));
    assert.match(dflt.path, /Point _quipe-|Point équipe-/);
    assert.ok(dflt.path.endsWith(".qta"));
    assert.equal(readdirSync(exportDir).length, 3);
    await assert.rejects(call("voicememos_export", { id: "ID-B", fileName: "../evil" }), InvalidInputError);
    await assert.rejects(call("voicememos_export", { id: "ID-D" }), /not on this Mac/);
    await assert.rejects(call("voicememos_export", { id: "ID-E" }), /no audio file/);
    // The source memo is untouched.
    assert.equal(statSync(join(rec, "b.m4a")).size, readFileSync(join(rec, "b.m4a")).length);
  });

  test("export without exportDir uses a private (0700) temp folder", async () => {
    const r = sc(await call("voicememos_export", { id: "ID-C", fileName: `vmtest-${process.pid}` }, { exportDir: undefined }));
    const dir = join(r.path, "..");
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    rmSync(r.path);
  });
});
