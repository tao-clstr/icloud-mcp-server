// Export through the iWork app itself (AppleScript). This LAUNCHES the app and shows a window on screen,
// which is why the tool is write:true and gated by apps.iwork.allowExport. The document is closed without saving.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { InvalidInputError } from "../../lib/errors.js";
import { isDryRun, runAppleScript } from "../../lib/osascript.js";
import { APPS, appForPath, expandHome, type IworkApp } from "./find.js";

/** format -> [AppleScript export-format enumerator, file extension]. Enumerators are fixed here, never built from input. */
export const FORMATS: Record<IworkApp, Record<string, [string, string]>> = {
  pages: { pdf: ["PDF", "pdf"], docx: ["Microsoft Word", "docx"], txt: ["unformatted text", "txt"], rtf: ["RTF", "rtf"], epub: ["EPUB", "epub"] },
  numbers: { pdf: ["PDF", "pdf"], xlsx: ["Microsoft Excel", "xlsx"], csv: ["CSV", "csv"] },
  keynote: { pdf: ["PDF", "pdf"], pptx: ["Microsoft PowerPoint", "pptx"] },
};

export function exportScript(app: IworkApp, enumerator: string): string {
  const appName = APPS[app].appName;
  return [
    "on run argv",
    "  set inFile to POSIX file (item 1 of argv)",
    "  set outFile to POSIX file (item 2 of argv)",
    `  tell application "${appName}"`,
    "    set theDoc to open inFile",
    "    try",
    `      export theDoc to outFile as ${enumerator}`,
    "    on error errMsg number errNum",
    "      try",
    "        close theDoc saving no",
    "      end try",
    "      error errMsg number errNum",
    "    end try",
    "    close theDoc saving no",
    "  end tell",
    '  return "ok"',
    "end run",
  ].join("\n");
}

export function resolveExportDir(configured?: unknown): string {
  const raw = typeof configured === "string" && configured.trim() !== "" ? configured.trim() : join(tmpdir(), "apple-mcp-iwork-export");
  return resolve(expandHome(raw));
}

/** First free path "<dir>/<name>.<ext>", then "<name>-1.<ext>"... Never overwrites. */
function freePath(dir: string, stem: string, ext: string): string {
  for (let i = 0; i < 1000; i++) {
    const p = join(dir, `${stem}${i === 0 ? "" : `-${i}`}.${ext}`);
    if (!existsSync(p)) return p;
  }
  throw new InvalidInputError("too many files with that name in the export directory");
}

export interface ExportResult { dryRun?: boolean; outputPath: string; format: string; app: string; bytes?: number; note: string }

export async function exportDocument(path: string, format: string, exportDirConfig: unknown): Promise<ExportResult> {
  const src = resolve(expandHome(path));
  if (!existsSync(src)) throw new InvalidInputError("document not found");
  const app = appForPath(src);
  const fmt = FORMATS[app][format.toLowerCase()];
  if (!fmt) throw new InvalidInputError(`format "${format}" is not available for ${APPS[app].appName}. Available: ${Object.keys(FORMATS[app]).join(", ")}`);
  const dir = resolveExportDir(exportDirConfig);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stem = basename(src, extname(src)).replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 100) || "document";
  const out = freePath(dir, stem, fmt[1]);
  const res = await runAppleScript(exportScript(app, fmt[0]), [src, out], { timeoutMs: 180000 });
  const note = `${APPS[app].appName} was launched to export and the document was closed without saving. The source document was not modified.`;
  if (isDryRun()) return { dryRun: true, outputPath: out, format: format.toLowerCase(), app: APPS[app].appName, note: "dry run: nothing executed" };
  if (!existsSync(out)) throw new Error(`The export script finished (${typeof res === "string" ? res : "no output"}) but ${out} was not created. The app may have been blocked by a permission dialog or a sandbox restriction on the folder.`);
  return { outputPath: out, format: format.toLowerCase(), app: APPS[app].appName, bytes: statSync(out).size, note };
}
