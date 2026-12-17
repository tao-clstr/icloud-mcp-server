/* Backend selection.
 *
 * Extension point: a backend is a `BackendFactory` (see types.ts). Two kinds exist:
 *   - 'icloud'       the protocol clients in this package (IMAP/SMTP, CalDAV, CardDAV). Works on every OS.
 *   - 'apple-native' direct access to the Apple apps installed on a Mac (Mail, Calendar, Contacts, Reminders, plus
 *                    Notes, Messages, Photos and Music), see ./native. No Apple ID and no app-specific password.
 *                    It is the default on a Mac where it is usable.
 *
 * The native code is loaded lazily and only when this kind is selected; the Cloudflare Worker never imports it.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createBackend } from './backend.js';
import { buildMcpServer } from './mcp.js';
import { helperBuildable, resolveHelperPath } from './native/lib/helper.js';
import { UserError, type Backend, type BackendFactory } from './types.js';

export type BackendKind = 'icloud' | 'apple-native';
export const BACKEND_KINDS: readonly BackendKind[] = ['icloud', 'apple-native'];

/** What the native backend is told about the server (type only: no native code is loaded on another platform). */
export type NativeOptions = import('./native/index.js').NativeOptions;

export type NativeModule = Pick<typeof import('./native/index.js'), 'createAppleNativeBackend' | 'buildNativeConfig' | 'registerExtraTools' | 'resolveToolsets'>;
export type NativeLoader = () => Promise<NativeModule>;

const defaultLoader: NativeLoader = () => import('./native/index.js');

export type ServerBuilder = (backend: Backend, o?: { readOnly?: boolean }) => McpServer;

export interface NativeProbe {
  platform: NodeJS.Platform;
  helperPresent(): boolean;
  helperBuildable(): boolean;
}

const defaultProbe: NativeProbe = { platform: process.platform, helperPresent: () => resolveHelperPath() !== null, helperBuildable };

/** macOS, and the Swift helper (Calendar, Reminders, Contacts, Photos) is either already built or can be built here. */
export function nativeAvailable(probe: Partial<NativeProbe> = {}): boolean {
  const p = { ...defaultProbe, ...probe };
  return p.platform === 'darwin' && (p.helperPresent() || p.helperBuildable());
}

async function loadNative(load: NativeLoader): Promise<NativeModule> {
  if (process.platform !== 'darwin') throw new UserError('The native Apple backend needs macOS. Use --backend icloud.');
  return load();
}

export async function resolveBackendFactory(kind: BackendKind, native: NativeOptions = {}, load: NativeLoader = defaultLoader): Promise<BackendFactory> {
  if (kind === 'icloud') return createBackend;
  if (kind === 'apple-native') {
    const mod = await loadNative(load);
    const config = mod.buildNativeConfig(native);
    return () => mod.createAppleNativeBackend(config, { UserError }) as unknown as Backend;
  }
  throw new UserError('--backend must be icloud or apple-native');
}

/**
 * The function that builds one MCP server for a backend: `buildMcpServer` for iCloud; for the native backend the same
 * server plus the tools only it has (`registerExtraTools`). `mail_send` exists only when sending was explicitly allowed.
 * Used by stdio and by serve, so both expose the same tools.
 */
export async function resolveServerBuilder(kind: BackendKind, native: NativeOptions = {}, load: NativeLoader = defaultLoader): Promise<ServerBuilder> {
  if (kind === 'icloud') return buildMcpServer;
  const mod = await loadNative(load);
  const config = mod.buildNativeConfig(native);
  // The loaded toolsets are shared by every server this builder creates: `serve` builds one server per request, and a toolset
  // enabled with toolsets_enable during one request must still be there for the next. It lives in memory only.
  const loaded = mod.resolveToolsets(native.toolsets);
  // The 18 base tools follow --apps / --disable-apps like every other tool: a switched-off app lists none of them.
  const skipApps = new Set(Object.entries(config.apps).filter(([, a]) => a.enabled === false).map(([id]) => id));
  return (backend, o = {}) => {
    const readOnly = o.readOnly === true || native.readOnly === true;
    const server = buildMcpServer(backend, { readOnly, sendEnabled: native.allowSend === true, ...(skipApps.size ? { skipApps } : {}) });
    mod.registerExtraTools(server, backend, { config, readOnly, loaded });
    return server;
  };
}

export function parseBackendKind(v: string): BackendKind {
  if (!(BACKEND_KINDS as readonly string[]).includes(v)) throw new UserError('--backend must be icloud or apple-native');
  return v as BackendKind;
}

/** Explicit choice (flag, then saved config), else the native backend on a Mac where it is usable, else iCloud. */
export async function defaultBackendKind(
  flag: string | undefined,
  saved: BackendKind | undefined,
  platform: NodeJS.Platform = process.platform,
  probe: Partial<NativeProbe> = {},
): Promise<BackendKind> {
  if (flag !== undefined) return parseBackendKind(flag);
  if (saved) return saved;
  return nativeAvailable({ ...probe, platform }) ? 'apple-native' : 'icloud';
}
