// Notes module: tools on top of a pluggable NotesBackend (`apps.notes.backend`, default "native").
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { InvalidInputError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus, type ToolContext } from "../types.js";
import type { NotesBackend, NoteSummary } from "./backend.js";
import { createNativeBackend } from "./native.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const ID_HELP = "Note id as returned by notes_list / notes_search (a UUID). The AppleScript form x-coredata://.../ICNote/pN is also accepted.";
const LAG_NOTE = "Reads come from the Notes database, which can lag a few seconds behind a write, so a note just created or changed may not show up immediately.";

/** Pick the backend named by the notes sub-config. Only "native" exists today; add new ones here. */
export function createBackend(appConfig: Record<string, unknown>): NotesBackend {
  const name = typeof appConfig.backend === "string" ? appConfig.backend : "native";
  if (name !== "native") throw new InvalidInputError(`Unknown Notes backend "${name}". Supported: native.`);
  const dbPath = (typeof appConfig.dbPath === "string" && appConfig.dbPath) || process.env.APPLE_MCP_NOTES_DB || undefined;
  const exportDir = typeof appConfig.exportDir === "string" && appConfig.exportDir ? appConfig.exportDir : undefined;
  return createNativeBackend({ dbPath, exportDir });
}

function backendOf(ctx: ToolContext): NotesBackend {
  return createBackend(ctx.appConfig);
}

function line(n: NoteSummary): string {
  return `- ${n.title || "(untitled)"} [${n.account}/${n.folder}] modified ${n.modifiedAt ?? "?"}${n.locked ? " (locked)" : ""} id=${n.id}`;
}

const limitField = z.number().int().min(1).max(100).default(20).describe("Maximum number of results (1-100, default 20).");
const offsetField = z.number().int().min(0).max(100000).default(0).describe("Number of results to skip, for pagination (default 0).");
const folderField = z.string().min(1).max(500).optional().describe("Only notes in this folder (folder name, case-insensitive, or folder id from notes_list_folders).");
const accountField = z.string().min(1).max(200).optional().describe('Only notes in this account, e.g. "iCloud" or "On My Mac" (see notes_list_folders).');

export const module: AppModule = {
  id: "notes",
  title: "Notes",
  tools: [],
  async status(config: AppConfig): Promise<ModuleStatus> {
    try {
      const s = await createBackend(config.apps.notes as unknown as Record<string, unknown>).status();
      return { app: "notes", available: s.available, permission: s.permission, detail: s.detail, fix: s.fix };
    } catch (err) {
      return { app: "notes", available: false, permission: "unknown", detail: (err as Error).message };
    }
  },
};

module.tools.push(
  statusTool("notes", () => module),

  defineTool({
    name: "notes_list_folders",
    title: "List Notes folders",
    description:
      "List the folders of Apple Notes with their account (for example iCloud or On My Mac), full path for nested folders, and note count. Excludes Recently Deleted. Use the folder name or id and the account name as filters in the other notes tools.",
    inputSchema: {},
    annotations: { title: "List Notes folders", ...READ },
    write: false,
    async handler(_args, ctx) {
      const folders = await backendOf(ctx).listFolders();
      return ok({ folders }, folders.length === 0 ? "No folders." : folders.map((f) => `- ${f.account}/${f.path} (${f.noteCount} notes) id=${f.id}`).join("\n"));
    },
  }),

  defineTool({
    name: "notes_list",
    title: "List notes",
    description:
      "List notes (summaries only: id, title, snippet, folder, account, created and modified dates in ISO 8601 UTC, locked flag), newest first, optionally restricted to a folder and/or account. Paginated with limit (default 20, max 100) and offset; `total` is the exact count. Excludes Recently Deleted. Locked (password-protected) notes are listed without a snippet. Use notes_read for the content. " + LAG_NOTE,
    inputSchema: {
      folder: folderField,
      account: accountField,
      sort: z.enum(["modified", "created"]).default("modified").describe("Sort newest first by last modification (default) or creation date."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List notes", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = await backendOf(ctx).listNotes(args);
      return ok({ ...page }, `${page.items.length} of ${page.total} notes (offset ${page.offset})${page.hasMore ? ", more available" : ""}\n${page.items.map(line).join("\n")}`);
    },
  }),

  defineTool({
    name: "notes_search",
    title: "Search notes",
    description:
      "Search notes by title and body text. All words of the query must appear (case and accent insensitive). Returns summaries with where it matched (title or body) and a short excerpt, newest modified first, paginated (limit default 20, max 100). Scans at most the 5000 most recently modified notes; `scanCapped` tells when that limit was hit. Locked notes match on title only. Excludes Recently Deleted. " + LAG_NOTE,
    inputSchema: {
      query: z.string().min(1).max(500).describe("Words to look for; every word must appear in the title or body."),
      folder: folderField,
      account: accountField,
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "Search notes", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = await backendOf(ctx).searchNotes(args);
      return ok({ ...page }, `${page.items.length} matches (scanned ${page.scanned})${page.hasMore ? ", more available" : ""}\n${page.items.map((h) => `${line(h)}${h.excerpt ? `\n    ${h.excerpt}` : ""}`).join("\n")}`);
    },
  }),

  defineTool({
    name: "notes_read",
    title: "Read a note",
    description:
      "Read one note by id: title, folder, account, created/modified dates (ISO 8601 UTC), body as plain text and as simple markdown (headings, bold/italic, lists, checkboxes, links), and the list of attachments (name, type, size in bytes; no file content). Locked (password-protected) notes return locked=true and no body; this tool never tries to unlock them. Long bodies are cut at maxChars (see `truncated` and `textLength`). " + LAG_NOTE,
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      format: z.enum(["both", "text", "markdown"]).default("both").describe("Which body rendering to return: plain text, markdown, or both (default). With both, maxChars is capped at 25000."),
      maxChars: z.number().int().min(100).max(50000).default(20000).describe("Maximum characters of body returned per rendering (default 20000, max 50000; 25000 when format is both)."),
    },
    annotations: { title: "Read a note", ...READ },
    write: false,
    async handler(args, ctx) {
      const limit = args.format === "both" ? Math.min(args.maxChars, 25000) : args.maxChars;
      const n = await backendOf(ctx).readNote(args.id, limit);
      if (args.format === "text") n.markdown = null;
      if (args.format === "markdown") n.text = null;
      const head = `${n.title || "(untitled)"}\n[${n.account}/${n.folder}] created ${n.createdAt ?? "?"}, modified ${n.modifiedAt ?? "?"}${n.locked ? " (locked: content not available)" : ""}`;
      const att = n.attachments.length ? `\nAttachments: ${n.attachments.map((a) => `${a.name ?? "unnamed"} (${a.type ?? "unknown"}${a.size !== null ? `, ${a.size} bytes` : ""})`).join("; ")}` : "";
      const shown = n.markdown ?? n.text;
      const body = shown !== null ? `\n\n${shown}${n.truncated ? "\n[truncated]" : ""}` : n.bodyError ? `\n\n${n.bodyError}` : "";
      return ok({ ...n }, `${head}${att}${body}`);
    },
  }),

  defineTool({
    name: "notes_create",
    title: "Create a note",
    description:
      "Create a new note in Apple Notes (via AppleScript). `title` becomes the first line (heading); `body` is plain text, one paragraph per line (no HTML or markdown is interpreted). Optionally choose the folder and account; default is the default folder of the default account. Returns the new note id when available (it can be null right after creation because the database may lag; find the note with notes_list). The first write may trigger a macOS Automation prompt for Notes. Never deletes or overwrites anything.",
    inputSchema: {
      title: z.string().min(1).max(500).describe("Note title (single line)."),
      body: z.string().max(200000).default("").describe("Note content as plain text; line breaks start new paragraphs."),
      folder: folderField.describe("Destination folder name (default: the account's default folder)."),
      account: accountField.describe('Destination account, e.g. "iCloud" (default: the default account).'),
    },
    annotations: { title: "Create a note", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const r = await backendOf(ctx).createNote(args);
      return ok({ ...r }, r.dryRun ? "Dry run: note not created." : `Note created${r.id ? ` (id ${r.id})` : " (id not yet visible in the database; use notes_list)"}.`);
    },
  }),

  defineTool({
    name: "notes_update",
    title: "Replace a note's body",
    description:
      "Replace the whole body of an existing note with new plain text (previous content is lost). Optionally change the title; if omitted the current title is kept. Refuses locked notes, and refuses notes that have attachments unless dropAttachments is true (replacing the body removes them). To add text without losing content use notes_append. " + LAG_NOTE,
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      title: z.string().min(1).max(500).optional().describe("New title; omit to keep the current one."),
      body: z.string().max(200000).describe("New body as plain text; replaces the previous body entirely."),
      dropAttachments: z.boolean().default(false).describe("Set true to allow replacing the body of a note that has attachments (they will be removed)."),
    },
    annotations: { title: "Replace a note's body", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const r = await backendOf(ctx).updateNote(args);
      return ok({ ...r }, r.dryRun ? "Dry run: note not modified." : `Note updated (id ${r.id ?? args.id}).`);
    },
  }),

  defineTool({
    name: "notes_append",
    title: "Append text to a note",
    description:
      "Add plain text at the end of an existing note without changing the rest. Refuses locked notes and notes with attachments (appending rewrites the body and would duplicate attachments). " + LAG_NOTE,
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      text: z.string().min(1).max(200000).describe("Text to add; line breaks start new paragraphs."),
    },
    annotations: { title: "Append text to a note", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const r = await backendOf(ctx).appendToNote(args);
      return ok({ ...r }, r.dryRun ? "Dry run: note not modified." : `Text appended (id ${r.id ?? args.id}).`);
    },
  }),

  defineTool({
    name: "notes_move",
    title: "Move a note to another folder",
    description:
      "Move a note to another folder (and optionally another account). Content is unchanged. Refuses locked notes. The destination folder must already exist (see notes_list_folders). " + LAG_NOTE,
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      folder: z.string().min(1).max(500).describe("Destination folder name."),
      account: accountField.describe("Destination account; omit to search the folder name in all accounts."),
    },
    annotations: { title: "Move a note", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const r = await backendOf(ctx).moveNote(args);
      return ok({ ...r }, r.dryRun ? "Dry run: note not moved." : `Note moved (id ${r.id ?? args.id}).`);
    },
  }),

  // ---- read-only extras (sharing, attachment files, tables, tags, pinned) --------------------------------------------

  defineTool({
    name: "notes_list_shared",
    title: "List shared notes and folders",
    description:
      "List shared folders and shared notes (iCloud collaboration): who owns the share, the participants (name, email or phone when Notes knows them, permission read_write / read_only, acceptance pending / accepted / removed, role) and whether the signed-in user owns it (`ownedByMe`; false means shared with you). Notes inside a shared folder are listed with viaFolder=true and the folder's participants. The share link itself is never returned, only `hasShareUrl` and what anyone with the link may do (`publicPermission`). Read from NoteStore.sqlite (the CloudKit share record); `sharing` is null with `sharingError` if a record cannot be decoded. Excludes Recently Deleted. Paginated (limit default 20, max 100).",
    inputSchema: {
      kind: z.enum(["all", "notes", "folders"]).default("all").describe("Only shared folders, only shared notes (including those shared through their folder), or both (default)."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List shared notes and folders", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = await backendOf(ctx).listShared(args);
      const who = (p: { name: string | null; email: string | null; phone: string | null }): string => p.name ?? p.email ?? p.phone ?? "unknown";
      const text = page.items.map((i) => {
        const sh = i.sharing;
        const parts = sh ? sh.participants.map((p) => `${who(p)} (${p.role === "owner" ? "owner, " : ""}${p.permission}, ${p.acceptance}${p.isCurrentUser ? ", you" : ""})`).join("; ") : i.sharingError ?? "";
        return `- ${i.kind} ${i.title || "(untitled)"} [${i.account}/${i.folder}]${i.viaFolder ? " via folder" : ""}${sh ? (sh.ownedByMe === true ? " shared by you" : sh.ownedByMe === false ? " shared with you" : "") : ""} id=${i.id}\n    ${parts}`;
      });
      return ok({ ...page }, `${page.items.length} of ${page.total ?? "?"} shared items (offset ${page.offset})${page.hasMore ? ", more available" : ""}\n${text.join("\n")}`);
    },
  }),

  defineTool({
    name: "notes_list_attachments",
    title: "List a note's attachments",
    description:
      "List the attachments of one note with the identifiers and positions the other attachment tools need: position (1-based, same order as notes_read), id, name, UTI type, size, kind (image, table, pdf, audio, video, other) and hasFile (an original file exists on this Mac). Tables and drawings have no file (read tables with notes_read_table). Locked notes return locked=true and nothing else.",
    inputSchema: { id: z.string().min(1).max(500).describe(ID_HELP) },
    annotations: { title: "List a note's attachments", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = await backendOf(ctx).listAttachments(args.id);
      return ok({ ...r }, r.locked ? "Note is locked: attachments are not available." : `${r.attachments.length} attachments\n${r.attachments.map((a) => `${a.index}. ${a.name ?? "unnamed"} (${a.kind}, ${a.type ?? "unknown"}${a.size !== null ? `, ${a.size} bytes` : ""}${a.hasFile ? "" : ", no file"}) id=${a.id}`).join("\n")}`);
    },
  }),

  defineTool({
    name: "notes_export_attachment",
    title: "Export a note attachment",
    description:
      "Copy the original file of one attachment (image, PDF, audio...) into the server's export folder (apps.notes.exportDir, or a dedicated private temp folder, mode 0700, by default) and return its path, MIME type and size. Never writes anywhere else; fileName must be a plain name; an existing file is never overwritten (a numeric suffix is added). The source is read only from inside the Notes container. Refuses locked notes. Does not modify Notes. Tables have no file: use notes_read_table.",
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      attachment: z.string().min(1).max(200).describe("Attachment id or 1-based position, from notes_list_attachments."),
      fileName: z.string().min(1).max(120).optional().describe("Optional plain file name, no directories; the original extension is added if missing."),
      maxBytes: z.number().int().min(1).max(1_000_000_000).default(50 * 1024 * 1024).describe("Refuse files bigger than this many bytes (default 50 MiB)."),
    },
    // Creates a file in the export folder only; never overwrites and never touches Notes data.
    annotations: { title: "Export a note attachment", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const r = await backendOf(ctx).exportAttachment(args);
      return ok({ ...r }, `Exported to ${r.path} (${r.mimeType ?? "unknown type"}, ${r.bytes} bytes).`);
    },
  }),

  defineTool({
    name: "notes_view_attachment",
    title: "View a note's image attachment",
    description:
      "Return an image attachment of a note as an image you can see, re-encoded as JPEG (HEIC supported through macOS sips) with the longest side at most 1568 px and at most maxBytes bytes (quality and size are lowered to fit; never enlarged). Nothing is kept on disk. Images only (see notes_list_attachments); refuses locked notes. Use notes_export_attachment for the original file.",
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      attachment: z.string().min(1).max(200).describe("Attachment id or 1-based position, from notes_list_attachments."),
      maxBytes: z.number().int().min(10_000).max(5_000_000).default(1_500_000).describe("Maximum size of the returned JPEG in bytes (default 1.5 MB, max 5 MB)."),
      maxDimension: z.number().int().min(64).max(1568).default(1568).describe("Longest side in pixels (max 1568)."),
    },
    annotations: { title: "View a note's image attachment", ...READ },
    write: false,
    async handler(args, ctx) {
      const v = await backendOf(ctx).viewAttachment(args);
      const meta = { attachmentId: v.attachmentId, mimeType: v.mimeType, bytes: v.bytes, width: v.width, height: v.height, attempts: v.attempts };
      return {
        content: [
          { type: "image" as const, data: v.base64, mimeType: v.mimeType },
          { type: "text" as const, text: `Attachment ${v.attachmentId}: JPEG ${v.width ?? "?"}x${v.height ?? "?"}, ${v.bytes} bytes.` },
        ],
        structuredContent: meta,
      };
    },
  }),

  defineTool({
    name: "notes_read_table",
    title: "Read the tables of a note",
    description:
      "Decode the tables of a note (Notes stores them as a CRDT protobuf) into rows and columns: for each table, rows, columns, cells[row][column] and a markdown rendering (first row as header). Pass `attachment` (id or position from notes_list_attachments) for one table, or omit it for all tables of the note. At most maxCells cells are returned per table (`truncated` tells). A table that does not match the known layout comes back with `error` instead of guessed content. Locked notes return locked=true and nothing else.",
    inputSchema: {
      id: z.string().min(1).max(500).describe(ID_HELP),
      attachment: z.string().min(1).max(200).optional().describe("Table attachment id or 1-based position; omit for every table in the note."),
      maxCells: z.number().int().min(1).max(5000).default(1000).describe("Maximum number of cells returned per table (default 1000, max 5000)."),
    },
    annotations: { title: "Read the tables of a note", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = await backendOf(ctx).readTables(args);
      const text = r.locked ? "Note is locked: tables are not available." : r.tables.length === 0 ? "No tables in this note." : r.tables.map((t) => (t.error ? `Table ${t.index}: ${t.error}` : `Table ${t.index} (${t.rows} rows x ${t.columns} columns)${t.truncated ? " [truncated]" : ""}\n${t.markdown}`)).join("\n\n");
      return ok({ ...r }, text);
    },
  }),

  defineTool({
    name: "notes_list_tags",
    title: "List Notes tags",
    description:
      "List the hashtags (tags) used in notes with the number of notes carrying each, most used first; or, with `tag`, the notes that carry that tag (summaries, newest modified first, paginated). Hashtags are read from the inline hashtag attachments stored in the database; notes that were never tagged yield an empty list. Excludes Recently Deleted. Locked notes are included by tag only (their content is never read). Note: in notes_read, tags and mentions now appear as their text.",
    inputSchema: {
      tag: z.string().min(1).max(200).optional().describe("A tag name (with or without #, case-insensitive): return the notes that carry it instead of the tag list."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List Notes tags", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = await backendOf(ctx).listTags(args);
      const text = r.notes
        ? `${r.notes.items.length} of ${r.notes.total ?? "?"} notes tagged #${args.tag?.replace(/^#/, "")}${r.hasMore ? ", more available" : ""}\n${r.notes.items.map(line).join("\n")}`
        : r.tags.length === 0 ? "No tags." : r.tags.map((t) => `- #${t.tag} (${t.noteCount} notes)`).join("\n");
      return ok({ ...r }, text);
    },
  }),

  defineTool({
    name: "notes_list_pinned",
    title: "List pinned notes",
    description:
      "List the pinned notes (summaries, newest modified first), optionally restricted to an account. Paginated (limit default 20, max 100); `total` is exact. Excludes Recently Deleted. Locked notes are listed without a snippet.",
    inputSchema: { account: accountField, limit: limitField, offset: offsetField },
    annotations: { title: "List pinned notes", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = await backendOf(ctx).listPinned(args);
      return ok({ ...page }, `${page.items.length} of ${page.total ?? "?"} pinned notes (offset ${page.offset})${page.hasMore ? ", more available" : ""}\n${page.items.map(line).join("\n")}`);
    },
  }),
);
