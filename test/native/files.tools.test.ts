import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { closeSync, ftruncateSync, openSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModule } from "../../src/native/modules/files/index.js";
import { parseMdls, type ExecResult, type FilesDeps } from "../../src/native/modules/files/deps.js";
import { resolveSafe } from "../../src/native/modules/files/paths.js";
import { ConfigSchema } from "../../src/native/config.js";
import type { AppConfig } from "../../src/native/config.js";
import type { ToolDef } from "../../src/native/modules/types.js";
// Same rule as server.ts isToolExposed (not imported: server.ts pulls in every module, including other agents' in-progress ones).
const isToolExposed = (t: ToolDef, c: AppConfig) => !(t.write && c.readOnly) && !(t.enabledWhen && !t.enabledWhen(c));

const base = realpathSync(mkdtempSync(join(tmpdir(), "files-test-")));
const root = join(base, "CloudDocs");
const outside = join(base, "outside");
mkdirSync(join(root, "Docs", "Sub"), { recursive: true });
mkdirSync(outside);
writeFileSync(join(outside, "secret.txt"), "TOPSECRET");
writeFileSync(join(root, "Docs", "a.txt"), "hello world");
writeFileSync(join(root, "Docs", "data.csv"), "a,b\n1,2\n");
writeFileSync(join(root, "Docs", "bin.dat"), Buffer.from([1, 2, 0, 3, 4]));
writeFileSync(join(root, "Docs", "long.md"), "x".repeat(500));
writeFileSync(join(root, "Docs", ".hidden"), "h");
writeFileSync(join(root, "Docs", ".cloud.pdf.icloud"), "plist");
writeFileSync(join(root, "Docs", ".gone.txt.icloud"), "plist");
{ const fd = openSync(join(root, "Docs", "dataless.bin"), "w"); ftruncateSync(fd, 1_000_000); closeSync(fd); } // sparse: size>0, 0 blocks, like a dataless file
symlinkSync(outside, join(root, "escape"));
symlinkSync(join(outside, "secret.txt"), join(root, "Docs", "link.txt"));
symlinkSync(join(root, "Docs"), join(root, "inner"));

interface Calls { exec: { file: string; args: string[] }[] }
function fakeDeps(over: Partial<{ mdfind: string; datalessPaths: string[]; brctlCode: number; brctlCreates: boolean; pdftotext: boolean; mdlsRaw: string }> = {}): { deps: FilesDeps; calls: Calls } {
  const calls: Calls = { exec: [] };
  const deps: FilesDeps = {
    async exec(file, args) {
      calls.exec.push({ file, args });
      const r = (stdout: string, code = 0): ExecResult => ({ stdout, stderr: code ? "boom" : "", code, timedOut: false });
      if (file.endsWith("mdfind")) return r(over.mdfind ?? "");
      if (file.endsWith("stat")) return r((over.datalessPaths ?? []).includes(args[2]!) ? "compressed,dataless\n" : "-\n");
      if (file.endsWith("brctl")) {
        if (over.brctlCreates) { const p = args[1]!; const dir = p.slice(0, p.lastIndexOf("/")); const n = p.slice(p.lastIndexOf("/") + 1); writeFileSync(p, "downloaded text"); rmSync(join(dir, `.${n}.icloud`), { force: true }); }
        return r("", over.brctlCode ?? 0);
      }
      if (file.endsWith("mdls")) return r(over.mdlsRaw ?? 'kMDItemKind                = "Plain Text"\nkMDItemFSSize              = 11\nkMDItemAuthors = (\n    "A",\n    "B"\n)\nkMDItemTitle = (null)\nkMDItemFSCreationDate = 2026-12-17 10:00:00 +0100\nkMDItemIsUploaded = 1\n');
      if (file.endsWith("pdftotext")) return r("pdf text");
      if (file.endsWith("textutil")) return r("converted text");
      return r("", 1);
    },
    findBinary: (n) => (n === "pdftotext" && over.pdftotext ? "/fake/pdftotext" : null),
    sleep: async () => {},
    home: () => base,
  };
  return { deps, calls };
}

const cfg = (apps: Record<string, unknown> = {}, readOnly = false) => ConfigSchema.parse({ readOnly, apps: { files: { root, ...apps } } });
function tools(deps: FilesDeps, config = cfg()) {
  const mod = buildModule(deps);
  const ctx = { config, appConfig: config.apps.files as unknown as Record<string, unknown>, log() {} };
  const call = (name: string, args: Record<string, unknown>) => {
    const t = mod.tools.find((x) => x.name === name)!;
    return t.handler(t.inputSchema ? (require_zod(t, args)) : args, ctx);
  };
  return { mod, call, config };
}
// Apply schema defaults like the MCP layer does.
import { z } from "zod";
function require_zod(t: { inputSchema: z.ZodRawShape }, args: Record<string, unknown>) { return z.object(t.inputSchema).parse(args); }
const sc = (r: { structuredContent?: unknown }) => r.structuredContent as Record<string, any>;

test("tool set and annotations", () => {
  const { mod } = tools(fakeDeps().deps);
  assert.deepEqual(mod.tools.map((t) => t.name).sort(), ["files_copy_in", "files_download", "files_get_info", "files_list", "files_make_folder", "files_read_text", "files_search", "files_status", "files_write_text"]);
  for (const t of mod.tools) {
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    assert.ok(t.annotations.title, t.name);
    assert.ok(t.name.startsWith("files_"));
  }
  const by = Object.fromEntries(mod.tools.map((t) => [t.name, t]));
  for (const n of ["files_list", "files_search", "files_get_info", "files_read_text", "files_status"]) { assert.equal(by[n]!.write, false); assert.equal(by[n]!.annotations.readOnlyHint, true); }
  assert.equal(by.files_download!.write, true);
  assert.equal(by.files_download!.annotations.openWorldHint, true);
  assert.equal(by.files_download!.annotations.readOnlyHint, false);
  for (const n of ["files_write_text", "files_make_folder", "files_copy_in"]) { assert.equal(by[n]!.write, true); assert.ok(by[n]!.enabledWhen); }
});

test("write tools: hidden by default, by allowWrite=false, and by readOnly", () => {
  const { mod } = tools(fakeDeps().deps);
  const w = mod.tools.filter((t) => ["files_write_text", "files_make_folder", "files_copy_in"].includes(t.name));
  for (const t of w) {
    assert.equal(isToolExposed(t, cfg()), false);
    assert.equal(isToolExposed(t, cfg({ allowWrite: true })), true);
    assert.equal(isToolExposed(t, cfg({ allowWrite: true }, true)), false);
  }
  const dl = mod.tools.find((t) => t.name === "files_download")!;
  assert.equal(isToolExposed(dl, cfg()), true);
  assert.equal(isToolExposed(dl, cfg({}, true)), false);
});

test("write handler refuses even if called directly without allowWrite", async () => {
  const { call } = tools(fakeDeps().deps);
  const r = await call("files_write_text", { path: "x.txt", content: "a" });
  assert.equal(r.isError, true);
  assert.equal(sc(r).error, "write_disabled");
  assert.equal(existsSync(join(root, "x.txt")), false);
});

test("resolveSafe: .., absolute, symlink escape, hidden", () => {
  assert.throws(() => resolveSafe(root, "../outside/secret.txt"), /'\.\.'/);
  assert.throws(() => resolveSafe(root, "Docs/../../outside"), /'\.\.'/);
  assert.throws(() => resolveSafe(root, `${outside}/secret.txt`), /relative/);
  assert.throws(() => resolveSafe(root, "~/x"), /relative/);
  assert.throws(() => resolveSafe(root, "escape/secret.txt"), /outside the iCloud Drive root/);
  assert.throws(() => resolveSafe(root, "Docs/link.txt"), /outside the iCloud Drive root/);
  assert.throws(() => resolveSafe(root, "Docs/.hidden"), /hidden/);
  assert.throws(() => resolveSafe(root, "a\0b"), /NUL/);
  assert.equal(resolveSafe(root, "inner/a.txt").abs, join(root, "Docs", "a.txt"));
  assert.equal(resolveSafe(root, "Docs/Sub").display, "Docs/Sub");
  const ph = resolveSafe(root, "Docs/cloud.pdf");
  assert.equal(ph.placeholder, join(root, "Docs", ".cloud.pdf.icloud"));
  assert.throws(() => resolveSafe(root, "@apps/x"), /default iCloud Drive root/);
});

test("files_list: states, placeholders, hidden, symlinks, pagination", async () => {
  const { call } = tools(fakeDeps().deps);
  const r = await call("files_list", { path: "Docs", sort: "name" });
  const s = sc(r);
  const names = s.entries.map((e: any) => e.name);
  assert.deepEqual(names, ["a.txt", "bin.dat", "dataless.bin", "cloud.pdf", "data.csv", "gone.txt", "link.txt", "long.md", "Sub"].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  assert.equal(s.hiddenSkipped, 1);
  assert.equal(s.evictedCount, 3);
  assert.equal(s.entries.find((e: any) => e.name === "dataless.bin").state, "evicted");
  assert.equal(s.entries.find((e: any) => e.name === "dataless.bin").sizeBytes, 1000000);
  const cloud = s.entries.find((e: any) => e.name === "cloud.pdf");
  assert.equal(cloud.state, "evicted");
  assert.equal(cloud.sizeBytes, null);
  assert.equal(s.entries.find((e: any) => e.name === "a.txt").state, "local");
  assert.equal(s.entries.find((e: any) => e.name === "link.txt").kind, "symlink");
  assert.equal(s.entries.find((e: any) => e.name === "Sub").kind, "folder");
  // pagination
  const p = sc(await call("files_list", { path: "Docs", limit: 3, offset: 0 }));
  assert.equal(p.entries.length, 3); assert.equal(p.hasMore, true); assert.equal(p.total, 9);
  const p2 = sc(await call("files_list", { path: "Docs", limit: 3, offset: 6 }));
  assert.equal(p2.entries.length, 3); assert.equal(p2.hasMore, false);
  // filters
  assert.equal(sc(await call("files_list", { path: "Docs", type: "folder" })).total, 1);
  assert.equal(sc(await call("files_list", { path: "Docs", extension: ".txt" })).total, 2);
  // includeHidden
  assert.ok(sc(await call("files_list", { path: "Docs", includeHidden: true })).entries.some((e: any) => e.name === ".hidden"));
  // root + sort by size desc
  assert.ok(sc(await call("files_list", {})).total >= 3);
});

test("files_list refuses escapes and files; no content leaks", async () => {
  const { call } = tools(fakeDeps().deps);
  for (const p of ["..", "../outside", "escape", outside, "Docs/a.txt"]) {
    const r = await call("files_list", { path: p });
    assert.equal(r.isError, true, p);
    assert.ok(!JSON.stringify(r).includes("secret.txt"), p);
  }
});

test("files_read_text: text, offset/maxChars, binary, evicted, symlink escape", async () => {
  const { call } = tools(fakeDeps().deps);
  const r = sc(await call("files_read_text", { path: "Docs/a.txt" }));
  assert.equal(r.text, "hello world"); assert.equal(r.truncated, false); assert.equal(r.totalChars, 11);
  const t = sc(await call("files_read_text", { path: "Docs/long.md", maxChars: 100 }));
  assert.equal(t.returnedChars, 100); assert.equal(t.truncated, true); assert.equal(t.nextOffset, 100);
  const t2 = sc(await call("files_read_text", { path: "Docs/long.md", maxChars: 1000, offset: 400 }));
  assert.equal(t2.returnedChars, 100); assert.equal(t2.truncated, false);
  const b = await call("files_read_text", { path: "Docs/bin.dat" });
  assert.equal(b.isError, true); assert.equal(sc(b).error, "binary");
  const ev = await call("files_read_text", { path: "Docs/cloud.pdf" });
  assert.equal(sc(ev).error, "evicted"); assert.match(sc(ev).message, /files_download/);
  const esc = await call("files_read_text", { path: "Docs/link.txt" });
  assert.equal(esc.isError, true); assert.ok(!JSON.stringify(esc).includes("TOPSECRET"));
  assert.equal((await call("files_read_text", { path: "../outside/secret.txt" })).isError, true);
});

test("files_read_text: dataless file is treated as evicted; download=true downloads then reads", async () => {
  const f = join(root, "Docs", "a.txt");
  const d1 = fakeDeps({ datalessPaths: [f] });
  const r = await tools(d1.deps).call("files_read_text", { path: "Docs/a.txt" });
  assert.equal(sc(r).error, "evicted");
  assert.ok(!d1.calls.exec.some((c) => c.file.endsWith("brctl")), "no download unless asked");
  const d2 = fakeDeps({ brctlCreates: true });
  const r2 = sc(await tools(d2.deps).call("files_read_text", { path: "Docs/gone.txt", download: true }));
  assert.equal(r2.text, "downloaded text"); assert.equal(r2.downloaded, true);
  assert.ok(d2.calls.exec.some((c) => c.file.endsWith("brctl") && c.args[0] === "download" && c.args[1] === join(root, "Docs", "gone.txt")));
  rmSync(join(root, "Docs", "gone.txt"));
  writeFileSync(join(root, "Docs", ".gone.txt.icloud"), "plist");
});

test("files_read_text: pdf (mdls fallback / pdftotext) and docx (textutil)", async () => {
  writeFileSync(join(root, "Docs", "p.pdf"), "%PDF");
  writeFileSync(join(root, "Docs", "w.docx"), "PK");
  const a = await tools(fakeDeps({ mdlsRaw: "indexed pdf text" }).deps).call("files_read_text", { path: "Docs/p.pdf" });
  assert.equal(sc(a).text, "indexed pdf text"); assert.match(sc(a).note, /pdftotext is not installed/);
  const e = await tools(fakeDeps({ mdlsRaw: "(null)" }).deps).call("files_read_text", { path: "Docs/p.pdf" });
  assert.equal(sc(e).error, "no_text");
  const b = fakeDeps({ pdftotext: true });
  assert.equal(sc(await tools(b.deps).call("files_read_text", { path: "Docs/p.pdf" })).format, "pdf (pdftotext)");
  assert.equal(sc(await tools(fakeDeps().deps).call("files_read_text", { path: "Docs/w.docx" })).text, "converted text");
});

test("files_get_info: evicted placeholder and local file with parsed mdls", async () => {
  const { call } = tools(fakeDeps().deps);
  const ev = sc(await call("files_get_info", { path: "Docs/cloud.pdf" }));
  assert.equal(ev.state, "evicted"); assert.equal(ev.sizeBytes, null); assert.deepEqual(ev.spotlight, {});
  const l = sc(await call("files_get_info", { path: "Docs/a.txt" }));
  assert.equal(l.state, "local"); assert.equal(l.sizeBytes, 11); assert.equal(l.spotlight.kind, "Plain Text");
  assert.deepEqual(l.spotlight.authors, ["A", "B"]); assert.equal(l.spotlight.isUploaded, 1);
  assert.equal(l.spotlight.fSCreationDate, "2026-12-17T10:00:00+01:00");
  assert.equal("title" in l.spotlight, false);
  assert.equal((await call("files_get_info", { path: "nope" })).isError, true);
});

test("parseMdls handles lists, nulls, dates and multi-line strings", () => {
  const o = parseMdls('kMDItemA = "x \\"q\\""\nkMDItemB = (\n  1,\n  2\n)\nkMDItemC = (null)\nkMDItemD = "line1\nline2"\nkMDItemE = 3.5\n');
  assert.deepEqual(o, { kMDItemA: 'x "q"', kMDItemB: [1, 2], kMDItemC: null, kMDItemD: "line1\nline2", kMDItemE: 3.5 });
});

test("files_search: builds a safe mdfind query, filters outside/hidden, paginates, times", async () => {
  const out = [join(root, "Docs", "a.txt"), join(root, "Docs", "data.csv"), join(outside, "secret.txt"), join(root, "Docs", ".hidden"), join(root, "Docs", "link.txt"), join(root, "Docs", "long.md")].join("\n") + "\n";
  const { deps, calls } = fakeDeps({ mdfind: out });
  const { call } = tools(deps);
  const r = sc(await call("files_search", { name: 'a"b\\ *', kind: "pdf", modifiedAfter: "2026-01-01", minSizeBytes: 5 }));
  const c = calls.exec.find((x) => x.file.endsWith("mdfind"))!;
  assert.deepEqual(c.args.slice(0, 2), ["-onlyin", root]);
  assert.match(c.args[2]!, /^kMDItemFSName == "\*a\\"b\\\\ \*\*"cd && kMDItemContentTypeTree == "com\.adobe\.pdf" && kMDItemFSContentChangeDate >= \$time\.iso\(2026-01-01T00:00:00Z\) && kMDItemFSSize >= 5$/);
  assert.equal(r.total, 4); // outside + hidden dropped
  assert.equal(r.skippedOutsideScope, 1); assert.equal(r.skippedHidden, 1);
  assert.deepEqual(r.results.map((e: any) => e.path), ["Docs/a.txt", "Docs/data.csv", "Docs/long.md"]); // symlink pointing out dropped at stat time
  assert.equal(typeof r.durationMs, "number");
  const p = sc(await call("files_search", { name: "x", limit: 2, offset: 0 }));
  assert.equal(p.results.length, 2); assert.equal(p.hasMore, true);
  const s = sc(await call("files_search", { name: "x", sort: "size" }));
  assert.equal(s.results[0].name, "long.md");
});

test("files_search: no criteria, bad date, subfolder escape, content query, errors", async () => {
  const { deps, calls } = fakeDeps({ mdfind: "" });
  const { call } = tools(deps);
  assert.equal((await call("files_search", {})).isError, true);
  assert.equal((await call("files_search", { name: "a", modifiedAfter: "not a date" })).isError, true);
  assert.equal((await call("files_search", { name: "a", path: "../outside" })).isError, true);
  assert.equal((await call("files_search", { name: "a", path: "escape" })).isError, true);
  assert.equal(calls.exec.filter((x) => x.file.endsWith("mdfind")).length, 0);
  await call("files_search", { content: "foo", path: "Docs" });
  assert.deepEqual(calls.exec.find((x) => x.file.endsWith("mdfind"))!.args, ["-onlyin", join(root, "Docs"), 'kMDItemTextContent == "foo"cd']);
});

test("files_search: mdfind failure and timeout are reported", async () => {
  const d: FilesDeps = { ...fakeDeps().deps, exec: async () => ({ stdout: "", stderr: "bad", code: 1, timedOut: false }) };
  assert.equal(sc(await tools(d).call("files_search", { name: "a" })).error, "search_failed");
  const d2: FilesDeps = { ...fakeDeps().deps, exec: async () => ({ stdout: "", stderr: "", code: 1, timedOut: true }) };
  assert.equal(sc(await tools(d2).call("files_search", { name: "a" })).error, "timeout");
});

test("files_download: already local, success, pending, brctl failure, folder refused", async () => {
  const loc = sc(await tools(fakeDeps().deps).call("files_download", { path: "Docs/a.txt" }));
  assert.equal(loc.state, "local"); assert.equal(loc.alreadyLocal, true);
  const d = fakeDeps({ brctlCreates: true });
  const okr = sc(await tools(d.deps).call("files_download", { path: "Docs/gone.txt" }));
  assert.equal(okr.state, "local");
  rmSync(join(root, "Docs", "gone.txt")); writeFileSync(join(root, "Docs", ".gone.txt.icloud"), "plist");
  const pend = sc(await tools(fakeDeps().deps).call("files_download", { path: "Docs/cloud.pdf", timeoutSeconds: 0 }));
  assert.equal(pend.state, "downloading");
  const bad = await tools(fakeDeps({ brctlCode: 1 }).deps).call("files_download", { path: "Docs/cloud.pdf" });
  assert.equal(sc(bad).error, "download_failed");
  assert.equal((await tools(fakeDeps().deps).call("files_download", { path: "Docs/Sub" })).isError, true);
  assert.equal((await tools(fakeDeps().deps).call("files_download", { path: "../outside/secret.txt" })).isError, true);
});

test("writes: write_text create / refuse overwrite / overwrite / escapes / names", async () => {
  const { call } = tools(fakeDeps().deps, cfg({ allowWrite: true }));
  const c = sc(await call("files_write_text", { path: "Docs/new.txt", content: "é1" }));
  assert.equal(c.created, true); assert.equal(readFileSync(join(root, "Docs", "new.txt"), "utf8"), "é1");
  const again = await call("files_write_text", { path: "Docs/new.txt", content: "zzz" });
  assert.equal(sc(again).error, "exists"); assert.equal(readFileSync(join(root, "Docs", "new.txt"), "utf8"), "é1");
  const ow = sc(await call("files_write_text", { path: "Docs/new.txt", content: "zzz", overwrite: true }));
  assert.equal(ow.overwritten, true); assert.equal(readFileSync(join(root, "Docs", "new.txt"), "utf8"), "zzz");
  for (const p of ["../evil.txt", "escape/evil.txt", "Docs/link.txt", `${outside}/evil.txt`, "Docs/.dot", "Docs/x.icloud", "Docs/nodir/x.txt", "@apps/b/x.txt"]) {
    const r = await call("files_write_text", { path: p, content: "a", overwrite: true });
    assert.equal(r.isError, true, `path "${p}"`);
  }
  assert.equal(existsSync(join(outside, "evil.txt")), false);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "TOPSECRET");
  assert.equal(sc(await call("files_write_text", { path: "Docs/cloud.pdf", content: "a", overwrite: true })).error, "evicted");
});

test("writes: make_folder", async () => {
  const { call } = tools(fakeDeps().deps, cfg({ allowWrite: true }));
  assert.equal(sc(await call("files_make_folder", { path: "Docs/F1" })).created, true);
  assert.equal(sc(await call("files_make_folder", { path: "Docs/F1" })).alreadyExisted, true);
  assert.equal((await call("files_make_folder", { path: "P/Q/R" })).isError, true);
  assert.equal(sc(await call("files_make_folder", { path: "P/Q/R", parents: true })).created, true);
  assert.ok(existsSync(join(root, "P", "Q", "R")));
  assert.equal((await call("files_make_folder", { path: "Docs/a.txt" })).isError, true);
  assert.equal((await call("files_make_folder", { path: "escape/new" })).isError, true);
  assert.equal(existsSync(join(outside, "new")), false);
  assert.equal((await call("files_make_folder", { path: "../zz" })).isError, true);
});

test("writes: copy_in", async () => {
  const { call } = tools(fakeDeps().deps, cfg({ allowWrite: true }));
  const src = join(base, "local.txt"); writeFileSync(src, "payload");
  const r = sc(await call("files_copy_in", { source: src, destFolder: "Docs" }));
  assert.equal(r.path, "Docs/local.txt"); assert.equal(readFileSync(join(root, "Docs", "local.txt"), "utf8"), "payload");
  assert.equal(sc(await call("files_copy_in", { source: src, destFolder: "Docs" })).error, "exists");
  assert.equal(sc(await call("files_copy_in", { source: src, destFolder: "Docs", name: "b.txt" })).path, "Docs/b.txt");
  assert.equal((await call("files_copy_in", { source: "relative.txt" })).isError, true);
  assert.equal((await call("files_copy_in", { source: base })).isError, true);
  assert.equal((await call("files_copy_in", { source: src, destFolder: "../outside" })).isError, true);
  assert.equal((await call("files_copy_in", { source: src, destFolder: "escape" })).isError, true);
  assert.equal((await call("files_copy_in", { source: src, name: "../x" })).isError, true);
  mkdirSync(join(base, ".ssh")); writeFileSync(join(base, ".ssh", "id"), "k");
  assert.equal((await call("files_copy_in", { source: join(base, ".ssh", "id") })).isError, true);
  assert.equal(existsSync(join(root, "id")), false);
});

test("status is passive and reports root / missing root / EPERM", async () => {
  const m = buildModule(fakeDeps().deps);
  const s = await m.status(cfg());
  assert.equal(s.available, true); assert.equal(s.app, "files");
  const none = await m.status(ConfigSchema.parse({ apps: { files: { root: join(base, "missing") } } }));
  assert.equal(none.available, false);
});

test("EPERM on the root maps to a permission error with the fix", async () => {
  const { call } = tools(fakeDeps().deps, cfg());
  const fs = await import("node:fs");
  assert.ok(fs); // real EPERM cannot be forced portably: exercise the mapper directly
  const { mapFsError } = await import("../../src/native/modules/files/paths.js");
  for (const code of ["EPERM", "EACCES"]) {
    try { mapFsError(Object.assign(new Error("x"), { code })); assert.fail("should throw"); } catch (e: any) {
      assert.equal(e.name, "PermissionNeededError"); assert.match(e.message, /Full Disk Access/);
    }
  }
  void call;
});

test("cleanup", () => { rmSync(base, { recursive: true, force: true }); });
