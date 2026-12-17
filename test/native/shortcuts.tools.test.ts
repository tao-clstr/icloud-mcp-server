// Shortcuts module against a fake `shortcuts` binary (a shell script). No real shortcut is ever run.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema, type AppConfig } from "../../src/native/config.js";
import { createShortcutsModule } from "../../src/native/modules/shortcuts/index.js";
import type { AppModule } from "../../src/native/modules/types.js";

const A = "11111111-1111-1111-1111-111111111111"; // Echo Upper
const B = "22222222-2222-2222-2222-222222222222"; // Sleeper
const C = "33333333-3333-3333-3333-333333333333"; // Failing
const D = "44444444-4444-4444-4444-444444444444"; // Binary
const E = "55555555-5555-5555-5555-555555555555"; // Big text
const F = "66666666-6666-6666-6666-666666666666"; // Dup 1
const G = "77777777-7777-7777-7777-777777777777"; // Dup 2
const FOLD = "99999999-9999-9999-9999-999999999999";

const SCRIPT = `#!/bin/sh
echo "$@" >> "$FAKE_LOG"
case "$1" in
list)
  case "$*" in
  *--folders*) echo "Work ($FOLD)" ;;
  *--folder-name*) echo "Echo Upper ($A)" ;;
  *) printf 'Echo Upper (${A})\\nSleeper (${B})\\nFailing (${C})\\nBinary (${D})\\nBig (${E})\\nTwin (${F})\\nTwin (${G})\\n' ;;
  esac ;;
run)
  id="$2"; shift 2; inp=""; out=""
  while [ $# -gt 0 ]; do case "$1" in --input-path) inp="$2"; shift 2;; --output-path) out="$2"; shift 2;; *) shift;; esac; done
  case "$id" in
  ${A}) tr a-z A-Z < "$inp" > "$out" ;;
  ${B}) exec sleep 30 ;;
  ${C}) echo "boom" >&2; exit 3 ;;
  ${D}) printf 'ab\\000cd' > "$out" ;;
  ${E}) head -c 5000 /dev/zero | tr '\\000' 'x' > "$out" ;;
  *) echo "stdout-only" ;;
  esac ;;
esac
`;

let dir: string, cli: string, log: string, tmpRoot: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "sc-test-"));
  cli = join(dir, "shortcuts"); log = join(dir, "log"); tmpRoot = join(dir, "work");
  writeFileSync(cli, SCRIPT.replace("$FAKE_LOG", log).replace("$FAKE_LOG", log).replace(/\$FOLD/g, FOLD).replace(/\$A\b/g, A));
  chmodSync(cli, 0o755); writeFileSync(log, "");
});
after(() => rmSync(dir, { recursive: true, force: true }));

function mod(): AppModule { return createShortcutsModule({ cli, tmpRoot }); }
function cfg(sc: Record<string, unknown> = {}, readOnly = false): AppConfig { return ConfigSchema.parse({ readOnly, apps: { shortcuts: sc } }); }
async function call(m: AppModule, name: string, args: Record<string, unknown>, config: AppConfig) {
  const t = m.tools.find((x) => x.name === name)!;
  return t.handler(z.object(t.inputSchema).parse(args), { config, appConfig: config.apps.shortcuts as unknown as Record<string, unknown>, log: () => {} });
}
const sd = (r: { structuredContent?: unknown }) => r.structuredContent as any;
const ran = () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("run "));
const ON = { allowRun: true };

test("list: names, ids, folder, filter and pagination", async () => {
  const m = mod();
  const r = sd(await call(m, "shortcuts_list", {}, cfg()));
  assert.equal(r.total, 7);
  assert.equal(r.shortcuts[0].name, "Echo Upper"); assert.equal(r.shortcuts[0].id, A); assert.equal(r.shortcuts[0].folder, "Work");
  assert.equal(r.shortcuts[1].folder, null);
  const f = sd(await call(m, "shortcuts_list", { query: "twin" }, cfg()));
  assert.equal(f.total, 2);
  const p = sd(await call(m, "shortcuts_list", { limit: 3, offset: 0 }, cfg()));
  assert.equal(p.count, 3); assert.equal(p.hasMore, true);
  const p2 = sd(await call(m, "shortcuts_list", { limit: 3, offset: 6 }, cfg()));
  assert.equal(p2.count, 1); assert.equal(p2.hasMore, false);
  const w = sd(await call(m, "shortcuts_list", { folder: "work" }, cfg()));
  assert.equal(w.total, 1);
});

test("list_folders: name, id, count", async () => {
  const r = sd(await call(mod(), "shortcuts_list_folders", {}, cfg()));
  assert.deepEqual(r.folders, [{ name: "Work", id: FOLD, shortcutCount: 1 }]);
});

test("annotations, write flag and enabledWhen", () => {
  const m = mod();
  const get = (n: string) => m.tools.find((t) => t.name === n)!;
  for (const n of ["shortcuts_list", "shortcuts_list_folders"]) {
    assert.deepEqual(get(n).annotations, { title: get(n).annotations.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.equal(get(n).write, false);
  }
  const run = get("shortcuts_run");
  assert.deepEqual(run.annotations, { title: "Run a shortcut", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.equal(run.write, true);
  assert.equal(run.enabledWhen!(cfg()), false);
  assert.equal(run.enabledWhen!(cfg({ allowRun: true })), true);
  assert.match(run.description, /ask the user/i); assert.match(run.description, /HomeKit|home/i); assert.match(run.description, /Health/); assert.match(run.description, /window|prompt/i); assert.match(run.description, /read-only mode/i);
});

test("read-only mode: shortcuts_run is a write tool (hidden by the server)", () => {
  const writeTools = mod().tools.filter((t) => t.write).map((t) => t.name);
  assert.deepEqual(writeTools, ["shortcuts_run"]);
  assert.equal(cfg({ allowRun: true }, true).readOnly, true);
});

test("refused without allowRun, nothing executed", async () => {
  const before = ran().length;
  const r = await call(mod(), "shortcuts_run", { shortcut: "Echo Upper", confirm: true, input: "x" }, cfg());
  assert.equal(r.isError, true); assert.equal(sd(r).error, "run_disabled");
  assert.equal(ran().length, before);
});

test("refused without confirm=true, nothing executed", async () => {
  const before = ran().length;
  const r = await call(mod(), "shortcuts_run", { shortcut: "Echo Upper", confirm: false, input: "x" }, cfg(ON));
  assert.equal(sd(r).error, "confirmation_required");
  assert.equal(ran().length, before);
});

test("allow-list: refused outside, accepted inside (case-insensitive, also via id)", async () => {
  const c = cfg({ allowRun: true, allowed: ["echo upper"] });
  const before = ran().length;
  const no = await call(mod(), "shortcuts_run", { shortcut: "Failing", confirm: true }, c);
  assert.equal(sd(no).error, "not_allowed"); assert.equal(ran().length, before);
  const byId = await call(mod(), "shortcuts_run", { shortcut: C, confirm: true }, c);
  assert.equal(sd(byId).error, "not_allowed");
  const yes = sd(await call(mod(), "shortcuts_run", { shortcut: "ECHO UPPER", confirm: true, input: "ok" }, c));
  assert.equal(yes.text, "OK");
});

test("run with text input returns text output, uses the id, cleans its temp dir", async () => {
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: "Echo Upper", confirm: true, input: "hello" }, cfg(ON)));
  assert.equal(r.output, "text"); assert.equal(r.text, "HELLO"); assert.equal(r.truncated, false);
  assert.match(ran().at(-1)!, new RegExp(`^run ${A} --input-path .*/input.txt --output-path .*/out/output$`));
});

test("run with an absolute input file", async () => {
  const f = join(dir, "in.txt"); writeFileSync(f, "from file");
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: A, confirm: true, inputPath: f }, cfg(ON))).text, "FROM FILE");
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: A, confirm: true, inputPath: join(dir, "nope") }, cfg(ON))).error, "invalid_input");
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: A, confirm: true, inputPath: "rel.txt" }, cfg(ON))).error, "invalid_input");
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: A, confirm: true, inputPath: f, input: "x" }, cfg(ON))).error, "invalid_input");
});

test("text output is bounded by maxChars and flagged", async () => {
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: "Big", confirm: true, maxChars: 100 }, cfg(ON)));
  assert.equal(r.text.length, 100); assert.equal(r.truncated, true); assert.equal(r.size, 5000);
});

test("file output: path, type, size, in a private 0700 directory", async () => {
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: "Echo Upper", confirm: true, input: "data", output: "file", outputType: "public.plain-text" }, cfg(ON)));
  assert.equal(r.output, "file"); assert.equal(r.size, 4); assert.equal(r.type, "public.plain-text");
  assert.ok(existsSync(r.path)); assert.equal(readFileSync(r.path, "utf8"), "DATA");
  assert.equal(statSync(r.directory).mode & 0o777, 0o700);
  assert.match(ran().at(-1)!, /--output-type public\.plain-text/);
  rmSync(r.directory, { recursive: true, force: true });
});

test("binary output is kept as a file even in text mode", async () => {
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: "Binary", confirm: true }, cfg(ON)));
  assert.equal(r.output, "file"); assert.equal(r.size, 5); assert.ok(existsSync(r.path));
  rmSync(r.directory, { recursive: true, force: true });
});

test("stdout is used when no output file is produced", async () => {
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: "Twin", confirm: true }, cfg(ON))).error, "ambiguous");
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: F, confirm: true }, cfg(ON)));
  assert.equal(r.text.trim(), "stdout-only");
});

test("failing shortcut reports exit code and stderr; unknown name is not_found", async () => {
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: "Failing", confirm: true }, cfg(ON)));
  assert.equal(r.error, "shortcut_failed"); assert.equal(r.exitCode, 3); assert.match(r.message, /boom/);
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: "Nothing", confirm: true }, cfg(ON))).error, "not_found");
  assert.equal(sd(await call(mod(), "shortcuts_run", { shortcut: "--help", confirm: true }, cfg(ON))).error, "invalid_input");
});

test("timeout kills the shortcut and reports it", async () => {
  const t0 = Date.now();
  const r = sd(await call(mod(), "shortcuts_run", { shortcut: "Sleeper", confirm: true, timeoutSeconds: 1 }, cfg(ON)));
  assert.equal(r.error, "timeout"); assert.ok(Date.now() - t0 < 10000);
});

test("missing binary gives cli_unavailable; status is passive", async () => {
  const m = createShortcutsModule({ cli: join(dir, "absent") });
  assert.equal(sd(await call(m, "shortcuts_list", {}, cfg())).error, "cli_unavailable");
  assert.equal((await m.status(cfg())).available, false);
  const s = await mod().status(cfg(ON));
  assert.equal(s.available, true); assert.match(s.detail, /enabled/);
  assert.equal(ran().filter((l) => l.includes("status")).length, 0);
});
