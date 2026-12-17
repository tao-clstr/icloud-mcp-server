// Pages, Numbers and Keynote module. Reading is done directly on the document files (no app is launched):
// Spotlight (mdfind) to find documents, the .iwa archives (snappy + protobuf) for text, preview.jpg for a picture.
// Only iwork_export drives the app (AppleScript), and it is off unless apps.iwork.allowExport is true. See DESIGN.md.
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../../config.js";
import { InvalidInputError, NotFoundError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule } from "../types.js";
import { APPS, appForPath, expandHome, findDocuments, sizeOf, type IworkApp } from "./find.js";
import { exportDocument, FORMATS, resolveExportDir } from "./export.js";
import { openIworkPackage, type IworkPackage } from "./package.js";
import { jpegSize, readDocumentText } from "./text.js";

const MAX_IWA_BYTES = 256 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const PREVIEW_NAMES = ["preview.jpg", "QuickLook/Preview.jpg", "preview-web.jpg"];
const NUMBERS_LIMITS =
  "Numbers: only the table string table (every distinct text cell value, without cell position) is read. Numeric cells, formulas and the grid layout are not decoded: the cell storage format is binary and changes between versions.";
const ORDER_NOTE =
  "Text is in file order: Document, then Slide files by number, then Tables. For Keynote the slide order is the order of the slide files, which may differ from the on-screen order; template/layout text can be included.";

/** The export gate. appConfig.allowExport is not declared in config.ts yet, so it is read defensively. */
export function exportAllowed(appConfig: unknown): boolean {
  return typeof appConfig === "object" && appConfig !== null && (appConfig as Record<string, unknown>).allowExport === true;
}
function configExportEnabled(config: AppConfig): boolean {
  return exportAllowed((config.apps as Record<string, unknown>).iwork);
}

function resolveDoc(path: string): { path: string; app: IworkApp } {
  const p = resolve(expandHome(path));
  const app = appForPath(p);
  if (!existsSync(p)) throw new NotFoundError("document not found (a file still downloading from iCloud may be listed but unreadable)");
  return { path: p, app };
}

function withPackage<T>(path: string, fn: (pkg: IworkPackage) => T): T {
  const pkg = openIworkPackage(path);
  try { return fn(pkg); } finally { pkg.close(); }
}

/** Convert a plist (binary or XML) to JSON with plutil, reading from stdin. Returns null when it cannot be parsed. */
function plistToJson(data: Buffer): Promise<unknown> {
  return new Promise((res) => {
    const child = execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { timeout: 10000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return res(null);
      try { res(JSON.parse(stdout)); } catch { res(null); }
    });
    child.stdin?.end(data);
  });
}

function scalarProps(o: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (typeof o !== "object" || o === null || Array.isArray(o)) return out;
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const pathField = z.string().min(1).max(4096).describe("Path of a .pages, .numbers or .key document (package folder or single file). ~ is expanded.");

const tools = [
  defineTool({
    name: "iwork_find",
    title: "Find Pages, Numbers and Keynote documents",
    description:
      "Find Pages, Numbers and Keynote documents with Spotlight (mdfind). By default searches iCloud Drive and the Pages/Numbers/Keynote iCloud containers; scope=all searches the whole Spotlight index; folder restricts to one directory. " +
      "Returns path, name, app, package or file, size in bytes, modified and created dates (ISO 8601 UTC). Only documents Spotlight has indexed are found. Page with offset/limit. Read-only; does not launch any app.",
    inputSchema: {
      app: z.enum(["pages", "numbers", "keynote", "any"]).default("any").describe("Restrict to one app."),
      name: z.string().max(200).optional().describe("Case-insensitive substring of the file name."),
      folder: z.string().max(4096).optional().describe("Search only inside this directory (overrides scope)."),
      scope: z.enum(["icloud", "all"]).default("icloud").describe("icloud = iCloud Drive and iWork containers (default), all = everywhere Spotlight indexes."),
      sort: z.enum(["modified", "name", "size"]).default("modified").describe("modified = newest first, name = A-Z, size = largest first."),
      limit: z.number().int().min(1).max(200).default(25).describe("Maximum results (1-200, default 25)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Results to skip, for paging."),
    },
    annotations: { title: "Find iWork documents", ...READ },
    write: false,
    async handler(args) {
      const apps: IworkApp[] = args.app === "any" ? ["pages", "numbers", "keynote"] : [args.app];
      const res = await findDocuments({ apps, name: args.name, folder: args.folder, scope: args.scope, sort: args.sort, limit: args.limit, offset: args.offset });
      const lines = res.documents.map((d) => `${d.path} | ${d.app} ${d.kind} | ${d.sizeBytes} B | modified ${d.modified ?? "?"}`);
      return ok({ ...res }, `${res.documents.length} of ${res.total} document(s)${res.hasMore ? " (more: use offset)" : ""} in ${res.elapsedMs} ms\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "iwork_get_info",
    title: "Get iWork document info",
    description:
      "Describe a Pages, Numbers or Keynote document without opening the app: app, package or zip, size, dates, properties from Metadata/Properties.plist, whether a preview exists, and the slide count for Keynote (number of slide archives, approximate). " +
      "Page counts (Pages) and sheet counts (Numbers) are not stored in a readable form and are returned as null. Read-only.",
    inputSchema: { path: pathField },
    annotations: { title: "Get iWork document info", ...READ },
    write: false,
    async handler(args) {
      const { path, app } = resolveDoc(args.path);
      const st = statSync(path);
      const info = await (async () => {
        const pkg = openIworkPackage(path);
        try {
          const iwa = pkg.names.filter((n) => n.startsWith("Index/") && n.endsWith(".iwa"));
          const props = pkg.has("Metadata/Properties.plist") ? scalarProps(await plistToJson(pkg.read("Metadata/Properties.plist", 4 * 1024 * 1024))) : {};
          let history: unknown = null;
          if (pkg.has("Metadata/BuildVersionHistory.plist")) history = await plistToJson(pkg.read("Metadata/BuildVersionHistory.plist", 4 * 1024 * 1024));
          const preview = PREVIEW_NAMES.find((n) => pkg.has(n)) ?? null;
          let previewSize: { width: number; height: number } | null = null;
          if (preview) { try { previewSize = jpegSize(pkg.read(preview, MAX_PREVIEW_BYTES)); } catch { /* too large */ } }
          return {
            format: pkg.kind === "zip" ? "single-file (zip)" : "package (folder)",
            properties: props,
            lastSavedBy: Array.isArray(history) && history.length > 0 ? String(history[history.length - 1]).slice(0, 100) : null,
            archiveCount: iwa.length,
            slideCountApprox: app === "keynote" ? iwa.filter((n) => /^Index\/Slide(-\d+)?\.iwa$/.test(n)).length : null,
            pageCount: null,
            sheetCount: null,
            hasPreview: preview !== null,
            previewPixels: previewSize,
            dataFiles: pkg.kind === "directory" ? undefined : pkg.names.filter((n) => n.startsWith("Data/")).length,
          };
        } finally { pkg.close(); }
      })();
      const data = {
        path, name: path.slice(path.lastIndexOf("/") + 1), app: APPS[app].appName, sizeBytes: sizeOf(path),
        modified: st.mtime.toISOString(), created: st.birthtimeMs > 0 ? st.birthtime.toISOString() : null,
        ...info,
        notes: ["pageCount and sheetCount are null: not stored in a form that can be read reliably without the app.", ...(app === "keynote" ? ["slideCountApprox counts Slide archives and may include layout slides."] : [])],
      };
      return ok({ ...data });
    },
  }),
  defineTool({
    name: "iwork_read_text",
    title: "Read text of an iWork document",
    description:
      "Extract the text of a Pages, Numbers or Keynote document straight from its .iwa archives (no app launched): body, text boxes, shapes, slide text. Text only, no formatting, images or comments. " +
      `${ORDER_NOTE} ${NUMBERS_LIMITS} ` +
      "Bounded by maxChars (default 20000, max 200000); use offset to continue; truncation is reported. Encrypted (password) documents cannot be read. Read-only.",
    inputSchema: {
      path: pathField,
      maxChars: z.number().int().min(100).max(200000).default(20000).describe("Maximum characters returned (default 20000)."),
      offset: z.number().int().min(0).max(100000000).default(0).describe("Character offset to start from, for paging."),
    },
    annotations: { title: "Read iWork text", ...READ },
    write: false,
    async handler(args) {
      const { path, app } = resolveDoc(args.path);
      const r = withPackage(path, (pkg) => {
        return readDocumentText(pkg, MAX_IWA_BYTES);
      });
      const slice = r.text.slice(args.offset, args.offset + args.maxChars);
      const truncated = args.offset + args.maxChars < r.text.length;
      const data = {
        path, app: APPS[app].appName, totalChars: r.text.length, returnedChars: slice.length, offset: args.offset, truncated,
        nextOffset: truncated ? args.offset + args.maxChars : null, archivesRead: r.fileCount - r.skippedCount, archivesSkipped: r.skippedCount, textBlocks: r.storageCount, numbersStrings: r.tableStringCount,
        limitations: app === "numbers" ? NUMBERS_LIMITS : ORDER_NOTE,
        text: slice,
      };
      return ok({ ...data }, `${truncated ? `[${slice.length} of ${r.text.length} characters, continue with offset=${data.nextOffset}]\n` : ""}${slice === "" ? "(no text found)\n" : slice}\n\n${data.limitations}`);
    },
  }),
  defineTool({
    name: "iwork_get_preview",
    title: "Get iWork document preview image",
    description:
      "Return the preview image stored in a Pages, Numbers or Keynote document (preview.jpg) as an image, with its pixel size and byte size. It shows the FIRST page, sheet or slide only, at low resolution. Nothing is written to disk. Read-only; no app launched.",
    inputSchema: { path: pathField },
    annotations: { title: "Get iWork preview", ...READ },
    write: false,
    async handler(args): Promise<CallToolResult> {
      const { path } = resolveDoc(args.path);
      const { name, bytes } = withPackage(path, (pkg) => {
        const n = PREVIEW_NAMES.find((x) => pkg.has(x));
        if (!n) throw new NotFoundError("this document has no preview image");
        return { name: n, bytes: pkg.read(n, MAX_PREVIEW_BYTES) };
      });
      const size = jpegSize(bytes);
      const meta = { path, entry: name, bytes: bytes.length, width: size?.width ?? null, height: size?.height ?? null, note: "First page/sheet/slide only." };
      return {
        content: [
          { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" },
          { type: "text", text: `Preview of the first page/sheet/slide: ${meta.width ?? "?"}x${meta.height ?? "?"} px, ${bytes.length} bytes.` },
        ],
        structuredContent: meta,
      };
    },
  }),
  defineTool({
    name: "iwork_export",
    title: "Export an iWork document via its app",
    description:
      "Export a Pages, Numbers or Keynote document to another format by driving the app with AppleScript. This LAUNCHES the app and opens a window on screen; the document is closed without saving and the source is never modified. " +
      `Formats: Pages ${Object.keys(FORMATS.pages).join("/")}, Numbers ${Object.keys(FORMATS.numbers).join("/")}, Keynote ${Object.keys(FORMATS.keynote).join("/")}. ` +
      "The result is written only into the configured export directory (apps.iwork.exportDir) under a new name, never overwriting. Needs apps.iwork.allowExport=true and the Automation permission for the app.",
    inputSchema: {
      path: pathField,
      format: z.string().min(2).max(10).describe("Target format: pdf, docx, txt, rtf, epub (Pages); pdf, xlsx, csv (Numbers); pdf, pptx (Keynote)."),
    },
    annotations: { title: "Export iWork document", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    enabledWhen: configExportEnabled,
    async handler(args, ctx) {
      if (!exportAllowed(ctx.appConfig)) throw new InvalidInputError("iwork_export is disabled: set apps.iwork.allowExport to true.");
      const res = await exportDocument(args.path, args.format, ctx.appConfig.exportDir);
      return ok({ ...res }, `Exported to ${res.outputPath}${res.bytes !== undefined ? ` (${res.bytes} bytes)` : ""}. ${res.note}`);
    },
  }),
];

export const module: AppModule = {
  id: "iwork",
  title: "Pages, Numbers and Keynote",
  tools,
  async status(config) {
    // Passive: file checks only. Never launches an app, never triggers a prompt.
    const installed = (Object.keys(APPS) as IworkApp[]).filter((a) => [`/Applications/${APPS[a].appName}.app`, `${homedir()}/Applications/${APPS[a].appName}.app`].some((p) => existsSync(p)));
    const exportOn = exportAllowed((config.apps as Record<string, unknown>).iwork);
    return {
      app: "iwork",
      available: true,
      permission: "not_required",
      detail: `Reading needs no app: documents are parsed from their files (iCloud Drive paths may need Full Disk Access for the terminal). Installed apps: ${installed.length ? installed.map((a) => APPS[a].appName).join(", ") : "none found"}. Export ${exportOn ? `enabled, directory ${resolveExportDir((config.apps as Record<string, Record<string, unknown>>).iwork?.exportDir)}` : "disabled (apps.iwork.allowExport is not true)"}.`,
      fix: exportOn ? "Export needs System Settings > Privacy & Security > Automation for the terminal to control the app." : undefined,
    };
  },
};
module.tools.push(statusTool("iwork", () => module));
