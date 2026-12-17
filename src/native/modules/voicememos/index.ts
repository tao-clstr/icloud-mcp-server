// Voice Memos module: read memos and their embedded transcripts. Read-only on the memos (no delete, no rename).
// Transcripts are only what macOS already stored inside the recording (tsrp atom); no local AI transcription is added.
import { z } from "zod";
import { ok } from "../../lib/result.js";
import { defineTool, type AppModule } from "../types.js";
import { statusTool } from "../status-tool.js";
import { exportMemo, getTranscript, listMemos, probe, resolvePaths, searchMemos, VOICEMEMOS_FDA_FIX } from "./store.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const limitField = z.number().int().min(1).max(100).default(25).describe("Maximum results (1-100, default 25).");
const offsetField = z.number().int().min(0).default(0).describe("Number of results to skip (pagination).");
const sinceField = z.string().optional().describe("Only memos recorded on/after this ISO 8601 date or date-time.");
const untilField = z.string().optional().describe("Only memos recorded before this ISO 8601 date-time; a bare date includes that whole day.");

function fmtDur(s: number | null): string {
  if (s === null) return "?";
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

const tools = [
  defineTool({
    name: "voicememos_list",
    title: "List voice memos",
    description:
      "List Voice Memos, newest first: id, title, date, duration, folder, file size, fileAvailable (false when the audio is only in iCloud) and hasTranscript (true only when macOS stored a transcript in the recording). Paginated with limit/offset and hasMore. Read-only.",
    inputSchema: { since: sinceField, until: untilField, limit: limitField, offset: offsetField },
    annotations: { title: "List voice memos", ...READ },
    write: false,
    async handler(args, ctx) {
      const res = listMemos(resolvePaths(ctx.appConfig), args);
      const lines = res.items.map((m) => `${m.date ?? "?"}  ${fmtDur(m.durationSeconds)}  ${m.hasTranscript ? "[T]" : "[ ]"}  ${m.title}  (${m.id})`);
      return ok({ ...res }, `${res.items.length} of ${res.total} memo(s), offset ${res.offset}${res.hasMore ? ", more available" : ""}. [T] = has a transcript.\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "voicememos_search",
    title: "Search voice memos",
    description:
      "Search Voice Memos by title and by the text of their stored transcripts. Every word must match (case and accent insensitive, substring). Returns matching memos with where it matched and a short snippet. Only memos whose transcript macOS stored are searched by text. Read-only.",
    inputSchema: {
      query: z.string().min(1).max(200).describe("Words to look for; all must match."),
      scope: z.enum(["all", "title", "transcript"]).default("all").describe("Where to search (default all)."),
      since: sinceField,
      until: untilField,
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "Search voice memos", ...READ },
    write: false,
    async handler(args, ctx) {
      const res = searchMemos(resolvePaths(ctx.appConfig), args);
      const lines = res.items.map((m) => `${m.date ?? "?"}  ${m.title}  (${m.id}) [${m.matchedIn.join("+")}]${m.snippet ? `\n    ${m.snippet}` : ""}`);
      return ok({ ...res }, `${res.items.length} of ${res.total} match(es), ${res.transcriptsScanned} transcript(s) scanned${res.hasMore ? ", more available" : ""}.\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "voicememos_get_transcript",
    title: "Get a voice memo transcript",
    description:
      "Return the transcript macOS stored inside one voice memo, as plain text or with [mm:ss] timestamps per line. Output is cut at maxChars (truncated=true, totalChars gives the full length). If macOS stored no transcript (or the audio is only in iCloud) the result has hasTranscript=false and a reason; nothing is generated. Read-only.",
    inputSchema: {
      id: z.string().min(1).describe("Memo id from voicememos_list or voicememos_search."),
      withTimestamps: z.boolean().default(false).describe("Prefix each line with its start time."),
      maxChars: z.number().int().min(100).max(200000).default(20000).describe("Maximum characters of transcript to return (default 20000)."),
    },
    annotations: { title: "Get a voice memo transcript", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = getTranscript(resolvePaths(ctx.appConfig), args.id, args);
      if (!r.hasTranscript) return ok({ id: r.memo.id, title: r.memo.title, hasTranscript: false, reason: r.reason }, `No transcript for "${r.memo.title}": ${r.reason}`);
      const { memo, ...rest } = r;
      return ok({ id: memo.id, title: memo.title, date: memo.date, durationSeconds: memo.durationSeconds, ...rest }, `${r.text}${r.truncated ? `\n[truncated: ${r.totalChars! - args.maxChars} more characters. Raise maxChars.]` : ""}`);
    },
  }),
  defineTool({
    name: "voicememos_export",
    title: "Export a voice memo audio file",
    description:
      "Copy one voice memo's audio file to apps.voicememos.exportDir, or to a dedicated private temporary folder (mode 0700) when none is configured. The name is a plain file name (default: title and date); an existing file is never overwritten. The memo itself is untouched. Creates a file, so it is not read-only.",
    inputSchema: {
      id: z.string().min(1).describe("Memo id from voicememos_list or voicememos_search."),
      fileName: z.string().min(1).max(120).optional().describe("Plain file name without folders; the extension is added automatically."),
    },
    annotations: { title: "Export a voice memo audio file", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const r = exportMemo(resolvePaths(ctx.appConfig), args.id, args.fileName);
      return ok({ id: r.memo.id, title: r.memo.title, path: r.path, sizeBytes: r.sizeBytes }, `Exported "${r.memo.title}" to ${r.path} (${r.sizeBytes} bytes).`);
    },
  }),
];

export const module: AppModule = {
  id: "voicememos",
  title: "Voice Memos",
  tools,
  async status(config) {
    const info = probe(resolvePaths(config.apps.voicememos as Record<string, unknown>));
    if (info.state === "ok") return { app: "voicememos", available: true, permission: "granted", detail: info.detail };
    if (info.state === "denied") return { app: "voicememos", available: false, permission: "denied", detail: info.detail, fix: VOICEMEMOS_FDA_FIX };
    return { app: "voicememos", available: false, permission: "unknown", detail: info.detail, fix: "Open Voice Memos once (or set apps.voicememos.dbPath to CloudRecordings.db)." };
  },
};
module.tools.push(statusTool("voicememos", () => module));
