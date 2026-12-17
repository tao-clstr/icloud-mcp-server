// Shortcuts module: list and (behind several guards) run Apple Shortcuts through /usr/bin/shortcuts.
// The CLI is always started with execFile (never a shell), a minimal environment, and no interpolated argument.
// `shortcuts view` (opens the app) is deliberately never used.
import { execFile } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../../config.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus } from "../types.js";

export interface ShortcutsDeps {
  /** Path of the shortcuts executable (injectable for tests). */
  cli: string;
  /** Parent directory for temporary input/output directories (default: os.tmpdir()). */
  tmpRoot?: string;
}

export const DEFAULT_CLI = "/usr/bin/shortcuts";

export interface ShortcutEntry { name: string; id: string | null; folder: string | null }
interface FolderEntry { name: string; id: string | null }

const LINE_WITH_ID = /^(.*) \(([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})\)$/;

function parseLines(out: string): { name: string; id: string | null }[] {
  const res: { name: string; id: string | null }[] = [];
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    const m = LINE_WITH_ID.exec(line);
    res.push(m ? { name: m[1]!, id: m[2]! } : { name: line, id: null });
  }
  return res;
}

interface CliResult { code: number; stdout: string; stderr: string; timedOut: boolean; spawnError?: string }

/** Run the CLI with execFile, a minimal environment and a hard timeout. Never rejects. */
function runCli(deps: ShortcutsDeps, args: string[], timeoutMs: number): Promise<CliResult> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
  for (const k of ["HOME", "USER", "LANG", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  return new Promise((resolve) => {
    execFile(deps.cli, args, { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false });
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
      if (typeof e.code === "string") return resolve({ code: -1, stdout: stdout ?? "", stderr: stderr ?? "", timedOut: false, spawnError: e.code });
      const timedOut = e.killed === true && e.signal === "SIGKILL";
      resolve({ code: typeof e.code === "number" ? e.code : -1, stdout: stdout ?? "", stderr: stderr ?? "", timedOut });
    });
  });
}

function refuse(code: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: `${code}: ${message}` }], structuredContent: { error: code, message, ...extra } };
}

function cliUnavailable(r: CliResult): CallToolResult {
  return refuse("cli_unavailable", `Cannot start the shortcuts command (${r.spawnError ?? "unknown error"}). It exists on macOS 12 and later at ${DEFAULT_CLI}.`);
}

function sc(config: AppConfig): { allowRun: boolean; allowed: string[] } {
  const c = config.apps.shortcuts as unknown as { allowRun?: boolean; allowed?: string[] };
  return { allowRun: c.allowRun === true, allowed: c.allowed ?? [] };
}

async function listFolders(deps: ShortcutsDeps): Promise<FolderEntry[] | CliResult> {
  const r = await runCli(deps, ["list", "--folders", "--show-identifiers"], 30000);
  if (r.code !== 0) return r;
  return parseLines(r.stdout);
}

/** All shortcuts with their folder (folder is null when not in a folder or unknown). */
async function listAll(deps: ShortcutsDeps, onlyFolder?: string): Promise<ShortcutEntry[] | CliResult> {
  const all = await runCli(deps, ["list", "--show-identifiers"], 30000);
  if (all.code !== 0) return all;
  const items: ShortcutEntry[] = parseLines(all.stdout).map((x) => ({ ...x, folder: null }));
  const folders = await listFolders(deps);
  if (!Array.isArray(folders)) return items;
  const key = (e: { name: string; id: string | null }) => e.id ?? `name:${e.name}`;
  const byKey = new Map(items.map((i) => [key(i), i]));
  for (const f of folders) {
    const r = await runCli(deps, ["list", "--folder-name", f.id ?? f.name, "--show-identifiers"], 30000);
    if (r.code !== 0) continue;
    for (const e of parseLines(r.stdout)) { const it = byKey.get(key(e)); if (it) it.folder = f.name; }
  }
  const lf = onlyFolder?.toLowerCase();
  return lf === undefined ? items : items.filter((i) => i.folder?.toLowerCase() === lf);
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function buildTools(deps: ShortcutsDeps) {
  const list = defineTool({
    name: "shortcuts_list",
    title: "List shortcuts",
    description:
      "List the user's Apple Shortcuts (name, identifier, folder), sorted as the Shortcuts app reports them. Optional case-insensitive text filter on the name, optional exact folder name, pagination with offset/limit. Read-only: this never runs a shortcut and does not open the Shortcuts app. Use the identifier or exact name with shortcuts_run.",
    inputSchema: {
      query: z.string().max(200).optional().describe("Case-insensitive text the shortcut name must contain."),
      folder: z.string().max(200).optional().describe("Only shortcuts in this folder (exact name, case-insensitive)."),
      limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of shortcuts to return (1-200, default 50)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Number of matching shortcuts to skip, for pagination."),
    },
    annotations: { title: "List shortcuts", ...READ },
    write: false,
    async handler(a) {
      const r = await listAll(deps, a.folder);
      if (!Array.isArray(r)) return r.spawnError ? cliUnavailable(r) : refuse("shortcuts_failed", `shortcuts list failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
      const q = a.query?.toLowerCase();
      const matches = q ? r.filter((s) => s.name.toLowerCase().includes(q)) : r;
      const page = matches.slice(a.offset, a.offset + a.limit);
      const hasMore = a.offset + page.length < matches.length;
      const text = page.map((s) => `${s.name}\t${s.id ?? "-"}\t${s.folder ?? "-"}`).join("\n") || "(no shortcuts)";
      return ok({ total: matches.length, offset: a.offset, count: page.length, hasMore, shortcuts: page }, `${matches.length} shortcut(s), showing ${page.length} from ${a.offset}${hasMore ? " (more available)" : ""}.\nname\tid\tfolder\n${text}`);
    },
  });

  const folders = defineTool({
    name: "shortcuts_list_folders",
    title: "List shortcut folders",
    description: "List the folders of the user's Apple Shortcuts library with their identifiers and the number of shortcuts each holds. Read-only; does not run anything and does not open the Shortcuts app.",
    inputSchema: {},
    annotations: { title: "List shortcut folders", ...READ },
    write: false,
    async handler() {
      const f = await listFolders(deps);
      if (!Array.isArray(f)) return f.spawnError ? cliUnavailable(f) : refuse("shortcuts_failed", `shortcuts list --folders failed (exit ${f.code}): ${f.stderr.trim().slice(0, 300)}`);
      const out: { name: string; id: string | null; shortcutCount: number | null }[] = [];
      for (const x of f) {
        const r = await runCli(deps, ["list", "--folder-name", x.id ?? x.name], 30000);
        out.push({ ...x, shortcutCount: r.code === 0 ? parseLines(r.stdout).length : null });
      }
      return ok({ count: out.length, folders: out }, `${out.length} folder(s).\n${out.map((x) => `${x.name}\t${x.id ?? "-"}\t${x.shortcutCount ?? "?"}`).join("\n")}`);
    },
  });

  const run = defineTool({
    name: "shortcuts_run",
    title: "Run a shortcut",
    description:
      "Run an Apple Shortcut by exact name or identifier (see shortcuts_list), optionally with a text input or an absolute file path as input, and capture its output. " +
      "WARNING: a shortcut can do anything the user can do: send messages or emails, control the connected home (HomeKit), write to Health, change or delete files, call web services, and more. " +
      "You MUST ask the user for explicit agreement, naming the shortcut, before calling this tool, then pass confirm=true. " +
      "Running a shortcut may open a window or a permission prompt on the user's screen. " +
      "Available only when apps.shortcuts.allowRun is true (and, if apps.shortcuts.allowed is non-empty, only for the shortcuts named there); not listed in read-only mode. " +
      "Output: text (bounded by maxChars) or, with output='file', a file kept in a private temporary folder (path, type, size returned). Default timeout 60 s, max 600 s.",
    inputSchema: {
      shortcut: z.string().min(1).max(500).describe("Exact name (case-insensitive) or identifier of the shortcut."),
      confirm: z.boolean().describe("Must be true. Set it only after the user explicitly agreed to run this specific shortcut."),
      input: z.string().max(200000).optional().describe("Text given to the shortcut as input. Exclusive with inputPath."),
      inputPath: z.string().max(1000).optional().describe("Absolute path of an existing file given to the shortcut as input. Exclusive with input."),
      output: z.enum(["text", "file"]).default("text").describe("text: return the shortcut output as text (a binary output is kept as a file). file: keep the output as a file and return its path, type and size."),
      outputType: z.string().max(200).optional().describe("Output type as a Universal Type Identifier, e.g. public.plain-text."),
      timeoutSeconds: z.number().int().min(1).max(600).default(60).describe("Kill the shortcut after this many seconds (1-600, default 60)."),
      maxChars: z.number().int().min(100).max(200000).default(20000).describe("Maximum characters of text output returned (100-200000, default 20000)."),
    },
    annotations: { title: "Run a shortcut", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    write: true,
    enabledWhen: (config) => sc(config).allowRun === true,
    async handler(a, ctx) {
      const { allowRun, allowed } = sc(ctx.config);
      if (!allowRun) return refuse("run_disabled", "Running shortcuts is disabled. Set apps.shortcuts.allowRun to true in the configuration.");
      if (a.confirm !== true) return refuse("confirmation_required", "confirm must be true, and only after the user explicitly agreed to run this shortcut.");
      if (a.shortcut.startsWith("-")) return refuse("invalid_input", "The shortcut name or identifier must not start with '-'.");
      if (a.input !== undefined && a.inputPath !== undefined) return refuse("invalid_input", "Give either input or inputPath, not both.");
      if (a.outputType !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.\-]*$/.test(a.outputType)) return refuse("invalid_input", "outputType must be a Universal Type Identifier such as public.plain-text.");
      if (a.inputPath !== undefined) {
        if (!isAbsolute(a.inputPath)) return refuse("invalid_input", "inputPath must be an absolute path.");
        let st;
        try { st = statSync(a.inputPath); } catch { return refuse("invalid_input", "inputPath does not exist."); }
        if (!st.isFile()) return refuse("invalid_input", "inputPath must be a regular file.");
      }

      // Resolve the target in the real library so the allow-list applies to the actual name, whatever the caller typed.
      const all = await listAll(deps);
      if (!Array.isArray(all)) return all.spawnError ? cliUnavailable(all) : refuse("shortcuts_failed", `shortcuts list failed (exit ${all.code}).`);
      const wanted = a.shortcut.toLowerCase();
      const byId = all.filter((s) => s.id !== null && s.id.toLowerCase() === wanted);
      const found = byId.length ? byId : all.filter((s) => s.name.toLowerCase() === wanted);
      if (found.length === 0) return refuse("not_found", "No shortcut with this exact name or identifier. Use shortcuts_list.");
      if (found.length > 1) return refuse("ambiguous", "Several shortcuts share this name; use the identifier from shortcuts_list.", { candidates: found.map((s) => ({ id: s.id, folder: s.folder })) });
      const target = found[0]!;
      if (allowed.length > 0 && !allowed.some((n) => n.toLowerCase() === target.name.toLowerCase())) {
        return refuse("not_allowed", `The shortcut "${target.name}" is not in apps.shortcuts.allowed.`);
      }

      const root = deps.tmpRoot ?? tmpdir();
      mkdirSync(root, { recursive: true });
      const dir = mkdtempSync(join(root, "icloud-mcp-shortcuts-"));
      chmodSync(dir, 0o700);
      const inDir = join(dir, "in");
      const outDir = join(dir, "out");
      mkdirSync(inDir, { mode: 0o700 });
      mkdirSync(outDir, { mode: 0o700 });
      const outPath = join(outDir, "output");
      let keep = false;
      try {
        const args = ["run", target.id ?? target.name];
        let inputPath = a.inputPath;
        if (a.input !== undefined) { inputPath = join(inDir, "input.txt"); writeFileSync(inputPath, a.input, { mode: 0o600 }); }
        if (inputPath) args.push("--input-path", inputPath);
        args.push("--output-path", outPath);
        if (a.outputType) args.push("--output-type", a.outputType);

        const started = Date.now();
        const r = await runCli(deps, args, a.timeoutSeconds * 1000);
        const durationMs = Date.now() - started;
        if (r.spawnError) return cliUnavailable(r);
        if (r.timedOut) return refuse("timeout", `The shortcut did not finish within ${a.timeoutSeconds} s and was killed. It may have partly run.`, { timeoutSeconds: a.timeoutSeconds });
        if (r.code !== 0) return refuse("shortcut_failed", `The shortcut exited with code ${r.code}: ${r.stderr.trim().slice(0, 500) || "no error message"}`, { exitCode: r.code });

        const produced = readdirSync(outDir).map((n) => join(outDir, n)).filter((p) => statSync(p).isFile());
        const base = { shortcut: target.name, id: target.id, durationMs };
        if (produced.length === 0) {
          const t = r.stdout;
          const clipped = t.length > a.maxChars;
          return ok({ ...base, output: "text", text: clipped ? t.slice(0, a.maxChars) : t, truncated: clipped }, `Ran "${target.name}" in ${durationMs} ms.${t ? `\n${clipped ? t.slice(0, a.maxChars) + "\n[truncated]" : t}` : " No output."}`);
        }
        const file = produced[0]!;
        const size = statSync(file).size;
        const head = readHead(file, Math.min(size, a.maxChars * 4 + 4));
        const binary = head.includes(0);
        if (a.output === "text" && !binary) {
          const text = head.toString("utf8");
          const clipped = size > head.length || text.length > a.maxChars;
          const shown = text.length > a.maxChars ? text.slice(0, a.maxChars) : text;
          return ok({ ...base, output: "text", text: shown, truncated: clipped, size }, `Ran "${target.name}" in ${durationMs} ms.\n${shown}${clipped ? "\n[truncated]" : ""}`);
        }
        keep = true;
        const type = a.outputType ?? (await mimeOf(file));
        return ok({ ...base, output: "file", path: file, type, size, directory: dir }, `Ran "${target.name}" in ${durationMs} ms. Output file: ${file} (${type}, ${size} bytes). It stays in a private temporary folder until removed.`);
      } finally {
        if (!keep) rmSync(dir, { recursive: true, force: true });
        else rmSync(inDir, { recursive: true, force: true });
      }
    },
  });

  return [list, folders, run];
}

function readHead(path: string, n: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(n);
    const got = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally { closeSync(fd); }
}

function mimeOf(path: string): Promise<string> {
  return new Promise((resolve) => {
    execFile("/usr/bin/file", ["-b", "--mime-type", path], { env: { PATH: "/usr/bin:/bin" }, timeout: 5000, encoding: "utf8" }, (err, out) => resolve(err ? "application/octet-stream" : out.trim() || "application/octet-stream"));
  });
}

/** Build the module around a CLI path (tests inject a fake script). */
export function createShortcutsModule(deps: ShortcutsDeps): AppModule {
  const m: AppModule = {
    id: "shortcuts",
    title: "Shortcuts",
    tools: buildTools(deps),
    async status(config): Promise<ModuleStatus> {
      // Passive: only a file test. The CLI is never started here.
      if (!existsSync(deps.cli)) return { app: "shortcuts", available: false, permission: "not_required", detail: `${deps.cli} not found (macOS 12 or later required).` };
      const { allowRun, allowed } = sc(config);
      const detail = allowRun
        ? `Listing available. Running shortcuts is enabled${allowed.length ? ` for ${allowed.length} allowed shortcut(s)` : " for any shortcut"}.`
        : "Listing available. Running shortcuts is disabled (set apps.shortcuts.allowRun to true to enable shortcuts_run).";
      return { app: "shortcuts", available: true, permission: "not_required", detail };
    },
  };
  m.tools.push(statusTool("shortcuts", () => m));
  return m;
}

export const module: AppModule = createShortcutsModule({ cli: DEFAULT_CLI });
