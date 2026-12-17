/* Non-secret application settings, stored in ~/.config/icloud-mcp-server/config.json (mode 0600).
 * The directory can be overridden with the ICLOUD_MCP_HOME environment variable. */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TunnelConfig } from './tunnel.js';
import { UserError } from './types.js';
import type { BackendKind } from './backends.js';
import { parseAppList, parseDbPaths, parseToolsetList, parseUserPath, type NativeAppId } from './modes.js';

export type StoredTunnel = Omit<TunnelConfig, 'port'>;

export interface AppConfig {
  port: number;
  tunnel: StoredTunnel;
  extraRedirectUris?: string[];
  readOnly?: boolean;
  /** Preferred backend for stdio, serve and the direct commands. */
  backend?: BackendKind;
  /** Native backend only: lets the server send mail (mail_send) and iMessages (messages_send). Absent or false = sending is refused. */
  allowSend?: boolean;
  /** Native backend only: allow-list of apps (see NATIVE_APP_IDS). Absent = every app. */
  apps?: NativeAppId[];
  /** Native backend only: apps to switch off (apps.<app>.enabled = false). */
  disableApps?: NativeAppId[];
  /** Native backend only: toolsets loaded besides the core (see README, "Choosing what gets loaded"): toolset ids and/or "all". Absent or empty = the core only. */
  toolsets?: string[];
  /** Native backend only: lets the server create files and folders in iCloud Drive (files_write_*). Absent or false = refused. */
  allowFilesWrite?: boolean;
  /** Native backend only: lets the server run shortcuts (shortcuts_run). Absent or false = refused. */
  allowShortcutRun?: boolean;
  /** With allowShortcutRun: only these shortcuts may run. Absent or empty = any shortcut. */
  allowedShortcuts?: string[];
  /** Native backend only: lets the server move photos to Recently Deleted (photos_trash). Absent or false = refused. */
  allowPhotosDelete?: boolean;
  /** Native backend only: lets the server export Pages/Numbers/Keynote documents (iwork_export). Absent or false = refused. */
  allowIworkExport?: boolean;
  /** Native backend only: folder where every export goes (Photos, Mail, Messages, Notes, Voice Memos, iWork). Absolute or ~/...; created 0700 when missing. Absent = a private temp folder per app. */
  exportDir?: string;
  /** Native backend only: root of the Files tools (absolute or ~/...). Absent = iCloud Drive. */
  filesRoot?: string;
  /** Native backend only: remember Photos OCR results on disk. Absent = on. */
  ocrCache?: boolean;
  /** Native backend only: database file per app (apps with a database; absolute or ~/...). Safari: History.db only. */
  dbPaths?: Record<string, string>;
  /** Last Cloudflare Worker deployment. The URL is public, not a secret. */
  cloudflare?: CloudflareDeployment;
}

export interface CloudflareDeployment {
  name: string;
  /** https://<name>.<subdomain>.workers.dev, or absent when it could not be read from the wrangler output. */
  url?: string;
  deployedAt?: string;
}

export const DEFAULT_PORT = 3000;
const KINDS = ['tailscale', 'cloudflare', 'none'] as const;
const BACKENDS = ['icloud', 'apple-native'] as const;

export function defaultAppConfig(): AppConfig {
  return { port: DEFAULT_PORT, tunnel: { kind: 'tailscale' } };
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const o = env.ICLOUD_MCP_HOME;
  return o && o.length > 0 ? o : join(homedir(), '.config', 'icloud-mcp-server');
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), 'config.json');
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rejectUnknown(o: Record<string, unknown>, allowed: string[], where: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new UserError(`Invalid config: unknown key "${where}${k}"`);
  }
}

export function validatePort(p: unknown): number {
  if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) {
    throw new UserError('Invalid config: "port" must be an integer between 1 and 65535');
  }
  return p;
}

/** Strict validation of an untrusted value. Throws UserError with a precise message. */
export function validateAppConfig(raw: unknown): AppConfig {
  if (!isObject(raw)) throw new UserError('Invalid config: expected a JSON object');
  rejectUnknown(raw, ['port', 'tunnel', 'extraRedirectUris', 'readOnly', 'backend', 'allowSend', 'apps', 'disableApps', 'toolsets', 'allowFilesWrite', 'allowShortcutRun', 'allowedShortcuts', 'allowPhotosDelete', 'allowIworkExport', 'exportDir', 'filesRoot', 'ocrCache', 'dbPaths', 'cloudflare'], '');
  const port = raw.port === undefined ? DEFAULT_PORT : validatePort(raw.port);

  let tunnel: StoredTunnel = { kind: 'tailscale' };
  if (raw.tunnel !== undefined) {
    const t = raw.tunnel;
    if (!isObject(t)) throw new UserError('Invalid config: "tunnel" must be an object');
    rejectUnknown(t, ['kind', 'cloudflare'], 'tunnel.');
    if (typeof t.kind !== 'string' || !(KINDS as readonly string[]).includes(t.kind)) {
      throw new UserError('Invalid config: "tunnel.kind" must be tailscale, cloudflare or none');
    }
    tunnel = { kind: t.kind as StoredTunnel['kind'] };
    if (t.cloudflare !== undefined) {
      const c = t.cloudflare;
      if (!isObject(c)) throw new UserError('Invalid config: "tunnel.cloudflare" must be an object');
      rejectUnknown(c, ['tunnelName', 'hostname'], 'tunnel.cloudflare.');
      if (typeof c.tunnelName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(c.tunnelName)) {
        throw new UserError('Invalid config: "tunnel.cloudflare.tunnelName" must be a simple name');
      }
      if (typeof c.hostname !== 'string' || !/^(?=.{1,253}$)([A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/.test(c.hostname)) {
        throw new UserError('Invalid config: "tunnel.cloudflare.hostname" must be a host name');
      }
      tunnel.cloudflare = { tunnelName: c.tunnelName, hostname: c.hostname };
    }
    if (tunnel.kind === 'cloudflare' && !tunnel.cloudflare) {
      throw new UserError('Invalid config: tunnel "cloudflare" needs "tunnel.cloudflare" (tunnelName, hostname)');
    }
  }

  const cfg: AppConfig = { port, tunnel };
  if (raw.extraRedirectUris !== undefined) {
    const u = raw.extraRedirectUris;
    if (!Array.isArray(u) || !u.every((x) => typeof x === 'string')) {
      throw new UserError('Invalid config: "extraRedirectUris" must be an array of strings');
    }
    for (const x of u as string[]) {
      let parsed: URL;
      try { parsed = new URL(x); } catch { throw new UserError(`Invalid config: bad redirect URI "${x}"`); }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new UserError(`Invalid config: redirect URI must be http(s): "${x}"`);
      }
    }
    cfg.extraRedirectUris = [...(u as string[])];
  }
  if (raw.readOnly !== undefined) {
    if (typeof raw.readOnly !== 'boolean') throw new UserError('Invalid config: "readOnly" must be a boolean');
    cfg.readOnly = raw.readOnly;
  }
  if (raw.backend !== undefined) {
    if (typeof raw.backend !== 'string' || !(BACKENDS as readonly string[]).includes(raw.backend)) {
      throw new UserError('Invalid config: "backend" must be icloud or apple-native');
    }
    cfg.backend = raw.backend as BackendKind;
  }
  if (raw.allowSend !== undefined) {
    if (typeof raw.allowSend !== 'boolean') throw new UserError('Invalid config: "allowSend" must be a boolean');
    cfg.allowSend = raw.allowSend;
  }
  for (const k of ['apps', 'disableApps'] as const) {
    if (raw[k] === undefined) continue;
    if (!Array.isArray(raw[k]) || !(raw[k] as unknown[]).every((x) => typeof x === 'string')) throw new UserError(`Invalid config: "${k}" must be an array of app names`);
    cfg[k] = parseAppList(raw[k] as string[], `Invalid config: "${k}"`);
  }
  if (raw.toolsets !== undefined) {
    if (!Array.isArray(raw.toolsets) || !(raw.toolsets as unknown[]).every((x) => typeof x === 'string')) throw new UserError('Invalid config: "toolsets" must be an array of toolset names');
    if ((raw.toolsets as string[]).length) cfg.toolsets = parseToolsetList(raw.toolsets as string[], 'Invalid config: "toolsets"');
  }
  for (const k of ['allowFilesWrite', 'allowShortcutRun', 'allowPhotosDelete', 'allowIworkExport'] as const) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] !== 'boolean') throw new UserError(`Invalid config: "${k}" must be a boolean`);
    cfg[k] = raw[k] as boolean;
  }
  for (const k of ['exportDir', 'filesRoot'] as const) {
    if (raw[k] === undefined) continue;
    if (typeof raw[k] !== 'string') throw new UserError(`Invalid config: "${k}" must be a path string (absolute or ~/...)`);
    cfg[k] = parseUserPath(raw[k], `Invalid config: "${k}"`);
  }
  if (raw.ocrCache !== undefined) {
    if (typeof raw.ocrCache !== 'boolean') throw new UserError('Invalid config: "ocrCache" must be a boolean');
    cfg.ocrCache = raw.ocrCache;
  }
  if (raw.dbPaths !== undefined) cfg.dbPaths = parseDbPaths(raw.dbPaths);
  if (raw.allowedShortcuts !== undefined) {
    const a = raw.allowedShortcuts;
    if (!Array.isArray(a) || !a.every((x) => typeof x === 'string' && x.length > 0)) throw new UserError('Invalid config: "allowedShortcuts" must be an array of shortcut names');
    cfg.allowedShortcuts = [...(a as string[])];
  }
  if (raw.cloudflare !== undefined) {
    const c = raw.cloudflare;
    if (!isObject(c)) throw new UserError('Invalid config: "cloudflare" must be an object');
    rejectUnknown(c, ['name', 'url', 'deployedAt'], 'cloudflare.');
    if (typeof c.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(c.name)) {
      throw new UserError('Invalid config: "cloudflare.name" must be a Worker name');
    }
    const dep: CloudflareDeployment = { name: c.name };
    if (c.url !== undefined) {
      let u: URL | undefined;
      try { u = new URL(String(c.url)); } catch { /* handled below */ }
      if (typeof c.url !== 'string' || !u || u.protocol !== 'https:') throw new UserError('Invalid config: "cloudflare.url" must be an https URL');
      dep.url = c.url;
    }
    if (c.deployedAt !== undefined) {
      if (typeof c.deployedAt !== 'string') throw new UserError('Invalid config: "cloudflare.deployedAt" must be a string');
      dep.deployedAt = c.deployedAt;
    }
    cfg.cloudflare = dep;
  }
  return cfg;
}

/** Reads the config; returns the defaults when the file does not exist. */
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const p = configPath(env);
  if (!existsSync(p)) return defaultAppConfig();
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(p, 'utf8')); } catch { throw new UserError(`Invalid config: ${p} is not valid JSON`); }
  return validateAppConfig(parsed);
}

/** Validates then writes the config atomically with mode 0600 (directory 0700). */
export function saveAppConfig(cfg: AppConfig, env: NodeJS.ProcessEnv = process.env): void {
  const valid = validateAppConfig(cfg);
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = configPath(env);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(valid, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
}
