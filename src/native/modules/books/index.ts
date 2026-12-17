// Books module: read-only access to the Apple Books library, collections, highlights and notes.
// Writing is intentionally unsupported: the databases are iCloud-synchronised and rewritten by Books.
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus, type ToolContext } from "../types.js";
import { createBooksBackend, type Annotation, type Book, type BooksBackend } from "./backend.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DB_NOTE = "Reads the local Apple Books databases (read-only; needs Full Disk Access). Books data is iCloud-synchronised and cannot be modified reliably, so there are no write tools.";

export function createBackend(appConfig: Record<string, unknown>): BooksBackend {
  const dbPath = typeof appConfig.dbPath === "string" && appConfig.dbPath ? appConfig.dbPath : undefined;
  // dbPath may be the library file, the annotation file, or the Documents directory of the Books container.
  if (!dbPath) return createBooksBackend();
  if (/AEAnnotation.*\.sqlite$/.test(dbPath)) return createBooksBackend({ annotationPath: dbPath });
  if (/\.sqlite$/.test(dbPath)) return createBooksBackend({ libraryPath: dbPath });
  return createBooksBackend({ docsDir: dbPath });
}

function backendOf(ctx: ToolContext): BooksBackend {
  return createBackend(ctx.appConfig);
}

const limitField = z.number().int().min(1).max(100).default(25).describe("Maximum number of results (1-100, default 25).");
const offsetField = z.number().int().min(0).max(100000).default(0).describe("Number of results to skip, for pagination (default 0).");
const maxCharsField = z.number().int().min(50).max(20000).default(2000).describe("Truncate each highlighted text and note to this many characters (50-20000, default 2000); truncated fields are flagged.");

function clip(s: string | null, max: number): { value: string | null; truncated: boolean } {
  if (s === null || s.length <= max) return { value: s, truncated: false };
  return { value: `${s.slice(0, max)}...`, truncated: true };
}

function shapeAnnotation(a: Annotation, max: number): Record<string, unknown> {
  const text = clip(a.text, max);
  const note = clip(a.note, max);
  return { ...a, text: text.value, note: note.value, ...(text.truncated || note.truncated ? { truncated: true } : {}) };
}

function bookLine(b: Book): string {
  const p = b.progressPercent === null ? "" : ` ${b.progressPercent}%`;
  return `- ${b.title ?? "(untitled)"}${b.author ? ` - ${b.author}` : ""}${b.finished ? " [finished]" : p}${b.format ? ` (${b.format})` : ""} id=${b.id}`;
}

export const module: AppModule = {
  id: "books",
  title: "Books",
  tools: [],
  async status(config: AppConfig): Promise<ModuleStatus> {
    try {
      const s = createBackend(config.apps.books as unknown as Record<string, unknown>).status();
      return { app: "books", available: s.available, permission: s.permission, detail: s.detail, fix: s.fix };
    } catch (err) {
      return { app: "books", available: false, permission: "unknown", detail: (err as Error).message };
    }
  },
};

module.tools.push(
  statusTool("books", () => module),

  defineTool({
    name: "books_list_library",
    title: "List Books library",
    description:
      "List books of the Apple Books library (id, title, author, genre, reading progress in percent, finished flag, last opened / added dates in ISO 8601 UTC, format, collections). Filter by collection (title or id from books_list_collections), by title/author substring (search) and by reading status; sort by title, author, lastOpened, progress or added; paginated with limit (max 100) and offset, `total` is exact. Hidden books and samples are excluded unless requested. " + DB_NOTE,
    inputSchema: {
      collection: z.string().min(1).max(300).optional().describe("Only books in this collection (title, case-insensitive, or collection id)."),
      search: z.string().min(1).max(300).optional().describe("Case-insensitive substring of the title or author."),
      status: z.enum(["all", "unread", "reading", "finished"]).default("all").describe("Reading status filter."),
      sort: z.enum(["title", "author", "lastOpened", "progress", "added"]).default("lastOpened").describe("Sort key (default lastOpened, most recent first)."),
      descending: z.boolean().optional().describe("Reverse the default order (title/author ascending; the others newest or highest first)."),
      includeHidden: z.boolean().default(false).describe("Include books hidden in Books."),
      includeSamples: z.boolean().default(false).describe("Include store samples."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List Books library", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = backendOf(ctx).listLibrary(args);
      return ok({ ...r, offset: args.offset }, r.books.length === 0 ? "No books." : `${r.books.length} of ${r.total} books${r.hasMore ? " (more available, use offset)" : ""}:\n${r.books.map(bookLine).join("\n")}`);
    },
  }),

  defineTool({
    name: "books_get_book",
    title: "Get a book",
    description: "Get the details of one book: metadata, progress, dates, format, description and collections. `book` is the id from books_list_library or a title substring (an ambiguous title returns the candidates). " + DB_NOTE,
    inputSchema: { book: z.string().min(1).max(500).describe("Book id (from books_list_library) or title substring.") },
    annotations: { title: "Get a book", ...READ },
    write: false,
    async handler({ book }, ctx) {
      const b = backendOf(ctx).getBook(book);
      return ok({ book: b }, `${bookLine(b)}\nCollections: ${b.collections?.join(", ") || "none"}`);
    },
  }),

  defineTool({
    name: "books_list_collections",
    title: "List Books collections",
    description:
      "List the collections of Apple Books (including the built-in ones such as Want to Read), with the number of books present in the local library. `unresolvedCount` counts members that are not in the local library (cloud-only or removed items). " + DB_NOTE,
    inputSchema: { includeHidden: z.boolean().default(false).describe("Include hidden collections.") },
    annotations: { title: "List Books collections", ...READ },
    write: false,
    async handler({ includeHidden }, ctx) {
      const collections = backendOf(ctx).listCollections(includeHidden);
      return ok({ collections }, collections.length === 0 ? "No collections." : collections.map((c) => `- ${c.title} (${c.bookCount} books${c.unresolvedCount ? `, ${c.unresolvedCount} not in the local library` : ""}) id=${c.id}`).join("\n"));
    },
  }),

  defineTool({
    name: "books_get_highlights",
    title: "Get highlights and notes of a book",
    description:
      "Get the highlights and notes of one book, oldest first: highlighted text, note, colour (best-effort name from the unofficial style code, raw `style` also returned), underline flag, created / modified dates in ISO 8601 UTC and the opaque location (ePub CFI). `book` is an id or title substring. Annotations without text and without note (for example bookmarks) are skipped unless includeEmpty is true. Paginated; long texts are truncated and flagged. " + DB_NOTE,
    inputSchema: {
      book: z.string().min(1).max(500).describe("Book id (from books_list_library) or title substring."),
      includeEmpty: z.boolean().default(false).describe("Also return annotations that have neither highlighted text nor a note (such as bookmarks)."),
      limit: limitField,
      offset: offsetField,
      maxChars: maxCharsField,
    },
    annotations: { title: "Get highlights and notes of a book", ...READ },
    write: false,
    async handler({ book, includeEmpty, limit, offset, maxChars }, ctx) {
      const r = backendOf(ctx).getHighlights({ book, includeEmpty, limit, offset });
      const annotations = r.annotations.map((a) => shapeAnnotation(a, maxChars));
      const text = annotations.length === 0 ? `No highlights or notes for "${r.book.title ?? r.book.id}".` : annotations.map((a) => `- [${String(a.color ?? "?")}] ${String(a.text ?? "")}${a.note ? `\n  note: ${String(a.note)}` : ""}`).join("\n");
      return ok({ book: r.book, annotations, total: r.total, offset, hasMore: r.hasMore }, text);
    },
  }),

  defineTool({
    name: "books_search_highlights",
    title: "Search highlights and notes",
    description:
      "Search the highlighted text and notes of all books for a case-insensitive substring. Returns matches newest first with the book id and title, text, note, colour, dates and location. Paginated; long texts are truncated and flagged. " + DB_NOTE,
    inputSchema: {
      query: z.string().min(1).max(300).describe("Substring to look for in highlighted text and notes."),
      limit: limitField,
      offset: offsetField,
      maxChars: maxCharsField,
    },
    annotations: { title: "Search highlights and notes", ...READ },
    write: false,
    async handler({ query, limit, offset, maxChars }, ctx) {
      const r = backendOf(ctx).searchHighlights({ query, limit, offset });
      const annotations = r.annotations.map((a) => shapeAnnotation(a, maxChars));
      const text = annotations.length === 0 ? "No matching highlights or notes." : annotations.map((a) => `- ${String(a.bookTitle ?? a.bookId)}: ${String(a.text ?? "")}${a.note ? ` (note: ${String(a.note)})` : ""}`).join("\n");
      return ok({ annotations, total: r.total, offset, hasMore: r.hasMore }, text);
    },
  }),
);
