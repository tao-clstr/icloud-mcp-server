// Entry point of the native macOS backend (Mail, Calendar, Contacts, Reminders, Notes, Messages, Photos, Music).
// It starts no server and shows no permission prompt: it builds a Backend, tool definitions and registration helpers.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigSchema, DB_PATH_APPS, EXPORT_DIR_APPS, normalizeUserPath, type AppConfig } from "./config.js";
import { getNativeToolDefs, registerNativeTools } from "./adapter/tools.js";
import { registerToolsetTools } from "./toolset-tools.js";
import { resolveToolsets } from "./toolsets.js";
import { CONSUMER_TOOL_NAMES } from "./adapter/icloud-contract.js";
import type { NativeBackend } from "./adapter/types.js";
import { snakeToolDef } from "./snake.js";
import type { ToolDef } from "./modules/types.js";

export { createAppleNativeBackend } from "./adapter/native-backend.js";
export { getNativeToolDefs, nativeToolNameCollisions, registerNativeTools, NATIVE_ONLY_APPS, type NativeToolOptions } from "./adapter/tools.js";
export type { AdapterOptions, ErrorCtor, NativeBackend } from "./adapter/types.js";
export { grantApp, isGrantable, GRANTABLE, type GrantOutcome, type Grantable } from "./cli/grant.js";
export { snakeToolDef, snakeKeys, camelKeys, toSnake, toCamel } from "./snake.js";
export { ConfigSchema, DB_PATH_APPS, EXPORT_DIR_APPS, normalizeUserPath, type AppConfig, type DbPathApp } from "./config.js";
export { helperBuildable, resolveHelperPath } from "./lib/helper.js";
export {
  TOOLSETS, TOOLSET_IDS, TOOLSET_NAMES, TOOLSET_TOOLS, TOOLSET_DEFAULT, TOOLSET_ALL, TOOL_SWITCH, describeToolset, resolveToolsets, splitToolsetNames, toolsOfToolset, toolsetOf, unknownToolsets,
  type ToolsetInfo,
} from "./toolsets.js";
export { toolFacts, toolsetToolDefs, type ToolFacts, type ToolsetRuntime } from "./toolset-tools.js";

export interface NativeOptions {
  /** Refuse every write (the tools are hidden and the backend throws before any native call). */
  readOnly?: boolean;
  /** Enable sending: mail_send (Mail.app) and messages_send. Off unless asked explicitly. */
  allowSend?: boolean;
  /** Allow-list of apps: only these are enabled, every other one is disabled. Absent or empty = every app. */
  apps?: readonly string[];
  /** Apps to disable (apps.<app>.enabled = false). Applied after `apps`. */
  disableApps?: readonly string[];
  /** Enable file writing in iCloud Drive (apps.files.allowWrite). Off unless asked explicitly. */
  allowFilesWrite?: boolean;
  /** Enable shortcuts_run (apps.shortcuts.allowRun). Off unless asked explicitly. */
  allowShortcutRun?: boolean;
  /** With `allowShortcutRun`: only these shortcuts may run (apps.shortcuts.allowed). Empty = any shortcut. */
  allowedShortcuts?: readonly string[];
  /** Enable photos_trash (apps.photos.allowDelete). Off unless asked explicitly. */
  allowPhotosDelete?: boolean;
  /** Enable iwork_export (apps.iwork.allowExport). Off unless asked explicitly. */
  allowIworkExport?: boolean;
  /** Toolsets to load besides the core (see toolsets.ts): ids and/or `all`. Absent = the core only. Not part of the app config; pass it to `registerExtraTools`. */
  toolsets?: readonly string[];
  /** Folder where every export goes (apps.<app>.exportDir of photos, mail, messages, notes, voicememos, iwork). Absolute or `~/...`; created 0700 by the module when missing. Absent = a private temp folder per app. */
  exportDir?: string;
  /** Root of the Files app (apps.files.root). Absolute or `~/...`. Absent = iCloud Drive. */
  filesRoot?: string;
  /** Remember Photos OCR results on disk (apps.photos.ocrCache). Absent = on. */
  ocrCache?: boolean;
  /** Database location per app (apps.<app>.dbPath), keys among DB_PATH_APPS; values absolute or `~/...`. Safari: the History.db file only (the other Safari files use the APPLE_MCP_SAFARI_* variables). */
  dbPaths?: Readonly<Record<string, string>>;
}

type AppId = keyof AppConfig["apps"];
const APP_IDS = Object.keys(ConfigSchema.shape.apps.parse(undefined)) as AppId[];

function checkApps(list: readonly string[], what: string): AppId[] {
  const bad = list.filter((a) => !(APP_IDS as string[]).includes(a));
  if (bad.length) throw new Error(`${what}: unknown app ${bad.map((b) => `"${b}"`).join(", ")}. Valid apps: ${APP_IDS.join(", ")}`);
  return list as AppId[];
}

function userPath(value: string, what: string): string {
  const r = normalizeUserPath(value);
  if ("error" in r) throw new Error(`${what}: ${r.error}`);
  return r.path;
}

/**
 * The native configuration, in memory: nothing is read from a file. Every opt-in switch (sending, shortcut execution, Photos
 * deletion, file writing, iWork export) stays off unless its option is exactly true. An unknown app name throws with the valid list.
 */
export function buildNativeConfig(o: NativeOptions = {}): AppConfig {
  const allowSend = o.allowSend === true;
  const allow = checkApps(o.apps ?? [], "apps");
  const off = new Set<AppId>(checkApps(o.disableApps ?? [], "disableApps"));
  if (allow.length) for (const id of APP_IDS) if (!allow.includes(id)) off.add(id);
  const apps: Record<string, Record<string, unknown>> = {
    mail: { allowSend },
    messages: { allowSend },
    files: { allowWrite: o.allowFilesWrite === true },
    shortcuts: { allowRun: o.allowShortcutRun === true, allowed: o.allowShortcutRun === true ? [...(o.allowedShortcuts ?? [])] : [] },
    photos: { allowDelete: o.allowPhotosDelete === true },
    iwork: { allowExport: o.allowIworkExport === true },
  };
  if (o.exportDir !== undefined) {
    const dir = userPath(o.exportDir, "exportDir");
    for (const id of EXPORT_DIR_APPS) apps[id] = { ...apps[id], exportDir: dir };
  }
  if (o.filesRoot !== undefined) apps.files = { ...apps.files, root: userPath(o.filesRoot, "filesRoot") };
  if (o.ocrCache !== undefined) apps.photos = { ...apps.photos, ocrCache: o.ocrCache !== false };
  for (const [id, p] of Object.entries(o.dbPaths ?? {})) {
    if (!(DB_PATH_APPS as readonly string[]).includes(id)) throw new Error(`dbPaths: unknown app "${id}". Apps with a database: ${DB_PATH_APPS.join(", ")}`);
    apps[id] = { ...apps[id], dbPath: userPath(p, `dbPaths.${id}`) };
  }
  for (const id of off) apps[id] = { ...apps[id], enabled: false };
  return ConfigSchema.parse({ readOnly: o.readOnly === true, apps });
}

/** Tools the server already registers under the same convention (the 18 of `mcp.ts`), plus the native tool that `mail_mark_read` replaces. */
export const BASE_TOOL_NAMES: readonly string[] = [...CONSUMER_TOOL_NAMES, "mail_set_seen"];

/** True for the object returned by `createAppleNativeBackend`. */
export function isNativeBackend(b: unknown): b is NativeBackend {
  const o = b as Partial<NativeBackend> | null;
  return typeof o === "object" && o !== null && typeof o.status === "function" && typeof o.notes === "object" && typeof o.messages === "object" && typeof o.music === "object";
}

const extraOptions = { skip: BASE_TOOL_NAMES, transform: snakeToolDef, strictReadOnly: true } as const;

/** The tools only the native backend has, in snake_case, filtered by the config (read-only, send gates, enabled apps). `toolsets` restricts them to those toolsets (default: no restriction). */
export function getExtraToolDefs(config: Partial<AppConfig>, toolsets?: ReadonlySet<string>): ToolDef[] {
  return getNativeToolDefs(config, { ...extraOptions, ...(toolsets ? { toolsets } : {}) });
}

/**
 * Registers the native-only tools (Notes, Messages, Photos, Music, full Reminders, extra Calendar and Contacts tools, ...) of the
 * loaded toolsets on `server`, then the three tools that manage toolsets (apple_status, toolsets_list, toolsets_enable).
 * `toolsets` is the selection beyond the core (ids and/or `all`); `loaded` (optional) is the live set of loaded toolsets, shared
 * by every server one builder creates, so that `toolsets_enable` survives stateless HTTP requests. Does nothing, and returns [],
 * when `backend` is not the native backend. Call it wherever `buildMcpServer` is called, before the server connects.
 */
export function registerExtraTools(
  server: McpServer,
  backend: unknown,
  opts: { config: Partial<AppConfig>; readOnly?: boolean; toolsets?: readonly string[]; loaded?: Set<string> },
): string[] {
  if (!isNativeBackend(backend)) return [];
  const config = ConfigSchema.parse(opts.readOnly ? { ...opts.config, readOnly: true } : opts.config);
  const loaded = opts.loaded ?? resolveToolsets(opts.toolsets);
  const names = registerNativeTools(server, config, { ...extraOptions, toolsets: loaded });
  names.push(...registerToolsetTools({ server, config, options: extraOptions, loaded }));
  return names;
}
