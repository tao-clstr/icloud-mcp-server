// Tools of the files module. All paths are relative to the configured iCloud Drive root (see paths.ts).
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InvalidInputError, NotFoundError, toToolError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { defineTool, type ToolContext, type ToolDef } from "../types.js";
import { BRCTL, MDFIND, MDLS, STAT, TEXTUTIL, parseMdls, type FilesDeps } from "./deps.js";
import { appsEnabled, checkNewName, configuredRoot, isInside, mapFsError, placeholderName, resolveSafe, splitRel, type Resolved } from "./paths.js";

const ro = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const writeAllowed = (c: { apps: { files: { allowWrite?: boolean } } }) => c.apps.files.allowWrite === true;

type State = "local" | "evicted" | "downloading";
const iso = (ms: number | null | undefined) => (ms == null || !Number.isFinite(ms) ? null : new Date(ms).toISOString());

function failWith(error: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { error, message, ...extra } };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try { return await fn(); } catch (e) {
    try { mapFsError(e); } catch (mapped) { return toToolError(mapped); }
    return toToolError(e);
  }
}

function rootOf(ctx: ToolContext, deps: FilesDeps): string {
  return configuredRoot(ctx.appConfig, deps.home());
}

/** Evicted = `.name.icloud` placeholder, or a dataless file (APFS flag, read with `stat -f %Sf`). */
async function isDataless(deps: FilesDeps, abs: string): Promise<boolean> {
  try {
    const r = await deps.exec(STAT, ["-f", "%Sf", abs], { timeoutMs: 5000 });
    return r.code === 0 && /dataless/.test(r.stdout);
  } catch { return false; }
}

async function stateOf(deps: FilesDeps, r: Resolved): Promise<State> {
  if (r.placeholder) return existsSync(r.abs) ? "downloading" : "evicted";
  return (await isDataless(deps, r.abs)) ? "evicted" : "local";
}

interface EntryInfo {
  name: string; path: string; kind: "file" | "folder" | "symlink" | "other"; sizeBytes: number | null;
  modified: string | null; created: string | null; extension: string | null; state: State | null;
}

function kindOf(st: Stats): EntryInfo["kind"] {
  return st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "folder" : st.isFile() ? "file" : "other";
}

function entryFrom(dirDisplay: string, name: string, st: Stats, state: State | null): EntryInfo {
  const kind = kindOf(st);
  const ext = kind === "file" ? extname(name).slice(1).toLowerCase() || null : null;
  return {
    name, path: dirDisplay ? `${dirDisplay}/${name}` : name, kind,
    sizeBytes: kind === "file" ? st.size : null, modified: iso(st.mtimeMs), created: iso(st.birthtimeMs),
    extension: ext, state,
  };
}

/** Entries of one real directory, placeholders translated to their real names. */
function listDir(realDir: string, display: string, includeHidden: boolean): { entries: EntryInfo[]; hiddenSkipped: number } {
  const names = readdirSync(realDir);
  const set = new Set(names);
  const entries: EntryInfo[] = [];
  let hiddenSkipped = 0;
  for (const n of names) {
    const ph = placeholderName(n);
    if (ph !== null) {
      if (set.has(ph)) continue; // handled via the real file below (state "downloading")
      let st: Stats; try { st = lstatSync(join(realDir, n)); } catch { continue; }
      const e = entryFrom(display, ph, st, "evicted");
      e.kind = "file"; e.sizeBytes = null; e.extension = extname(ph).slice(1).toLowerCase() || null; // placeholder size is not the file size
      entries.push(e);
      continue;
    }
    if (n.startsWith(".") && !includeHidden) { hiddenSkipped++; continue; }
    let st: Stats; try { st = lstatSync(join(realDir, n)); } catch { continue; }
    // Modern macOS keeps evicted files as "dataless" files (real size, no allocated blocks) instead of `.name.icloud` placeholders.
    const state: State | null = st.isFile() ? (set.has(`.${n}.icloud`) ? "downloading" : st.size > 0 && st.blocks === 0 ? "evicted" : "local") : null;
    entries.push(entryFrom(display, n, st, state));
  }
  return { entries, hiddenSkipped };
}

function sortEntries(list: EntryInfo[], sort: string, order: string): EntryInfo[] {
  const dir = order === "desc" ? -1 : 1;
  const key = (e: EntryInfo): string | number => (sort === "modified" ? e.modified ?? "" : sort === "size" ? e.sizeBytes ?? -1 : sort === "kind" ? `${e.kind}\0${e.name.toLowerCase()}` : e.name.toLowerCase());
  return [...list].sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : a.name.localeCompare(b.name)) * dir; });
}

// ---------------------------------------------------------------- list
function listTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_list",
    title: "List iCloud Drive folder",
    description: "List a folder of iCloud Drive (paths are relative to the iCloud Drive root; empty path = root). Gives name, kind, size, dates and iCloud state per entry: 'local', 'evicted' (only in the cloud: dataless file or `.name.icloud` placeholder; detected from the file system without reading it; use files_download before reading) or 'downloading'. Sorted and paginated. Hidden entries are skipped by default. Use path '@apps' to list app containers and '@apps/<bundle>/...' to browse an app's Documents folder.",
    inputSchema: {
      path: z.string().default("").describe("Folder relative to the iCloud Drive root (no leading '/', no '..')."),
      limit: z.number().int().min(1).max(500).default(100),
      offset: z.number().int().min(0).default(0),
      sort: z.enum(["name", "modified", "size", "kind"]).default("name"),
      order: z.enum(["asc", "desc"]).default("asc"),
      type: z.enum(["all", "file", "folder"]).default("all"),
      extension: z.string().optional().describe("Only files with this extension (without dot)."),
      includeHidden: z.boolean().default(false),
    },
    annotations: ro("List iCloud Drive folder"),
    write: false,
    handler: (a, ctx) => guarded(async () => {
      const root = rootOf(ctx, deps);
      let entries: EntryInfo[]; let hiddenSkipped = 0; let display: string;
      const norm = splitRel(a.path, a.includeHidden);
      if (norm.length === 1 && norm[0] === "@apps") {
        if (!appsEnabled(root)) throw new InvalidInputError("@apps is only available with the default iCloud Drive root");
        display = "@apps";
        const parent = dirname(root);
        entries = [];
        for (const n of readdirSync(parent)) {
          if (n.startsWith(".") || n === basename(root)) continue;
          const docs = join(parent, n, "Documents");
          try { const st = statSync(docs); if (st.isDirectory()) entries.push({ name: n, path: `@apps/${n}`, kind: "folder", sizeBytes: null, modified: iso(st.mtimeMs), created: iso(st.birthtimeMs), extension: null, state: null }); } catch { /* no Documents folder, or not readable */ }
        }
      } else {
        const r = resolveSafe(root, a.path, { includeHidden: a.includeHidden });
        if (r.placeholder || !statSync(r.abs).isDirectory()) throw new InvalidInputError(`"${r.display}" is not a folder`);
        display = r.display;
        ({ entries, hiddenSkipped } = listDir(r.abs, r.display, a.includeHidden));
      }
      if (a.type !== "all") entries = entries.filter((e) => (a.type === "folder" ? e.kind === "folder" : e.kind !== "folder"));
      if (a.extension) { const x = a.extension.replace(/^\./, "").toLowerCase(); entries = entries.filter((e) => e.extension === x); }
      const sorted = sortEntries(entries, a.sort, a.order);
      const page = sorted.slice(a.offset, a.offset + a.limit);
      const evicted = sorted.filter((e) => e.state === "evicted").length;
      return ok({ path: display, total: sorted.length, offset: a.offset, limit: a.limit, hasMore: a.offset + page.length < sorted.length, evictedCount: evicted, hiddenSkipped, entries: page },
        `${display || "(root)"}: ${sorted.length} entries (${evicted} evicted), showing ${page.length} from ${a.offset}${a.offset + page.length < sorted.length ? " (more available)" : ""}\n` +
        page.map((e) => `${e.kind === "folder" ? "[dir] " : ""}${e.path}${e.sizeBytes != null ? ` ${e.sizeBytes}B` : ""}${e.state && e.state !== "local" ? ` <${e.state}>` : ""}${e.modified ? ` ${e.modified}` : ""}`).join("\n"));
    }),
  });
}

// ---------------------------------------------------------------- search
const KIND_TYPES: Record<string, string> = {
  folder: "public.folder", image: "public.image", pdf: "com.adobe.pdf", text: "public.text", audio: "public.audio", movie: "public.movie",
  archive: "public.archive", source: "public.source-code", presentation: "public.presentation", spreadsheet: "public.spreadsheet",
};
const q = (s: string): string => `"${s.replace(/[\\"]/g, "\\$&").replace(/[\0-\x1f]/g, " ")}"`;

function isoDate(label: string, v: string): string {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new InvalidInputError(`${label} is not a valid ISO date`);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function searchTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_search",
    title: "Search iCloud Drive (Spotlight)",
    description: "Search iCloud Drive with Spotlight (mdfind), limited to the iCloud Drive root: by file name, by text content, kind, extension, modified dates and size. Needs at least one criterion. Paginated; reports the Spotlight duration. Only files Spotlight has indexed are found (content search does not cover evicted files). scope 'apps' searches app containers (default root only).",
    inputSchema: {
      name: z.string().optional().describe("Substring of the file name (case and diacritics insensitive)."),
      content: z.string().optional().describe("Text that must appear in the file content (Spotlight index)."),
      kind: z.enum(["folder", "image", "pdf", "text", "audio", "movie", "archive", "source", "presentation", "spreadsheet"]).optional(),
      extension: z.string().optional().describe("File extension without dot."),
      modifiedAfter: z.string().optional().describe("ISO 8601 date/time."),
      modifiedBefore: z.string().optional().describe("ISO 8601 date/time."),
      minSizeBytes: z.number().int().min(0).optional(),
      maxSizeBytes: z.number().int().min(0).optional(),
      path: z.string().default("").describe("Restrict to this folder (relative to the root)."),
      scope: z.enum(["drive", "apps"]).default("drive"),
      sort: z.enum(["relevance", "name", "modified", "size"]).default("relevance"),
      includeHidden: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0),
    },
    annotations: ro("Search iCloud Drive (Spotlight)"),
    write: false,
    handler: (a, ctx) => guarded(async () => {
      const root = rootOf(ctx, deps);
      const parts: string[] = [];
      if (a.name) parts.push(`kMDItemFSName == "*${q(a.name).slice(1, -1)}*"cd`);
      if (a.content) parts.push(`kMDItemTextContent == ${q(a.content)}cd`);
      if (a.kind) parts.push(`kMDItemContentTypeTree == ${q(KIND_TYPES[a.kind]!)}`);
      if (a.extension) { if (!/^[A-Za-z0-9_+-]+$/.test(a.extension.replace(/^\./, ""))) throw new InvalidInputError("invalid extension"); parts.push(`kMDItemFSName == "*.${a.extension.replace(/^\./, "")}"cd`); }
      if (a.modifiedAfter) parts.push(`kMDItemFSContentChangeDate >= $time.iso(${isoDate("modifiedAfter", a.modifiedAfter)})`);
      if (a.modifiedBefore) parts.push(`kMDItemFSContentChangeDate <= $time.iso(${isoDate("modifiedBefore", a.modifiedBefore)})`);
      if (a.minSizeBytes !== undefined) parts.push(`kMDItemFSSize >= ${a.minSizeBytes}`);
      if (a.maxSizeBytes !== undefined) parts.push(`kMDItemFSSize <= ${a.maxSizeBytes}`);
      if (parts.length === 0) throw new InvalidInputError("give at least one search criterion (name, content, kind, extension, dates or size)");

      let realBase: string; let scopeDir: string; let apps = false;
      if (a.scope === "apps") {
        if (!appsEnabled(root)) throw new InvalidInputError("scope 'apps' is only available with the default iCloud Drive root");
        apps = true; scopeDir = dirname(root);
        try { realBase = realpathSync(scopeDir); } catch (e) { return mapFsError(e, "the Mobile Documents folder"); }
      } else {
        const r = resolveSafe(root, a.path, { includeHidden: a.includeHidden });
        realBase = r.realBase; scopeDir = r.abs;
        if (r.placeholder || !statSync(r.abs).isDirectory()) throw new InvalidInputError(`"${r.display}" is not a folder`);
      }
      const t0 = Date.now();
      const res = await deps.exec(MDFIND, ["-onlyin", scopeDir, parts.join(" && ")], { timeoutMs: 30000 });
      const durationMs = Date.now() - t0;
      if (res.timedOut) return failWith("timeout", "Spotlight search timed out after 30 s. Narrow the criteria or the folder.");
      if (res.code !== 0) return failWith("search_failed", `mdfind failed (exit ${res.code}): ${res.stderr.trim().slice(0, 300)}`);

      type Cand = { abs: string; display: string };
      const cands: Cand[] = [];
      let outside = 0, hidden = 0;
      for (const line of res.stdout.split("\n")) {
        if (!line) continue;
        if (!isAbsolute(line) || !isInside(realBase, line)) { outside++; continue; }
        const rel = relative(realBase, line);
        const segs = rel.split("/");
        let display = rel;
        if (apps) {
          if (segs[0] === basename(root) || segs[1] !== "Documents" || segs.length < 3) { outside++; continue; }
          display = `@apps/${segs[0]}/${segs.slice(2).join("/")}`;
        }
        if (!a.includeHidden && segs.some((s) => s.startsWith("."))) { hidden++; continue; }
        cands.push({ abs: line, display });
      }
      const stat = (c: Cand): (EntryInfo & { abs: string }) | null => {
        try {
          const st = lstatSync(c.abs);
          if (st.isSymbolicLink()) { const rp = realpathSync(c.abs); if (!isInside(realBase, rp)) return null; }
          const dispDir = dirname(c.display) === "." ? "" : dirname(c.display);
          return { ...entryFrom(dispDir, basename(c.abs), st, null), abs: c.abs };
        } catch { return null; }
      };
      let rows: (EntryInfo & { abs: string })[];
      let candidatesCapped = false;
      if (a.sort === "relevance") {
        rows = cands.slice(a.offset, a.offset + a.limit).map(stat).filter((x): x is EntryInfo & { abs: string } => x !== null);
      } else {
        candidatesCapped = cands.length > 5000;
        const all = cands.slice(0, 5000).map(stat).filter((x): x is EntryInfo & { abs: string } => x !== null);
        const key = (e: EntryInfo): string | number => (a.sort === "modified" ? e.modified ?? "" : a.sort === "size" ? e.sizeBytes ?? -1 : e.name.toLowerCase());
        all.sort((x, y) => { const p = key(x), s = key(y); return a.sort === "name" ? (p < s ? -1 : p > s ? 1 : 0) : (p < s ? 1 : p > s ? -1 : 0); });
        rows = all.slice(a.offset, a.offset + a.limit);
      }
      const results = rows.map(({ abs, ...e }) => {
        const evicted = e.kind === "file" && lstatBlocksZero(abs);
        return { ...e, state: e.kind === "file" ? (evicted ? "evicted" : "local") : null };
      });
      const total = cands.length;
      return ok({ total, offset: a.offset, limit: a.limit, hasMore: a.offset + a.limit < total, durationMs, skippedOutsideScope: outside, skippedHidden: hidden, candidatesCapped, results },
        `${total} Spotlight matches in ${durationMs} ms, showing ${results.length} from ${a.offset}${a.offset + a.limit < total ? " (more available)" : ""}\n` +
        results.map((e) => `${e.path}${e.sizeBytes != null ? ` ${e.sizeBytes}B` : ""}${e.modified ? ` ${e.modified}` : ""}`).join("\n"));
    }),
  });
}

function lstatBlocksZero(abs: string): boolean {
  try { const st = lstatSync(abs); return st.size > 0 && st.blocks === 0; } catch { return false; }
}

// ---------------------------------------------------------------- get info
const INFO_KEYS = new Set(["kMDItemKind", "kMDItemContentType", "kMDItemFSSize", "kMDItemFSCreationDate", "kMDItemContentModificationDate", "kMDItemLastUsedDate", "kMDItemDateAdded", "kMDItemPageCount", "kMDItemNumberOfPages", "kMDItemPixelWidth", "kMDItemPixelHeight", "kMDItemDurationSeconds", "kMDItemTitle", "kMDItemAuthors", "kMDItemUseCount", "kMDItemDownloadedDate"]);
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

function infoTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_get_info",
    title: "Get file info",
    description: "Metadata of one file or folder of iCloud Drive: kind, size, dates, iCloud state (local / evicted / downloading) and Spotlight attributes (mdls: content type, page count, dimensions, title, authors...). Works on evicted files (size may then be unknown).",
    inputSchema: { path: z.string().min(1).describe("Path relative to the iCloud Drive root.") },
    annotations: ro("Get file info"),
    write: false,
    handler: (a, ctx) => guarded(async () => {
      const r = resolveSafe(rootOf(ctx, deps), a.path);
      const st = lstatSync(r.placeholder && !existsSync(r.abs) ? r.placeholder : r.abs);
      const evictedOnly = Boolean(r.placeholder) && !existsSync(r.abs);
      const state = st.isFile() || evictedOnly ? await stateOf(deps, r) : null;
      let attrs: Record<string, unknown> = {};
      if (!evictedOnly) {
        try {
          const m = await deps.exec(MDLS, [r.abs], { timeoutMs: 10000 });
          if (m.code === 0) {
            const parsed = parseMdls(m.stdout);
            attrs = Object.fromEntries(Object.entries(parsed).filter(([k, v]) => v !== null && (INFO_KEYS.has(k) || /^kMDItem(Is)?(Uploaded|Uploading|Downloading)/.test(k))).map(([k, v]) => [lowerFirst(k.replace(/^kMDItem/, "")), v]));
          }
        } catch { /* mdls unavailable: filesystem data only */ }
      }
      const kind = evictedOnly ? "file" : kindOf(st);
      return ok({
        path: r.display, name: basename(r.display || a.path), kind, sizeBytes: kind === "file" && !evictedOnly ? st.size : null, state,
        modified: iso(st.mtimeMs), created: iso(st.birthtimeMs), extension: kind === "file" ? extname(a.path).slice(1).toLowerCase() || null : null,
        spotlight: attrs,
      });
    }),
  });
}

// ---------------------------------------------------------------- read text
const PLAIN = new Set(["txt", "md", "markdown", "json", "jsonl", "csv", "tsv", "log", "yml", "yaml", "xml", "html", "htm", "css", "js", "mjs", "ts", "tsx", "jsx", "py", "sh", "zsh", "swift", "toml", "ini", "cfg", "conf", "rst", "tex", "srt", "ics", "vcf", "sql", "rb", "go", "rs", "java", "c", "h", "cpp", "env", "gitignore", "org", "adoc"]);
const TEXTUTIL_EXT = new Set(["rtf", "doc", "docx", "odt", "webarchive", "wordml"]);
const MAX_READ_BYTES = 16 * 1024 * 1024;

function readHead(abs: string, bytes: number): Buffer {
  const fd = openSync(abs, constants.O_RDONLY);
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally { closeSync(fd); }
}

function looksBinary(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  try { new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, 4096), { stream: true }); return false; } catch { return true; }
}

async function waitForDownload(deps: FilesDeps, r: Resolved, timeoutMs: number): Promise<{ done: boolean; waitedMs: number }> {
  const t0 = Date.now();
  for (;;) {
    if (!existsSync(join(dirname(r.abs), `.${basename(r.abs)}.icloud`)) && existsSync(r.abs) && !(await isDataless(deps, r.abs))) return { done: true, waitedMs: Date.now() - t0 };
    if (Date.now() - t0 >= timeoutMs) return { done: false, waitedMs: Date.now() - t0 };
    await deps.sleep(500);
  }
}

async function triggerDownload(deps: FilesDeps, r: Resolved, timeoutS: number): Promise<{ ok: boolean; waitedMs: number; error?: string }> {
  const res = await deps.exec(BRCTL, ["download", r.abs], { timeoutMs: 30000 });
  if (res.code !== 0) return { ok: false, waitedMs: 0, error: `brctl download failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 300)}` };
  const w = await waitForDownload(deps, r, timeoutS * 1000);
  return { ok: w.done, waitedMs: w.waitedMs };
}

function readTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_read_text",
    title: "Read a text file",
    description: "Read the text of a file in iCloud Drive: plain text, markdown, JSON, CSV and source files; Word/RTF/ODT via textutil; PDF via pdftotext (if installed) or Spotlight's indexed text. Binary files are refused. Output is bounded by maxChars (use offset to continue). An evicted (cloud-only) file is NOT read unless download=true, which downloads it first.",
    inputSchema: {
      path: z.string().min(1),
      maxChars: z.number().int().min(1).max(200000).default(20000),
      offset: z.number().int().min(0).default(0).describe("Character offset to start from."),
      download: z.boolean().default(false).describe("If the file is evicted, download it first (changes local state)."),
      downloadTimeoutSeconds: z.number().int().min(1).max(300).default(60),
    },
    annotations: { title: "Read a text file", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    handler: (a, ctx) => guarded(async () => {
      const r = resolveSafe(rootOf(ctx, deps), a.path);
      const evictedNow = (await stateOf(deps, r)) !== "local";
      let downloaded = false;
      if (evictedNow) {
        if (!a.download) return failWith("evicted", `"${r.display}" is evicted (only in iCloud). Call files_download first, or pass download=true.`, { path: r.display, state: "evicted" });
        const d = await triggerDownload(deps, r, a.downloadTimeoutSeconds);
        if (!d.ok) return failWith("download_pending", d.error ?? `Download of "${r.display}" is not finished after ${a.downloadTimeoutSeconds} s; retry later.`, { path: r.display, state: "downloading" });
        downloaded = true;
      }
      const st = statSync(r.abs);
      if (!st.isFile()) throw new InvalidInputError(`"${r.display}" is not a regular file`);
      const ext = extname(r.abs).slice(1).toLowerCase();
      let text: string; let format: string; let complete = true; let note: string | undefined;
      if (ext === "pdf") {
        const p = deps.findBinary("pdftotext");
        if (p) {
          const x = await deps.exec(p, ["-layout", "-enc", "UTF-8", r.abs, "-"], { timeoutMs: 30000 });
          if (x.code !== 0) return failWith("read_failed", `pdftotext failed (exit ${x.code}).`);
          text = x.stdout; format = "pdf (pdftotext)";
        } else {
          const x = await deps.exec(MDLS, ["-raw", "-name", "kMDItemTextContent", r.abs], { timeoutMs: 10000 });
          text = x.code === 0 ? x.stdout.replace(/\0/g, "").replace(/^\(null\)$/, "") : "";
          format = "pdf (Spotlight text)"; note = "pdftotext is not installed: text comes from the Spotlight index and may be empty or partial.";
          if (text.trim() === "") return failWith("no_text", "No text available for this PDF (not indexed by Spotlight, or scanned images). Install poppler (pdftotext) for extraction.");
        }
      } else if (TEXTUTIL_EXT.has(ext)) {
        const x = await deps.exec(TEXTUTIL, ["-convert", "txt", "-stdout", r.abs], { timeoutMs: 30000 });
        if (x.code !== 0) return failWith("read_failed", `textutil could not convert this file (exit ${x.code}).`);
        text = x.stdout; format = `${ext} (textutil)`;
      } else if (ext === "pages" || ext === "numbers" || ext === "key") {
        return failWith("unsupported", "iWork documents are packages; use the iwork module to read them.");
      } else {
        const head = readHead(r.abs, 4096);
        if (!PLAIN.has(ext) && looksBinary(head)) return failWith("binary", `"${r.display}" looks like a binary file; only text files can be read.`);
        if (PLAIN.has(ext) && head.includes(0)) return failWith("binary", `"${r.display}" contains binary data; refused.`);
        const want = Math.min(MAX_READ_BYTES, (a.offset + a.maxChars + 1) * 4);
        const buf = readHead(r.abs, want);
        text = buf.toString("utf8"); format = ext || "text";
        if (buf.length >= want && st.size > want) { complete = false; text = text.replace(/\uFFFD$/, ""); }
      }
      const slice = text.slice(a.offset, a.offset + a.maxChars);
      const more = a.offset + a.maxChars < text.length;
      const truncated = more || !complete;
      return ok({
        path: r.display, format, sizeBytes: st.size, offset: a.offset, returnedChars: slice.length, totalChars: complete ? text.length : null,
        truncated, nextOffset: truncated ? a.offset + slice.length : null, downloaded, ...(note ? { note } : {}), text: slice,
      }, `${slice}${truncated ? `\n[truncated: continue with offset=${a.offset + slice.length}]` : ""}`);
    }),
  });
}

// ---------------------------------------------------------------- download
function downloadTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_download",
    title: "Download an evicted file",
    description: "Ask iCloud to download a cloud-only (evicted) file to this Mac (brctl download), then wait up to timeoutSeconds and report the state: 'local' (already there or finished) or 'downloading' (still in progress; check again with files_get_info). Changes local state only (no content change) and uses the network. Files only, not folders.",
    inputSchema: {
      path: z.string().min(1),
      timeoutSeconds: z.number().int().min(0).max(300).default(60).describe("0 = trigger and return immediately."),
    },
    annotations: { title: "Download an evicted file", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    write: true,
    handler: (a, ctx) => guarded(async () => {
      const r = resolveSafe(rootOf(ctx, deps), a.path);
      if (!r.placeholder && !statSync(r.abs).isFile()) throw new InvalidInputError(`"${r.display}" is not a file (folders are not downloaded in bulk)`);
      const before = await stateOf(deps, r);
      if (before === "local") return ok({ path: r.display, state: "local", alreadyLocal: true, waitedMs: 0 }, `"${r.display}" is already local.`);
      const d = await triggerDownload(deps, r, a.timeoutSeconds);
      if (d.error) return failWith("download_failed", d.error, { path: r.display });
      const state = d.ok ? "local" : "downloading";
      return ok({ path: r.display, state, alreadyLocal: false, waitedMs: d.waitedMs, ...(d.ok ? {} : { note: "Download requested but not finished within the timeout; it continues in the background." }) },
        d.ok ? `"${r.display}" downloaded in ${d.waitedMs} ms.` : `Download of "${r.display}" requested; still in progress after ${d.waitedMs} ms.`);
    }),
  });
}

// ---------------------------------------------------------------- writes
function noApps(path: string): void {
  if (splitRel(path, false)[0] === "@apps") throw new InvalidInputError("writing into app containers (@apps/) is not allowed");
}

const MAX_WRITE = 5 * 1024 * 1024;

function writeTextTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_write_text",
    title: "Write a text file in iCloud Drive",
    description: "Create a new UTF-8 text file in iCloud Drive (path relative to the root; the parent folder must exist). Refuses to overwrite an existing file unless overwrite=true; never writes outside the root or into app containers. Needs apps.files.allowWrite=true.",
    inputSchema: {
      path: z.string().min(1).describe("File path relative to the iCloud Drive root, e.g. 'Notes/todo.md'."),
      content: z.string().describe("Text to write (5 MB max)."),
      overwrite: z.boolean().default(false),
    },
    annotations: { title: "Write a text file in iCloud Drive", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    enabledWhen: writeAllowed,
    handler: (a, ctx) => guarded(async () => {
      if (!writeAllowed(ctx.config)) return failWith("write_disabled", "File writing is disabled: set apps.files.allowWrite=true.");
      noApps(a.path);
      if (Buffer.byteLength(a.content) > MAX_WRITE) throw new InvalidInputError("content exceeds 5 MB");
      const r = resolveSafe(rootOf(ctx, deps), a.path, { allowMissingLast: true });
      if (r.display === "") throw new InvalidInputError("path must name a file");
      const name = basename(r.abs);
      checkNewName(name);
      if (r.missing) {
        writeFileSync(r.abs, a.content, { flag: "wx", mode: 0o644 });
        return ok({ path: r.display, created: true, overwritten: false, bytes: Buffer.byteLength(a.content) }, `Created "${r.display}".`);
      }
      if (r.placeholder) return failWith("evicted", `"${r.display}" exists but is evicted; refusing to overwrite.`, { path: r.display });
      const st = lstatSync(r.abs);
      if (!st.isFile()) throw new InvalidInputError(`"${r.display}" exists and is not a regular file`);
      if (!a.overwrite) return failWith("exists", `"${r.display}" already exists. Pass overwrite=true to replace it.`, { path: r.display });
      const tmp = join(dirname(r.abs), `.${name}.tmp-${process.pid}-${Date.now()}`);
      try { writeFileSync(tmp, a.content, { flag: "wx", mode: st.mode & 0o777 }); renameSync(tmp, r.abs); } catch (e) { rmSync(tmp, { force: true }); throw e; }
      return ok({ path: r.display, created: false, overwritten: true, bytes: Buffer.byteLength(a.content) }, `Overwrote "${r.display}".`);
    }),
  });
}

function makeFolderTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_make_folder",
    title: "Create a folder in iCloud Drive",
    description: "Create a folder in iCloud Drive (path relative to the root). With parents=true missing intermediate folders are created too. Succeeds without change if the folder already exists. Never outside the root. Needs apps.files.allowWrite=true.",
    inputSchema: { path: z.string().min(1), parents: z.boolean().default(false) },
    annotations: { title: "Create a folder in iCloud Drive", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    enabledWhen: writeAllowed,
    handler: (a, ctx) => guarded(async () => {
      if (!writeAllowed(ctx.config)) return failWith("write_disabled", "File writing is disabled: set apps.files.allowWrite=true.");
      noApps(a.path);
      const root = rootOf(ctx, deps);
      const segs = splitRel(a.path, false);
      if (segs.length === 0) throw new InvalidInputError("path must name a folder");
      let created = false; let last: Resolved | undefined;
      for (let i = 0; i < segs.length; i++) {
        const r = resolveSafe(root, segs.slice(0, i + 1).join("/"), { allowMissingLast: true });
        if (r.missing) {
          if (i < segs.length - 1 && !a.parents) throw new NotFoundError(`parent folder "${segs.slice(0, i + 1).join("/")}" does not exist (use parents=true)`);
          checkNewName(segs[i]!);
          mkdirSync(r.abs, { mode: 0o755 });
          created = true;
          last = r;
        } else {
          if (r.placeholder || !statSync(r.abs).isDirectory()) throw new InvalidInputError(`"${r.display}" exists and is not a folder`);
          last = r;
        }
      }
      return ok({ path: last!.display, created, alreadyExisted: !created }, created ? `Created folder "${last!.display}".` : `Folder "${last!.display}" already exists.`);
    }),
  });
}

const SECRET_DIRS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".config", "Keychains", ".docker", ".netrc"]);

function copyInTool(deps: FilesDeps): ToolDef {
  return defineTool({
    name: "files_copy_in",
    title: "Copy a local file into iCloud Drive",
    description: "Copy one regular local file (absolute path on this Mac) into a folder of iCloud Drive. Never overwrites; the destination folder must exist (see files_make_folder). Credentials folders (.ssh, .aws, Keychains...) are refused as sources. Needs apps.files.allowWrite=true.",
    inputSchema: {
      source: z.string().min(1).describe("Absolute path of the local file to copy."),
      destFolder: z.string().default("").describe("Destination folder relative to the iCloud Drive root (empty = root)."),
      name: z.string().optional().describe("Name of the copy (default: same name as the source)."),
    },
    annotations: { title: "Copy a local file into iCloud Drive", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    enabledWhen: writeAllowed,
    handler: (a, ctx) => guarded(async () => {
      if (!writeAllowed(ctx.config)) return failWith("write_disabled", "File writing is disabled: set apps.files.allowWrite=true.");
      if (!isAbsolute(a.source)) throw new InvalidInputError("source must be an absolute path");
      noApps(a.destFolder);
      const src = realpathSync(a.source);
      if (src.split("/").some((s) => SECRET_DIRS.has(s))) throw new InvalidInputError("this source location is refused (credentials folder)");
      const sst = statSync(src);
      if (!sst.isFile()) throw new InvalidInputError("source must be a regular file");
      if (sst.size > 500 * 1024 * 1024) throw new InvalidInputError("source is larger than 500 MB");
      const root = rootOf(ctx, deps);
      const dir = resolveSafe(root, a.destFolder);
      if (dir.placeholder || !statSync(dir.abs).isDirectory()) throw new InvalidInputError("destFolder is not a folder");
      const name = a.name ?? basename(src);
      checkNewName(name);
      const target = join(dir.abs, name);
      if (existsSync(target) || existsSync(join(dir.abs, `.${name}.icloud`))) return failWith("exists", `"${join(dir.display, name)}" already exists; copy refused (no overwrite).`);
      copyFileSync(src, target, constants.COPYFILE_EXCL);
      const path = dir.display ? `${dir.display}/${name}` : name;
      return ok({ path, bytes: sst.size, created: true }, `Copied into "${path}" (${sst.size} bytes).`);
    }),
  });
}

export function buildTools(deps: FilesDeps): ToolDef[] {
  return [listTool(deps), searchTool(deps), infoTool(deps), readTool(deps), downloadTool(deps), writeTextTool(deps), makeFolderTool(deps), copyInTool(deps)];
}
