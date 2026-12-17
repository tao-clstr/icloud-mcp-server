// Configuration of the native backend: validated by zod, all fields have defaults. It is passed in memory; no file is read.
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

/** Apps whose `apps.<app>.dbPath` is read by their module (Photos: Photos.sqlite; Safari: History.db, the other Safari files have APPLE_MCP_SAFARI_* variables). */
export const DB_PATH_APPS = ["messages", "notes", "mail", "reminders", "safari", "voicememos", "books", "podcasts", "maps", "photos"] as const;
export type DbPathApp = (typeof DB_PATH_APPS)[number];
/** Apps that write into `apps.<app>.exportDir` (each module creates it with mode 0700 when missing). Shortcuts and Files never export there. */
export const EXPORT_DIR_APPS = ["photos", "mail", "messages", "notes", "voicememos", "iwork"] as const;

/** A user-given path: absolute or `~` / `~/...`. Returns the absolute path, or the reason it is refused. Pure: touches no file. */
export function normalizeUserPath(value: unknown): { path: string } | { error: string } {
  if (typeof value !== "string" || value.trim() === "") return { error: "the path is empty" };
  const v = value.trim();
  if (v.includes("\0")) return { error: "the path contains a NUL character" };
  if (v === "~") return { path: homedir() };
  if (v.startsWith("~/")) return { path: resolve(homedir(), v.slice(2)) };
  if (v.startsWith("~")) return { error: `"${v}": only ~ and ~/... are understood, not ~user` };
  if (!isAbsolute(v)) return { error: `"${v}" is a relative path; use an absolute path or ~/...` };
  return { path: resolve(v) };
}

const backend = z.enum(["native"]).default("native");
const on = z.object({ enabled: z.boolean().default(true), backend, dbPath: z.string().optional(), exportDir: z.string().optional() });

export const ConfigSchema = z.object({
  readOnly: z.boolean().default(false),
  apps: z
    .object({
      messages: on
        .extend({ allowSend: z.boolean().default(false), smsFallback: z.boolean().default(false), dbPath: z.string().optional() })
        .default({ enabled: true, backend: "native", allowSend: false, smsFallback: false }),
      notes: on.extend({ dbPath: z.string().optional() }).default({ enabled: true, backend: "native" }),
      reminders: on.default({ enabled: true, backend: "native" }),
      calendar: on.default({ enabled: true, backend: "native" }),
      contacts: on.default({ enabled: true, backend: "native" }),
      photos: on.extend({ exportDir: z.string().optional(), allowDelete: z.boolean().default(false), ocrCache: z.boolean().default(true) }).default({ enabled: true, backend: "native", allowDelete: false, ocrCache: true }),
      music: on.default({ enabled: true, backend: "native" }),
      files: on.extend({ root: z.string().optional(), allowWrite: z.boolean().default(false) }).default({ enabled: true, backend: "native", allowWrite: false }),
      safari: on.default({ enabled: true, backend: "native" }),
      voicememos: on.default({ enabled: true, backend: "native" }),
      shortcuts: on.extend({ allowRun: z.boolean().default(false), allowed: z.array(z.string()).default([]) }).default({ enabled: true, backend: "native", allowRun: false, allowed: [] }),
      books: on.default({ enabled: true, backend: "native" }),
      podcasts: on.default({ enabled: true, backend: "native" }),
      iwork: on.extend({ allowExport: z.boolean().default(false) }).default({ enabled: true, backend: "native", allowExport: false }),
      maps: on.default({ enabled: true, backend: "native" }),
      mail: on
        .extend({ allowSend: z.boolean().default(false), dbPath: z.string().optional() })
        .default({ enabled: true, backend: "native", allowSend: false }),
    })
    .default({
      messages: { enabled: true, backend: "native", allowSend: false, smsFallback: false },
      notes: { enabled: true, backend: "native" },
      reminders: { enabled: true, backend: "native" },
      calendar: { enabled: true, backend: "native" },
      contacts: { enabled: true, backend: "native" },
      photos: { enabled: true, backend: "native", allowDelete: false, ocrCache: true },
      music: { enabled: true, backend: "native" },
      files: { enabled: true, backend: "native", allowWrite: false },
      safari: { enabled: true, backend: "native" },
      voicememos: { enabled: true, backend: "native" },
      shortcuts: { enabled: true, backend: "native", allowRun: false, allowed: [] },
      books: { enabled: true, backend: "native" },
      podcasts: { enabled: true, backend: "native" },
      iwork: { enabled: true, backend: "native", allowExport: false },
      maps: { enabled: true, backend: "native" },
      mail: { enabled: true, backend: "native", allowSend: false },
    }),
  maxResponseChars: z.number().int().positive().default(60000),
});

export type AppConfig = z.infer<typeof ConfigSchema>;
