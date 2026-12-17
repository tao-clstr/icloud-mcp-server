// iwork_find with a fake mdfind, iwork_export with a fake osascript, and the allowExport gate. No real app or Spotlight call.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { module as iwork, exportAllowed } from "../../src/native/modules/iwork/index.js";
import { buildQuery } from "../../src/native/modules/iwork/find.js";
import { exportScript } from "../../src/native/modules/iwork/export.js";
import { buildZip } from "../../src/native/modules/iwork/fixture-builders.js";
import { ConfigSchema } from "../../src/native/config.js";

const root = mkdtempSync(join(tmpdir(), "iwork-export-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => { delete process.env.APPLE_MCP_MDFIND; delete process.env.APPLE_MCP_OSASCRIPT; });

const tool = (name: string) => iwork.tools.find((t) => t.name === name)!;
const ctx = (appConfig: Record<string, unknown> = {}) => ({ config: {} as never, appConfig, log: () => {} });
function script(name: string, body: string): string {
  const p = join(root, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

describe("iwork_find (fake mdfind)", () => {
  const dir = join(root, "docs");
  mkdirSync(dir, { recursive: true });
  const a = join(dir, "alpha.pages");
  const b = join(dir, "beta.numbers");
  const k = join(dir, "gamma.key");
  writeFileSync(a, "PK\x03\x04");
  writeFileSync(b, "PK\x03\x04bb");
  const fakeKey = join(dir, "id_rsa.key");
  writeFileSync(fakeKey, "-----BEGIN RSA PRIVATE KEY-----");
  mkdirSync(k); // a package
  writeFileSync(join(k, "x"), "123456");

  it("lists documents with app, kind and size, sorted and paged, and builds the right query", async () => {
    const argLog = join(root, "mdfind-args.txt");
    process.env.APPLE_MCP_MDFIND = script("mdfind", `printf '%s\\n' "$@" > '${argLog}'\nprintf '%s\\n' '${a}' '${b}' '${k}' '${a}' '${fakeKey}' '${join(dir, "x.txt")}'`);
    const res = await tool("iwork_find").handler({ app: "any", scope: "icloud", folder: dir, sort: "name", limit: 2, offset: 0 }, ctx());
    const sc = res.structuredContent as { total: number; hasMore: boolean; documents: { name: string; app: string; kind: string; sizeBytes: number }[] };
    expect(sc.total).toBe(3);
    expect((res.structuredContent as { ignoredNotIwork: number }).ignoredNotIwork).toBe(1);
    expect(sc.hasMore).toBe(true);
    expect(sc.documents.map((d) => [d.name, d.app, d.kind, d.sizeBytes])).toEqual([["alpha.pages", "pages", "file", 4], ["beta.numbers", "numbers", "file", 6]]);
    const args = readFileSync(argLog, "utf8").split("\n");
    expect(args.slice(0, 2)).toEqual(["-onlyin", dir]);
    expect(args[2]).toContain('kMDItemContentType == "com.apple.iwork.pages.pages"');
    const page2 = (await tool("iwork_find").handler({ app: "any", scope: "icloud", folder: dir, sort: "name", limit: 2, offset: 2 }, ctx())).structuredContent as typeof sc;
    expect(page2.documents.map((d) => [d.name, d.kind, d.sizeBytes])).toEqual([["gamma.key", "package", 6]]);
  });
  it("restricts the query by app and name and escapes quotes", () => {
    const q = buildQuery(["keynote"], 'a"b');
    expect(q).toContain("com.apple.iwork.keynote.sffkey");
    expect(q).not.toContain("pages");
    expect(q).toContain('kMDItemFSName == "*a\\"b*"cd');
  });
  it("rejects a missing folder", async () => {
    await expect(tool("iwork_find").handler({ app: "any", scope: "icloud", folder: join(root, "nope"), sort: "name", limit: 5, offset: 0 }, ctx())).rejects.toThrow(/folder/);
  });
});

describe("iwork_export (fake osascript) and the allowExport gate", () => {
  const src = join(root, "My Doc.pages");
  writeFileSync(src, buildZip({ "Index/Document.iwa": "x" }));

  it("the gate reads appConfig.allowExport defensively and enabledWhen follows it", () => {
    expect(exportAllowed({})).toBe(false);
    expect(exportAllowed({ allowExport: "true" })).toBe(false);
    expect(exportAllowed(undefined)).toBe(false);
    expect(exportAllowed({ allowExport: true })).toBe(true);
    const base = ConfigSchema.parse({});
    expect(tool("iwork_export").enabledWhen!(base)).toBe(false);
    const on = { ...base, apps: { ...base.apps, iwork: { ...base.apps.iwork, allowExport: true } } };
    expect(tool("iwork_export").enabledWhen!(on as never)).toBe(true);
  });
  it("annotations: write, not read-only, not destructive, closed world", () => {
    const t = tool("iwork_export");
    expect(t.write).toBe(true);
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    for (const r of iwork.tools.filter((x) => x.name !== "iwork_export")) expect(r.annotations.readOnlyHint).toBe(true);
  });
  it("refuses to run without allowExport, even if called directly", async () => {
    process.env.APPLE_MCP_OSASCRIPT = script("never", "echo ran > '" + join(root, "never-ran") + "'");
    await expect(tool("iwork_export").handler({ path: src, format: "pdf" }, ctx({ exportDir: join(root, "out0") }))).rejects.toThrow(/allowExport/);
    expect(existsSync(join(root, "never-ran"))).toBe(false);
    expect(existsSync(join(root, "out0"))).toBe(false);
  });
  it("exports into exportDir only, with the fixed enumerator, never overwriting", async () => {
    const outDir = join(root, "out");
    const callLog = join(root, "osa.txt");
    // The fake writes the last argument (output path), as the real app would, and logs its arguments.
    process.env.APPLE_MCP_OSASCRIPT = script("osa", `printf '%s\\n' "$@" > '${callLog}'\nfor last; do :; done\necho pdfdata > "$last"\necho ok`);
    const cfg = { allowExport: true, exportDir: outDir };
    const r1 = (await tool("iwork_export").handler({ path: src, format: "PDF" }, ctx(cfg))).structuredContent as { outputPath: string; bytes: number };
    expect(r1.outputPath).toBe(join(outDir, "My Doc.pdf"));
    expect(r1.bytes).toBe(8);
    const logged = readFileSync(callLog, "utf8");
    expect(logged).toContain("export theDoc to outFile as PDF");
    expect(logged).toContain('tell application "Pages"');
    expect(logged).toContain("close theDoc saving no");
    expect(logged).toContain(src);
    const r2 = (await tool("iwork_export").handler({ path: src, format: "docx" }, ctx(cfg))).structuredContent as { outputPath: string };
    expect(r2.outputPath).toBe(join(outDir, "My Doc.docx"));
    const r3 = (await tool("iwork_export").handler({ path: src, format: "pdf" }, ctx(cfg))).structuredContent as { outputPath: string };
    expect(r3.outputPath).toBe(join(outDir, "My Doc-1.pdf"));
    expect(readFileSync(src).length).toBeGreaterThan(0);
  });
  it("rejects formats the app does not offer and reports a script that produced no file", async () => {
    const cfg = { allowExport: true, exportDir: join(root, "out2") };
    await expect(tool("iwork_export").handler({ path: src, format: "xlsx" }, ctx(cfg))).rejects.toThrow(/not available for Pages/);
    process.env.APPLE_MCP_OSASCRIPT = script("osa-nofile", "echo ok");
    await expect(tool("iwork_export").handler({ path: src, format: "pdf" }, ctx(cfg))).rejects.toThrow(/was not created/);
  });
  it("surfaces osascript failures", async () => {
    process.env.APPLE_MCP_OSASCRIPT = script("osa-fail", "echo 'boom' >&2; exit 1");
    await expect(tool("iwork_export").handler({ path: src, format: "pdf" }, ctx({ allowExport: true, exportDir: join(root, "out3") }))).rejects.toThrow(/boom/);
  });
  it("the script never interpolates input and closes the document without saving", () => {
    const s = exportScript("keynote", "Microsoft PowerPoint");
    expect(s).toContain('tell application "Keynote"');
    expect(s).toContain("as Microsoft PowerPoint");
    expect(s.match(/saving no/g)?.length).toBe(2);
    expect(s).not.toMatch(/saving yes/);
  });
});
