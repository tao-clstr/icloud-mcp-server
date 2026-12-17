/* VPS mode settings, read from the environment (Docker-friendly). See VpsEnv in types.ts for the variable names. */
import { UserError } from '../types.js';
import { unknownVpsToolsets, VPS_TOOLSET_NAMES } from './toolsets.js';
import type { VpsEnv } from './types.js';

const TRUE = new Set(['1', 'true', 'yes', 'on']);
const FALSE = new Set(['0', 'false', 'no', 'off']);

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (TRUE.has(raw)) return true;
  if (FALSE.has(raw)) return false;
  throw new UserError(`${name} must be 1 or 0.`);
}

/** 32 bytes as 64 hex characters or as base64 (standard or URL-safe, padded or not). The value is never echoed in an error. */
export function parseDataKey(raw: string | undefined): Buffer {
  const fail = (): never => {
    throw new UserError('ICLOUD_MCP_DATA_KEY must be 32 random bytes written as 64 hex characters or as base64 (generate one with: openssl rand -hex 32).');
  };
  const v = raw?.trim();
  if (!v) return fail();
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) {
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) return b;
  }
  return fail();
}

export function readVpsEnv(env: NodeJS.ProcessEnv): VpsEnv {
  const dataKey = parseDataKey(env.ICLOUD_MCP_DATA_KEY);

  let publicUrl: string | undefined;
  const rawUrl = env.ICLOUD_MCP_PUBLIC_URL?.trim();
  if (rawUrl) {
    let u: URL;
    try { u = new URL(rawUrl); } catch { throw new UserError('ICLOUD_MCP_PUBLIC_URL must be a URL such as https://icloud.example.com.'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UserError('ICLOUD_MCP_PUBLIC_URL must start with https://.');
    publicUrl = u.origin + u.pathname.replace(/\/+$/, '');
  }

  const portRaw = (env.ICLOUD_MCP_PORT ?? env.PORT)?.trim(); // PORT: the name the image sets and most hosts use
  const port = portRaw ? Number(portRaw) : 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UserError('ICLOUD_MCP_PORT (or PORT) must be a port number (0 to 65535).');

  const khRaw = env.ICLOUD_MCP_KEEPALIVE_HOURS?.trim();
  const keepaliveHours = khRaw ? Number(khRaw) : 6;
  if (!Number.isFinite(keepaliveHours) || keepaliveHours < 0 || keepaliveHours > 24 * 30) throw new UserError('ICLOUD_MCP_KEEPALIVE_HOURS must be a number of hours (0 turns the check off).');

  const toolsets = (env.ICLOUD_MCP_TOOLSETS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = unknownVpsToolsets(toolsets);
  if (unknown.length) throw new UserError(`ICLOUD_MCP_TOOLSETS: unknown toolset ${unknown.join(', ')}. Valid names: ${VPS_TOOLSET_NAMES.join(', ')}.`);

  return {
    dataDir: env.ICLOUD_MCP_DATA_DIR?.trim() || '/data',
    dataKey,
    ...(publicUrl ? { publicUrl } : {}),
    host: env.ICLOUD_MCP_HOST?.trim() || '0.0.0.0',
    port,
    readOnly: flag(env, 'ICLOUD_MCP_READ_ONLY', false),
    toolsets: [...new Set(toolsets)],
    allowSend: flag(env, 'ICLOUD_MCP_ALLOW_SEND', true),
    allowFilesWrite: flag(env, 'ICLOUD_MCP_ALLOW_FILES_WRITE', false),
    python: env.ICLOUD_MCP_SIDECAR_PYTHON?.trim() || 'python3',
    keepaliveHours,
  };
}
