/* Command line entry point: routes sub-commands. */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { defaultBackendKind, parseBackendKind, resolveBackendFactory, resolveServerBuilder, type BackendKind, type NativeOptions } from './backends.js';
import { UserError, type Backend, type Creds } from './types.js';
import { deleteAll, getCredentials, getPairingCode, getServerSecret, rotatePairingCode } from './keychain.js';
import { defaultIO, runSetup } from './setup.js';
import { deployCloudflare } from './deploy.js';
import { detectLaunchCommand } from './clientConfig.js';
import { startServer } from './serve.js';
import { startTunnel, tunnelStatus, type TunnelConfig, type TunnelKind } from './tunnel.js';
import { loadAppConfig, saveAppConfig, validatePort, type AppConfig } from './appConfig.js';
import { installService, serviceState, uninstallService } from './service.js';
import * as cmd from './commands.js';
import { NATIVE_APP_IDS, describePathSettings, formatNativeStatus, parseAppList, parseDbPathSpec, parseToolsetList, parseUserPath, pathSettingsFromEnv, type NativeAppId } from './modes.js';
import { DB_PATH_APPS } from './native/config.js';
import { TOOLSET_NAMES, resolveToolsets } from './native/toolsets.js';
import type { GrantOutcome, Grantable } from './native/cli/grant.js';
import type { ModuleStatus } from './native/modules/types.js';

export interface CliEnv {
  out: (s: string) => void;
  err: (s: string) => void;
  stdinIsTTY: boolean;
  env: NodeJS.ProcessEnv;
}

/** Injectable pieces that touch macOS: tests never reach a real permission prompt. */
export interface CliDeps {
  /** Asks macOS for one permission (shows a system prompt). */
  grant?: (app: Grantable) => Promise<GrantOutcome>;
  /** Passive status of every native app. */
  nativeStatus?: () => Promise<ModuleStatus[]>;
  platform?: NodeJS.Platform;
}

export function defaultEnv(): CliEnv {
  return {
    out: (s) => { process.stdout.write(s + '\n'); },
    err: (s) => { process.stderr.write(s + '\n'); },
    stdinIsTTY: !!process.stdin.isTTY,
    env: process.env,
  };
}

export const HELP = `icloud-mcp-server: iCloud Mail, Calendar, Contacts and Reminders for MCP clients

Usage: icloud-mcp-server <command> [options]

Setup
  setup [--read-only] [--no-cloudflare] [--yes] [--backend B] [--apple-id X]
                                       On a Mac: explain what the native mode gives, get the Swift helper, ask for the
                                       macOS permissions one app at a time, print the client configuration, then offer
                                       the Cloudflare Worker (the only step that asks for an Apple ID and app password).
                                       --yes takes the defaults, requests no permission and deploys nothing.
                                       --backend icloud: the protocol mode (Apple ID and app-specific password first).
                                       Windows and Linux: Cloudflare Worker (recommended) or local stdio
  grant <calendar|reminders|contacts|photos|all>
                                       Ask macOS for access to one app (a prompt appears on your screen; macOS only)
  deploy cloudflare [--read-only] [--name N] [--rotate-code] [--extra-redirect-uri URI]... [--yes] [--dry-run]
                                       Deploy the connector to your own free Cloudflare account (any OS)
  logout [--yes]                       Delete everything stored in the Keychain
  config                               Show the configuration

MCP
  stdio [--read-only] [--backend B] [--allow-send] [native switches]
                                       Serve MCP over stdio (default when launched by a client)
  serve [--port N] [--tunnel tailscale|cloudflare|none]
        [--hostname H --tunnel-name N] [--read-only] [--backend B] [--allow-send] [native switches]
                                       Serve the claude.ai connector over a tunnel
  pairing-code [--rotate]              Show (or regenerate) the pairing code
  install-service [--dry-run] [--read-only]
  uninstall-service [--dry-run]        Manage the background LaunchAgent (macOS)
  status                               Show what is running, the permissions of each app (native) and the connector URL

Direct commands (add --json for raw JSON)
  mail folders
  mail search [--folder F] [--from X] [--subject X] [--text X] [--since D] [--before D] [--unseen] [--limit N]
  mail read <folder> <uid>
  mail send --to A --subject S --body B --yes
  calendar list
  calendar events [--calendar ID] [--from D] [--to D]
  calendar create --title T --start ISO [--end ISO] [--calendar ID] [--location L] 
  contacts search <text> [--limit N]
  contacts get <id>
  reminders lists
  reminders list [--list ID] [--all]

Backends (--backend, also on the direct commands):
  apple-native  Default on a Mac: Mail, Calendar, Contacts and Reminders (every account of the apps, no app-specific
                password) plus Notes, Messages, Photos, Music, Files/iCloud Drive, Safari, Voice Memos, Shortcuts, Books,
                Podcasts, Pages/Numbers/Keynote and Maps. Sending mail or messages stays refused unless you
                pass --allow-send (or set "allowSend": true in the config). Run "setup" to see every app and permission.
  icloud        Default elsewhere: one iCloud account over IMAP/SMTP, CalDAV and CardDAV (works on every OS).

Native switches (apple-native backend; also accepted by the direct commands). A flag applies to that launch only and is never
saved; the config key (in ~/.config/icloud-mcp-server/config.json) is the persistent switch. All opt-ins are off by default.
  --apps a,b,c                         Only these apps (config key "apps", env ICLOUD_MCP_APPS). Valid: ${NATIVE_APP_IDS.join(', ')}
  --disable-apps a,b                   Switch these apps off (config key "disableApps")
  --toolsets a,b                       Load these toolsets besides the core of about 40 tools (config key "toolsets", env ICLOUD_MCP_TOOLSETS).
                                       "all" loads everything. Valid: ${TOOLSET_NAMES.join(', ')}. The core ("default") is always loaded.
                                       Without it the server lists the core only; the assistant can load more with the toolsets_enable tool.
  --export-dir PATH                    Folder for every export: photos, mail, messages, notes, voicememos, iwork (absolute or ~/..., created 0700;
                                       config "exportDir", env ICLOUD_MCP_EXPORT_DIR). Default: a private temp folder per app.
  --files-root PATH                    Root of the Files tools (config "filesRoot", env ICLOUD_MCP_FILES_ROOT). Default: iCloud Drive.
  --ocr-cache | --no-ocr-cache         Remember Photos OCR results on disk (config "ocrCache", env ICLOUD_MCP_OCR_CACHE=1|0). Default: on.
  --db-path app=PATH                   Database file of one app, repeatable (config "dbPaths": {"app": "path"}, env ICLOUD_MCP_DB_PATH_<APP>).
                                       Apps: ${DB_PATH_APPS.join(', ')}. Photos = Photos.sqlite; Safari = History.db (its other files: APPLE_MCP_SAFARI_* variables).
  --allow-send                         mail_send and messages_send (config "allowSend")
  --allow-shortcut-run[=Name1,Name2]   shortcuts_run: any shortcut, or only the named ones (config "allowShortcutRun", "allowedShortcuts")
  --allow-photos-delete                photos_trash: to Recently Deleted only (config "allowPhotosDelete")
  --allow-files-write                  Create files and folders in iCloud Drive, never delete (config "allowFilesWrite")
  --allow-iwork-export                 iwork_export: Pages/Numbers/Keynote (config "allowIworkExport")

VPS (Docker) mode, for a Linux server with no Mac (details: docs and docker/README.md)
  vps serve [--port N] [--host H]      Run the HTTPS connector (OAuth, /mcp, /auth, /download); same as: serve --mode vps
  vps stdio                            The same tools over stdio
  vps setup [--apple-id X]             One-time Apple sign-in at the console (real password, then the 2FA code); same as: setup --mode vps
  vps status [--refresh]               State of the Apple session and its estimated expiry
  vps pairing-code [--rotate]          Show (or regenerate) the pairing code
  vps logout [--yes]                   Sign out of Apple and delete the data volume contents
  vps healthcheck                      Exit 0 if http://127.0.0.1:$ICLOUD_MCP_PORT/healthz answers (Docker HEALTHCHECK)
  deploy vps [--out DIR] [--proxy caddy|tailscale|cloudflare|none] [--domain D] [--image NAME] [--force] [--print]
                                       Write a Docker Compose folder with a fresh .env; deploys nothing; same as: vps deploy

Other: help, --version
Environment: ICLOUD_MCP_READ_ONLY=1 disables every write. ICLOUD_MCP_APPS=a,b limits the native apps. ICLOUD_MCP_TOOLSETS=a,b loads toolsets.
Paths are absolute or start with ~/; a relative path is refused. Order everywhere: launch flag, then environment, then config file.`;

function version(): string {
  const p = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return p.version;
}

function parse<const O extends ParseArgsOptionsConfig>(args: string[], options: O, positionals = true) {
  try {
    return parseArgs({ args, options, allowPositionals: positionals, strict: true });
  } catch (e) {
    throw new UserError(`${(e as Error).message}. Run: icloud-mcp-server help`);
  }
}

const num = (v: string | undefined, flag: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new UserError(`${flag} must be an integer`);
  return n;
};

/** The native backend reads the Apple apps directly and has no use for iCloud credentials. */
const NO_CREDS: Creds = { appleId: '', appPassword: '' };

/** Native switches given on the command line. They apply to that launch only and are never saved. */
export interface NativeFlags {
  apps?: NativeAppId[];
  disableApps?: NativeAppId[];
  /** `--toolsets a,b`: toolsets loaded besides the core (ids and/or `all`). */
  toolsets?: string[];
  allowFilesWrite?: boolean;
  allowPhotosDelete?: boolean;
  allowIworkExport?: boolean;
  /** `--export-dir PATH`, `--files-root PATH`, `--ocr-cache` / `--no-ocr-cache`, `--db-path app=PATH` (repeatable). */
  exportDir?: string;
  filesRoot?: string;
  ocrCache?: boolean;
  dbPaths?: Record<string, string>;
  /** `--allow-shortcut-run` (names empty = any shortcut) or `--allow-shortcut-run=A,B`. */
  allowShortcutRun?: { names: string[] };
}

/** Pulls the native switches out of an argument list (`--apps a,b`, `--disable-apps a`, `--allow-files-write`, `--allow-photos-delete`,
 *  `--allow-iwork-export`, `--allow-shortcut-run[=A,B]`). The value of --allow-shortcut-run needs `=`: a bare word after it is not taken. */
export function takeNativeFlags(args: string[]): { rest: string[]; flags: NativeFlags } {
  const rest: string[] = [];
  const flags: NativeFlags = {};
  const value = (name: string, a: string, i: number): [string, number] => {
    if (a === name) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UserError(`${name} needs a value: a comma-separated list of apps (${NATIVE_APP_IDS.join(', ')})`);
      return [v, i + 1];
    }
    return [a.slice(name.length + 1), i];
  };
  const pathValue = (name: string, a: string, i: number): [string, number] => {
    if (a === name) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UserError(`${name} needs a value${name === '--db-path' ? ': app=PATH' : ': a path (absolute or ~/...)'}`);
      return [v, i + 1];
    }
    return [a.slice(name.length + 1), i];
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--apps' || a.startsWith('--apps=')) { let v: string; [v, i] = value('--apps', a, i); flags.apps = parseAppList(v, '--apps'); }
    else if (a === '--disable-apps' || a.startsWith('--disable-apps=')) { let v: string; [v, i] = value('--disable-apps', a, i); flags.disableApps = parseAppList(v, '--disable-apps'); }
    else if (a === '--toolsets' || a.startsWith('--toolsets=')) {
      const v = a === '--toolsets' ? args[i + 1] : a.slice('--toolsets='.length);
      if (v === undefined || v.startsWith('--')) throw new UserError(`--toolsets needs a value: a comma-separated list of toolsets (${TOOLSET_NAMES.join(', ')})`);
      if (a === '--toolsets') i++;
      flags.toolsets = parseToolsetList(v, '--toolsets');
    }
    else if (a === '--export-dir' || a.startsWith('--export-dir=')) { let v: string; [v, i] = pathValue('--export-dir', a, i); flags.exportDir = parseUserPath(v, '--export-dir'); }
    else if (a === '--files-root' || a.startsWith('--files-root=')) { let v: string; [v, i] = pathValue('--files-root', a, i); flags.filesRoot = parseUserPath(v, '--files-root'); }
    else if (a === '--ocr-cache') flags.ocrCache = true;
    else if (a === '--no-ocr-cache') flags.ocrCache = false;
    else if (a === '--db-path' || a.startsWith('--db-path=')) {
      let v: string; [v, i] = pathValue('--db-path', a, i);
      const [app, path] = parseDbPathSpec(v, '--db-path');
      (flags.dbPaths ??= {})[app] = path;
    }
    else if (a === '--allow-files-write') flags.allowFilesWrite = true;
    else if (a === '--allow-photos-delete') flags.allowPhotosDelete = true;
    else if (a === '--allow-iwork-export') flags.allowIworkExport = true;
    else if (a === '--allow-shortcut-run') flags.allowShortcutRun = { names: [] };
    else if (a.startsWith('--allow-shortcut-run=')) {
      const names = a.slice('--allow-shortcut-run='.length).split(',').map((n) => n.trim()).filter(Boolean);
      if (!names.length) throw new UserError('--allow-shortcut-run= needs shortcut names (Name1,Name2), or use the bare flag for every shortcut');
      flags.allowShortcutRun = { names };
    } else rest.push(a);
  }
  return { rest, flags };
}

/** Allow-list from ICLOUD_MCP_APPS (comma-separated), or undefined when unset or empty. */
function appsFromEnv(env: NodeJS.ProcessEnv): NativeAppId[] | undefined {
  const v = env.ICLOUD_MCP_APPS;
  return v && v.trim() ? parseAppList(v, 'ICLOUD_MCP_APPS') : undefined;
}

/** Toolsets from ICLOUD_MCP_TOOLSETS (comma-separated), or undefined when unset or empty. */
function toolsetsFromEnv(env: NodeJS.ProcessEnv): string[] | undefined {
  const v = env.ICLOUD_MCP_TOOLSETS;
  return v && v.trim() ? parseToolsetList(v, 'ICLOUD_MCP_TOOLSETS') : undefined;
}

/** Settings the native backend is built with. Every opt-in switch is on only by its explicit flag (this launch) or its saved config key.
 *  Apps: the --apps flag wins over ICLOUD_MCP_APPS, which wins over the saved "apps"; disabled apps are the union of flag and config.
 *  Toolsets: the same order, --toolsets, then ICLOUD_MCP_TOOLSETS, then the saved "toolsets" (a source replaces the next one, it does not add to it).
 *  Paths and cache: exportDir, filesRoot, ocrCache follow that order too; dbPaths does per app (flag, then ICLOUD_MCP_DB_PATH_<APP>, then saved "dbPaths"). */
export function nativeOptions(allowSendFlag: unknown, env: NodeJS.ProcessEnv, cfg: AppConfig | undefined, readOnlyFlag: unknown = false, f: NativeFlags = {}): NativeOptions {
  const apps = f.apps ?? appsFromEnv(env) ?? cfg?.apps;
  const disableApps = [...new Set([...(cfg?.disableApps ?? []), ...(f.disableApps ?? [])])];
  const toolsets = f.toolsets ?? toolsetsFromEnv(env) ?? (cfg?.toolsets?.length ? cfg.toolsets : undefined);
  const env2 = pathSettingsFromEnv(env);
  const exportDir = f.exportDir ?? env2.exportDir ?? cfg?.exportDir;
  const filesRoot = f.filesRoot ?? env2.filesRoot ?? cfg?.filesRoot;
  const ocrCache = f.ocrCache ?? env2.ocrCache ?? cfg?.ocrCache;
  // Per app: the flag wins over the variable, which wins over the saved key.
  const dbPaths = { ...(cfg?.dbPaths ?? {}), ...(env2.dbPaths ?? {}), ...(f.dbPaths ?? {}) };
  const allowShortcutRun = !!f.allowShortcutRun || cfg?.allowShortcutRun === true;
  const named = f.allowShortcutRun?.names.length ? f.allowShortcutRun.names : (cfg?.allowedShortcuts ?? []);
  // An opt-in key appears only when it is on, so a default launch yields exactly { readOnly, allowSend }.
  return {
    readOnly: isReadOnly(readOnlyFlag, env, cfg),
    allowSend: !!allowSendFlag || cfg?.allowSend === true,
    ...(apps ? { apps } : {}),
    ...(disableApps.length ? { disableApps } : {}),
    ...(toolsets ? { toolsets } : {}),
    ...(exportDir !== undefined ? { exportDir } : {}),
    ...(filesRoot !== undefined ? { filesRoot } : {}),
    ...(ocrCache !== undefined ? { ocrCache } : {}),
    ...(Object.keys(dbPaths).length ? { dbPaths } : {}),
    ...(f.allowFilesWrite || cfg?.allowFilesWrite === true ? { allowFilesWrite: true } : {}),
    ...(allowShortcutRun ? { allowShortcutRun: true, ...(named.length ? { allowedShortcuts: named } : {}) } : {}),
    ...(f.allowPhotosDelete || cfg?.allowPhotosDelete === true ? { allowPhotosDelete: true } : {}),
    ...(f.allowIworkExport || cfg?.allowIworkExport === true ? { allowIworkExport: true } : {}),
  };
}

function savedConfig(env: NodeJS.ProcessEnv): AppConfig | undefined {
  try { return loadAppConfig(env); } catch { return undefined; }
}

/** The iCloud credentials are read from the Keychain only for the iCloud backend; the native backend needs none. */
async function loadBackend(flag: string | undefined, env: NodeJS.ProcessEnv, allowSend = false, native: NativeFlags = {}): Promise<Backend> {
  const cfg = savedConfig(env);
  const kind = await defaultBackendKind(flag, cfg?.backend);
  const factory = await resolveBackendFactory(kind, nativeOptions(allowSend, env, cfg, false, native));
  if (kind !== 'icloud') return factory(NO_CREDS);
  const creds = await getCredentials();
  if (!creds) throw new UserError('No credentials found. Run: icloud-mcp-server setup');
  return factory(creds);
}

/** Pulls `--backend X` / `--backend=X` and `--allow-send` out of an argument list so that every direct command accepts them. */
function takeBackendFlag(args0: string[]): { rest: string[]; flag: string | undefined; allowSend: boolean; native: NativeFlags } {
  const { rest: args, flags: native } = takeNativeFlags(args0);
  const rest: string[] = [];
  let flag: string | undefined;
  let allowSend = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--allow-send') allowSend = true;
    else if (a === '--backend') {
      const v = args[++i];
      if (v === undefined) throw new UserError('--backend needs a value: icloud or apple-native');
      flag = v;
    } else if (a.startsWith('--backend=')) flag = a.slice('--backend='.length);
    else rest.push(a);
  }
  if (flag !== undefined) parseBackendKind(flag);
  return { rest, flag, allowSend, native };
}

function isReadOnly(flag: unknown, env: NodeJS.ProcessEnv, cfg?: AppConfig): boolean {
  return !!flag || env.ICLOUD_MCP_READ_ONLY === '1' || !!cfg?.readOnly;
}

async function confirm(q: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((res) => rl.question(q, (a) => { rl.close(); res(/^y(es)?$/i.test(a.trim())); }));
}

async function runDirect(group: string, args: string[], e: CliEnv): Promise<void> {
  const sub = args[0];
  const taken = takeBackendFlag(args.slice(1));
  const rest = taken.rest;
  const requireBackend = () => loadBackend(taken.flag, e.env, taken.allowSend, taken.native);
  const json = { json: { type: 'boolean' } } as const;
  const ro = e.env.ICLOUD_MCP_READ_ONLY === '1';
  const key = `${group} ${sub ?? ''}`.trim();
  const print = (s: string) => e.out(s);
  switch (key) {
    case 'mail folders': { const { values } = parse(rest, { ...json }, false); print(await cmd.mailFolders(await requireBackend(), values)); return; }
    case 'mail search': {
      const { values } = parse(rest, { ...json, folder: { type: 'string' }, from: { type: 'string' }, subject: { type: 'string' }, text: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' }, unseen: { type: 'boolean' }, limit: { type: 'string' } }, false);
      const { limit, ...v } = values as Record<string, string | boolean | undefined>;
      print(await cmd.mailSearch(await requireBackend(), { ...(v as cmd.MailSearchOpts), limit: num(limit as string | undefined, '--limit') }));
      return;
    }
    case 'mail read': {
      const { values, positionals } = parse(rest, { ...json });
      if (positionals.length !== 2) throw new UserError('Usage: icloud-mcp-server mail read <folder> <uid>');
      print(await cmd.mailRead(await requireBackend(), positionals[0]!, positionals[1]!, values));
      return;
    }
    case 'mail send': {
      const { values } = parse(rest, { ...json, to: { type: 'string', multiple: true }, cc: { type: 'string', multiple: true },
        subject: { type: 'string' }, body: { type: 'string' }, yes: { type: 'boolean' } }, false);
      const o = { ...values, to: values.to ?? [], readOnly: ro } as cmd.MailSendOpts;
      // The preview/refusal must not need credentials.
      print(await cmd.mailSend(o.yes && !ro ? await requireBackend() : ({} as Backend), o));
      return;
    }
    case 'calendar list': { const { values } = parse(rest, { ...json }, false); print(await cmd.calendarList(await requireBackend(), values)); return; }
    case 'calendar events': {
      const { values } = parse(rest, { ...json, calendar: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } }, false);
      print(await cmd.calendarEvents(await requireBackend(), values));
      return;
    }
    case 'calendar create': {
      const { values } = parse(rest, { ...json, title: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' },
        calendar: { type: 'string' }, location: { type: 'string' } }, false);
      if (ro) throw new UserError('Read-only mode is on (ICLOUD_MCP_READ_ONLY=1): write commands are disabled.');
      print(await cmd.calendarCreate(await requireBackend(), { ...values, readOnly: false }));
      return;
    }
    case 'contacts search': {
      const { values, positionals } = parse(rest, { ...json, limit: { type: 'string' } });
      print(await cmd.contactsSearch(await requireBackend(), positionals.join(' '), { json: values.json, limit: num(values.limit, '--limit') }));
      return;
    }
    case 'contacts get': {
      const { values, positionals } = parse(rest, { ...json });
      print(await cmd.contactsGet(await requireBackend(), positionals[0] ?? '', values));
      return;
    }
    case 'reminders lists': { const { values } = parse(rest, { ...json }, false); print(await cmd.remindersLists(await requireBackend(), values)); return; }
    case 'reminders list': {
      const { values } = parse(rest, { ...json, list: { type: 'string' }, all: { type: 'boolean' } }, false);
      print(await cmd.remindersList(await requireBackend(), values));
      return;
    }
    default:
      throw new UserError(`Unknown command: ${[group, sub].filter(Boolean).join(' ')}. Run: icloud-mcp-server help`);
  }
}

async function runStdio(args0: string[], e: CliEnv): Promise<void> {
  const { rest: args, flags } = takeNativeFlags(args0);
  const { values } = parse(args, { 'read-only': { type: 'boolean' }, backend: { type: 'string' }, 'allow-send': { type: 'boolean' } }, false);
  const cfg = savedConfig(e.env); // a broken config is ignored in stdio mode
  const kind = await defaultBackendKind(values.backend, cfg?.backend);
  const native = nativeOptions(values['allow-send'], e.env, cfg, values['read-only'], flags);
  const factory = await resolveBackendFactory(kind, native);
  const build = await resolveServerBuilder(kind, native);
  // Only the iCloud backend needs the Keychain.
  let creds: Creds = NO_CREDS;
  if (kind === 'icloud') {
    const stored = await getCredentials();
    if (!stored) throw new UserError('Run: icloud-mcp-server setup');
    creds = stored;
  }
  const readOnly = isReadOnly(values['read-only'], e.env, cfg);
  // Nothing but the MCP protocol may be written to stdout.
  const server = build(factory(creds), { readOnly });
  await server.connect(new StdioServerTransport());
}

async function runServe(args0: string[], e: CliEnv): Promise<void> {
  const { rest: args, flags } = takeNativeFlags(args0);
  const { values } = parse(args, { port: { type: 'string' }, tunnel: { type: 'string' }, hostname: { type: 'string' },
    'tunnel-name': { type: 'string' }, 'read-only': { type: 'boolean' }, backend: { type: 'string' }, 'allow-send': { type: 'boolean' } }, false);
  const cfg = loadAppConfig(e.env);
  let changed = false;
  if (values.backend !== undefined) { cfg.backend = parseBackendKind(values.backend); changed = true; }
  if (values.port !== undefined) { cfg.port = validatePort(num(values.port, '--port')); changed = true; }
  if (values.tunnel !== undefined) {
    if (!['tailscale', 'cloudflare', 'none'].includes(values.tunnel)) throw new UserError('--tunnel must be tailscale, cloudflare or none');
    cfg.tunnel = { kind: values.tunnel as TunnelKind, ...(cfg.tunnel.cloudflare ? { cloudflare: cfg.tunnel.cloudflare } : {}) };
    changed = true;
  }
  if (values.hostname !== undefined || values['tunnel-name'] !== undefined) {
    const prev = cfg.tunnel.cloudflare;
    const hostname = values.hostname ?? prev?.hostname;
    const tunnelName = values['tunnel-name'] ?? prev?.tunnelName;
    if (!hostname || !tunnelName) throw new UserError('Cloudflare needs both --hostname and --tunnel-name');
    cfg.tunnel = { kind: values.tunnel ? (values.tunnel as TunnelKind) : 'cloudflare', cloudflare: { hostname, tunnelName } };
    changed = true;
  }
  if (values['read-only']) { cfg.readOnly = true; changed = true; }
  if (changed) saveAppConfig(cfg, e.env);

  const kind = await defaultBackendKind(undefined, cfg.backend);
  // --allow-send and the other native switches (--apps, --disable-apps, --allow-files-write, --allow-shortcut-run, --allow-photos-delete,
  // --allow-iwork-export) are never saved: they apply to this run only. The saved config keys are the persistent switches.
  const native = nativeOptions(values['allow-send'], e.env, cfg, values['read-only'], flags);
  const factory = await resolveBackendFactory(kind, native);
  const build = await resolveServerBuilder(kind, native);
  if (kind === 'icloud' && !(await getCredentials())) throw new UserError('Run: icloud-mcp-server setup');
  const secret = await getServerSecret();
  const pairingCode = await getPairingCode();
  const tcfg: TunnelConfig = { ...cfg.tunnel, port: cfg.port };
  const log = (l: string) => e.err(l);
  const tunnel = await startTunnel(tcfg, log);
  let srv: Awaited<ReturnType<typeof startServer>>;
  try {
    srv = await startServer({
      port: cfg.port, publicUrl: tunnel.publicUrl, secret, pairingCode, backendFactory: factory,
      buildServer: build,
      credentials: async () => (kind === 'icloud' ? await getCredentials() : NO_CREDS),
      ...(cfg.extraRedirectUris ? { extraRedirectUris: cfg.extraRedirectUris } : {}),
      readOnly: isReadOnly(values['read-only'], e.env, cfg), log,
    });
  } catch (err) {
    await tunnel.stop().catch(() => undefined);
    throw err;
  }
  e.out(`Connector URL: ${tunnel.publicUrl.replace(/\/+$/, '')}/mcp`);
  e.out('Add it in claude.ai: Settings > Connectors > Add custom connector.');
  // The pairing code is only printed to an interactive terminal, never into service logs.
  e.out(e.stdinIsTTY ? `Pairing code: ${pairingCode}` : 'Pairing code: run `icloud-mcp-server pairing-code`');
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      try { await tunnel.stop(); } catch { /* ignore */ }
      try { await srv.close(); } catch { /* ignore */ }
      process.exit(0);
    })();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function runGrant(args: string[], e: CliEnv, deps: CliDeps): Promise<number> {
  const { positionals } = parse(args, {});
  const target = positionals[0];
  if ((deps.platform ?? process.platform) !== 'darwin') throw new UserError('grant needs macOS.');
  const native = await import('./native/index.js');
  const apps: readonly string[] = target === 'all' ? native.GRANTABLE : target ? [target] : [];
  if (positionals.length !== 1 || !apps.length || !apps.every((a) => native.isGrantable(a))) {
    throw new UserError(`Usage: icloud-mcp-server grant <${[...native.GRANTABLE, 'all'].join('|')}>`);
  }
  const grant = deps.grant ?? ((app: Grantable) => native.grantApp(app));
  let failed = 0;
  for (const app of apps as Grantable[]) {
    e.out(`Asking macOS for access to ${app}. A prompt will appear on your screen: choose Allow.`);
    const r = await grant(app);
    if (r.granted) e.out(`${app}: granted${r.note ? ` (${r.note})` : ''}`);
    else { failed++; e.out(`${app}: not granted (${r.status}).${r.fix ? ` Enable it in ${r.fix}.` : ''}`); }
  }
  return failed ? 1 : 0;
}

async function runStatus(e: CliEnv, deps: CliDeps = {}): Promise<void> {
  const cfg = loadAppConfig(e.env);
  const kind = await defaultBackendKind(undefined, cfg.backend);
  // The native backend needs no iCloud credentials, so the Keychain is not read for it.
  const creds = kind === 'icloud' ? await getCredentials() : NO_CREDS;
  e.out(kind === 'icloud'
    ? `Backend: icloud\nCredentials: ${creds ? `stored in Keychain (${creds.appleId})` : 'none'}`
    : 'Backend: apple-native\nCredentials: not needed (reads the Apple apps on this Mac)');
  const st = await serviceState();
  e.out(`Service: ${!st.installed && !st.loaded ? 'not installed' : st.running ? `running (pid ${st.pid})` : st.loaded ? `loaded, not running${st.lastExitCode !== undefined ? ` (last exit code ${st.lastExitCode})` : ''}` : 'installed, not loaded'}`);
  let healthy = false;
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}/healthz`, { signal: AbortSignal.timeout(2000) });
    healthy = r.ok;
  } catch { /* not reachable */ }
  e.out(`Server (127.0.0.1:${cfg.port}/healthz): ${healthy ? 'ok' : 'not reachable'}`);
  let tun: Awaited<ReturnType<typeof tunnelStatus>> | undefined;
  try { tun = await tunnelStatus({ ...cfg.tunnel, port: cfg.port }); } catch { /* ignore */ }
  e.out(`Tunnel (${cfg.tunnel.kind}): ${tun ? `${tun.running ? 'running' : 'not running'}${tun.detail ? `, ${tun.detail}` : ''}` : 'unknown'}`);
  e.out(`Read-only: ${isReadOnly(false, e.env, cfg) ? 'yes' : 'no'}`);
  if (kind !== 'icloud') {
    e.out(`Sending (mail_send, messages_send): ${cfg.allowSend ? 'allowed (config)' : 'refused (start with --allow-send or set allowSend in the config)'}`);
    const o = nativeOptions(false, e.env, cfg);
    e.out(`Toolsets loaded at start: ${[...resolveToolsets(o.toolsets)].join(', ')} (toolsets_enable adds more while a session runs; see README)`);
    e.out(`Apps: ${o.apps ? o.apps.filter((a) => !o.disableApps?.includes(a)).join(', ') : `all${o.disableApps ? ` except ${o.disableApps.join(', ')}` : ''}`}`);
    e.out(`Opt-in switches (config or launch flag): files write ${o.allowFilesWrite ? 'on' : 'off'}, shortcut run ${o.allowShortcutRun ? (o.allowedShortcuts?.length ? `on (${o.allowedShortcuts.length} named)` : 'on (any)') : 'off'}, photos delete ${o.allowPhotosDelete ? 'on' : 'off'}, iWork export ${o.allowIworkExport ? 'on' : 'off'}`);
    for (const l of describePathSettings(o)) e.out(l);
    e.out('Permissions per app (passive check):');
    try {
      const st = await (deps.nativeStatus ?? (async () => (await import('./native/helperInstall.js')).loadNativeStatus()))();
      for (const l of formatNativeStatus(st)) e.out(l);
    } catch (err) {
      e.out(`  unavailable: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }
  if (cfg.cloudflare) e.out(`Cloudflare Worker: ${cfg.cloudflare.name}${cfg.cloudflare.url ? ` (${cfg.cloudflare.url}, connector ${cfg.cloudflare.url}/mcp)` : ''}`);
  if (creds && healthy && tun?.running && tun.publicUrl) {
    e.out(`Connector URL: ${tun.publicUrl.replace(/\/+$/, '')}/mcp`);
  } else if (!creds) e.out('Next: icloud-mcp-server setup');
  else if (!healthy) e.out('Next: icloud-mcp-server serve (or icloud-mcp-server install-service)');
  else e.out('Next: start the tunnel (icloud-mcp-server serve), see the tunnel help');
}

export async function run(argv: string[], e: CliEnv = defaultEnv(), deps: CliDeps = {}): Promise<number> {
  try {
    const [c, ...rest] = argv;
    if (c === undefined) {
      if (e.stdinIsTTY) { e.out(HELP); return 0; }
      await runStdio([], e);
      return 0;
    }
    if (c === 'vps' || c === 'deploy' || c === 'setup' || c === 'serve') {
      // The VPS mode: `vps ...`, and its aliases `setup --mode vps`, `serve --mode vps`, `deploy vps ...`.
      const vps = c === 'vps' ? rest : (await import('./vps/cliVps.js')).vpsAlias(argv);
      if (vps) return await (await import('./vps/cliVps.js')).runVps(vps, e);
    }
    switch (c) {
      case 'help': case '--help': case '-h': e.out(HELP); return 0;
      case '--version': case '-v': case 'version': e.out(version()); return 0;
      case 'stdio': case '--stdio': await runStdio(rest, e); return 0;
      case 'setup': {
        const { values } = parse(rest, { 'apple-id': { type: 'string' }, 'read-only': { type: 'boolean' }, 'no-cloudflare': { type: 'boolean' },
          yes: { type: 'boolean' }, backend: { type: 'string' } }, false);
        const launch = detectLaunchCommand();
        await runSetup({
          ...(values['apple-id'] ? { appleId: values['apple-id'] } : {}),
          ...(values['read-only'] ? { launch: { command: launch.command, args: [...launch.args, '--read-only'] }, readOnly: true } : {}),
          ...(values['no-cloudflare'] ? { noCloudflare: true } : {}),
          ...(values.yes ? { yes: true } : {}),
          ...(values.backend !== undefined ? { backend: parseBackendKind(values.backend) } : {}),
          env: e.env,
        });
        return 0;
      }
      case 'deploy': {
        const [target, ...r] = rest;
        if (target !== 'cloudflare') throw new UserError('Usage: icloud-mcp-server deploy cloudflare [--read-only] [--name N] [--rotate-code] [--extra-redirect-uri URI]... [--yes] [--dry-run]');
        const { values } = parse(r, { 'read-only': { type: 'boolean' }, name: { type: 'string' }, 'rotate-code': { type: 'boolean' },
          'extra-redirect-uri': { type: 'string', multiple: true }, yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' } }, false);
        let cfg: AppConfig | undefined;
        try { cfg = loadAppConfig(e.env); } catch { /* ignore */ }
        await deployCloudflare({
          readOnly: isReadOnly(values['read-only'], e.env, cfg),
          ...(values.name !== undefined ? { name: values.name } : {}),
          ...(values['extra-redirect-uri']?.length ? { extraRedirectUris: values['extra-redirect-uri'] } : {}),
          rotateCode: !!values['rotate-code'], yes: !!values.yes, dryRun: !!values['dry-run'],
        }, { io: { ...defaultIO(), out: e.out }, env: e.env });
        return 0;
      }
      case 'logout': {
        const { values } = parse(rest, { yes: { type: 'boolean' } }, false);
        if (!values.yes) {
          if (!e.stdinIsTTY) throw new UserError('Refusing to delete without confirmation. Re-run with --yes.');
          if (!(await confirm('Delete the stored credentials and server secrets? [y/N] '))) { e.out('Cancelled.'); return 0; }
        }
        await deleteAll();
        e.out('Deleted all stored data from the Keychain.');
        return 0;
      }
      case 'serve': await runServe(rest, e); return 0;
      case 'pairing-code': {
        const { values } = parse(rest, { rotate: { type: 'boolean' } }, false);
        e.out(values.rotate ? await rotatePairingCode() : await getPairingCode());
        return 0;
      }
      case 'install-service': {
        const { values } = parse(rest, { 'dry-run': { type: 'boolean' }, 'read-only': { type: 'boolean' } }, false);
        let cfg: AppConfig | undefined;
        try { cfg = loadAppConfig(e.env); } catch { /* ignore */ }
        await installService({ dryRun: values['dry-run'], readOnly: !!values['read-only'] || !!cfg?.readOnly, out: e.out });
        return 0;
      }
      case 'uninstall-service': {
        const { values } = parse(rest, { 'dry-run': { type: 'boolean' } }, false);
        await uninstallService({ dryRun: values['dry-run'], out: e.out });
        return 0;
      }
      case 'grant': return await runGrant(rest, e, deps);
      case 'status': await runStatus(e, deps); return 0;
      case 'config': e.out(JSON.stringify(loadAppConfig(e.env), null, 2)); return 0;
      case 'mail': case 'calendar': case 'contacts': case 'reminders': await runDirect(c, rest, e); return 0;
      default: throw new UserError(`Unknown command: ${c}. Run: icloud-mcp-server help`);
    }
  } catch (err) {
    e.err(err instanceof UserError ? err.message : `Error: ${(err as Error).message ?? 'unexpected failure'}`);
    return 1;
  }
}

export async function main(argv: string[]): Promise<void> {
  const code = await run(argv);
  if (code !== 0) process.exit(code);
}
