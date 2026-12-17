/* Local credential storage in the macOS Keychain, through /usr/bin/security only (execFile, never a shell).
 * Secrets are never placed in argv (visible to `ps`): writes go through `security -i` on stdin. */
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import type { Creds } from './types.js';

export interface StoreOpts {
  /** Path of a keychain file (tests). Absent = the user's default keychain. */
  keychain?: string;
}

export const SERVICE = 'icloud-mcp-server';
const SECRET_SERVICE = 'icloud-mcp-server-secret';
const PAIRING_SERVICE = 'icloud-mcp-server-pairing';
const SECURITY = '/usr/bin/security';
const LOCAL_ACCOUNT = 'local';
const NOT_FOUND = 44;

const isMac = (): boolean => process.platform === 'darwin';

interface ExecResult { code: number; stdout: string; stderr: string }

function run(args: string[]): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(SECURITY, args, { encoding: 'utf8', maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1;
      resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

/** Quotes one token for the `security -i` command parser. */
function q(s: string): string {
  if (/[\r\n\0]/.test(s)) throw new Error('Keychain values must not contain line breaks.');
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** Runs one command through `security -i`, sending it on stdin so that no secret reaches argv. */
function runInteractive(command: string): Promise<{ ok: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY, ['-i'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { stderr += d; });
    child.stdout.resume();
    child.on('error', () => reject(new Error('Could not run the macOS security tool.')));
    child.on('close', () => resolve({ ok: stderr.trim() === '' }));
    child.stdin.on('error', () => { /* reported through close */ });
    child.stdin.end(command + '\n');
  });
}

const kc = (o?: StoreOpts): string[] => (o?.keychain ? [o.keychain] : []);

async function writeItem(service: string, account: string, secret: string, o?: StoreOpts): Promise<void> {
  // Remove any previous item first so that a changed account does not leave a stale entry behind.
  await removeItem(service, o);
  const parts = ['add-generic-password', '-U', '-s', q(service), '-a', q(account), '-w', q(secret)];
  if (o?.keychain) parts.push(q(o.keychain));
  const r = await runInteractive(parts.join(' '));
  if (!r.ok) throw new Error('Could not write to the macOS Keychain.');
}

async function readItem(service: string, o?: StoreOpts): Promise<{ account: string; secret: string } | null> {
  // -g prints the password on stderr (never in argv): as 0x<hex> when it is not plain ASCII, else between quotes.
  const r = await run(['find-generic-password', '-s', service, '-g', ...kc(o)]);
  if (r.code === NOT_FOUND) return null;
  if (r.code !== 0) throw new Error('Could not read from the macOS Keychain.');
  const acct = /^\s*"acct"<blob>="(.*)"\s*$/m.exec(r.stdout);
  const pwLine = /^password: (.*)$/m.exec(r.stderr);
  if (!acct || !pwLine) return null;
  const v = pwLine[1];
  const hex = /^0x([0-9A-Fa-f]*)/.exec(v);
  const quoted = /^"(.*)"$/.exec(v);
  let secret: string;
  if (hex) secret = Buffer.from(hex[1], 'hex').toString('utf8');
  else if (quoted) secret = quoted[1];
  else return null;
  return { account: acct[1], secret };
}

async function removeItem(service: string, o?: StoreOpts): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = await run(['delete-generic-password', '-s', service, ...kc(o)]);
    if (r.code === NOT_FOUND) return;
    if (r.code !== 0) throw new Error('Could not delete from the macOS Keychain.');
  }
}

/* ---------------- Credentials ---------------- */

export async function getCredentials(o?: StoreOpts): Promise<Creds | null> {
  if (isMac()) {
    const it = await readItem(SERVICE, o);
    if (it) return { appleId: it.account, appPassword: it.secret };
  }
  const appleId = process.env.ICLOUD_APPLE_ID;
  const appPassword = process.env.ICLOUD_APP_PASSWORD;
  if (appleId && appPassword) return { appleId, appPassword };
  return null;
}

export async function saveCredentials(c: Creds, o?: StoreOpts): Promise<void> {
  if (!isMac()) {
    throw new Error('Keychain storage is macOS only; set ICLOUD_APPLE_ID and ICLOUD_APP_PASSWORD instead');
  }
  if (!c.appleId || !c.appPassword) throw new Error('Apple ID and app-specific password are required.');
  await writeItem(SERVICE, c.appleId, c.appPassword, o);
}

export async function deleteCredentials(o?: StoreOpts): Promise<void> {
  if (!isMac()) return;
  await removeItem(SERVICE, o);
}

/* ---------------- Server secret ---------------- */

let memorySecret: Buffer | undefined;
let memoryPairing: string | undefined;

function parseEnvSecret(v: string): Buffer | null {
  const t = v.trim();
  if (/^[0-9a-fA-F]+$/.test(t) && t.length % 2 === 0 && t.length >= 64) return Buffer.from(t, 'hex');
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) {
    const b = Buffer.from(t, 'base64');
    if (b.length >= 32) return b;
  }
  return null;
}

export async function getServerSecret(o?: StoreOpts): Promise<Buffer> {
  if (isMac()) {
    const it = await readItem(SECRET_SERVICE, o);
    if (it && /^[0-9a-f]{64}$/.test(it.secret)) return Buffer.from(it.secret, 'hex');
    const fresh = randomBytes(32);
    await writeItem(SECRET_SERVICE, LOCAL_ACCOUNT, fresh.toString('hex'), o);
    return fresh;
  }
  const env = process.env.ICLOUD_MCP_SECRET;
  if (env) {
    const b = parseEnvSecret(env);
    if (!b) throw new Error('ICLOUD_MCP_SECRET must be hex or base64 and at least 32 bytes.');
    return b;
  }
  memorySecret ??= randomBytes(32);
  return memorySecret;
}

/* ---------------- Pairing code ---------------- */

/** Unambiguous alphabet: no 0, O, 1, I or L (31 symbols). */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export async function getPairingCode(o?: StoreOpts): Promise<string> {
  if (isMac()) {
    const it = await readItem(PAIRING_SERVICE, o);
    if (it && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(it.secret)) return it.secret;
    return rotatePairingCode(o);
  }
  memoryPairing ??= generateCode();
  return memoryPairing;
}

export async function rotatePairingCode(o?: StoreOpts): Promise<string> {
  const code = generateCode();
  if (isMac()) await writeItem(PAIRING_SERVICE, LOCAL_ACCOUNT, code, o);
  else memoryPairing = code;
  return code;
}

export async function deleteAll(o?: StoreOpts): Promise<void> {
  memorySecret = undefined;
  memoryPairing = undefined;
  if (!isMac()) return;
  await removeItem(SERVICE, o);
  await removeItem(SECRET_SERVICE, o);
  await removeItem(PAIRING_SERVICE, o);
}
