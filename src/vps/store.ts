/* Encrypted store on the data volume. One AES-256-GCM file per kind, key = HKDF-SHA256(ICLOUD_MCP_DATA_KEY, info = file name),
 * written atomically (temp file, fsync, rename) with mode 0600 inside a 0700 folder. The key itself is never written. */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { UserError } from '../types.js';
import type { SessionSnapshot } from './protocol.js';
import type { VpsCredentials, VpsMeta, VpsServerSecrets, VpsStore } from './types.js';

const FILES = ['credentials.enc', 'session.enc', 'meta.enc', 'server.enc'] as const;
type FileName = (typeof FILES)[number];
/** What belongs to the Apple account. `server.enc` (OAuth secret, pairing code) belongs to the connectors and stays. */
const ACCOUNT_FILES: readonly FileName[] = ['credentials.enc', 'session.enc', 'meta.enc'];
const MAGIC = Buffer.from('IMV1');
const MAX_FILE = 64 * 1024 * 1024;

const DECRYPT_HELP = 'The data volume cannot be decrypted: ICLOUD_MCP_DATA_KEY is not the key it was written with (or the file is damaged). Put back the original ICLOUD_MCP_DATA_KEY, or empty the data folder and set the account up again.';

const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newPairingCode(): string {
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (b) => PAIRING_ALPHABET[b % PAIRING_ALPHABET.length]!);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

export function createVpsStore(dataDir: string, key: Buffer): VpsStore {
  if (key.length !== 32) throw new UserError('ICLOUD_MCP_DATA_KEY must decode to exactly 32 bytes.');
  const fileKeys = new Map<FileName, Buffer>();
  const keyFor = (name: FileName): Buffer => {
    let k = fileKeys.get(name);
    if (!k) { k = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), `icloud-mcp/vps/v1/${name}`, 32)); fileKeys.set(name, k); }
    return k;
  };
  const aad = (name: FileName) => Buffer.from(`icloud-mcp/vps/v1/${name}`);

  const seal = (name: FileName, value: unknown): Buffer => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', keyFor(name), iv);
    c.setAAD(aad(name));
    const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
    return Buffer.concat([MAGIC, iv, ct, c.getAuthTag()]);
  };
  const open = <T>(name: FileName, raw: Buffer): T => {
    try {
      if (raw.length < MAGIC.length + 12 + 16 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) throw 0;
      const iv = raw.subarray(MAGIC.length, MAGIC.length + 12);
      const d = createDecipheriv('aes-256-gcm', keyFor(name), iv);
      d.setAAD(aad(name));
      d.setAuthTag(raw.subarray(raw.length - 16));
      const pt = Buffer.concat([d.update(raw.subarray(MAGIC.length + 12, raw.length - 16)), d.final()]);
      return JSON.parse(pt.toString('utf8')) as T;
    } catch {
      throw new UserError(DECRYPT_HELP);
    }
  };

  async function ensureDir(): Promise<void> {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    await fs.chmod(dataDir, 0o700);
  }

  async function read<T>(name: FileName): Promise<T | null> {
    let raw: Buffer;
    try {
      const h = await fs.open(join(dataDir, name), 'r');
      try {
        const st = await h.stat();
        if (st.size > MAX_FILE) throw new UserError(DECRYPT_HELP);
        raw = await h.readFile();
      } finally { await h.close(); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    return open<T>(name, raw);
  }

  let tmpCounter = 0;
  async function writeNow(name: FileName, value: unknown): Promise<void> {
    await ensureDir();
    const target = join(dataDir, name);
    const tmp = join(dataDir, `.${name}.${process.pid}.${++tmpCounter}.tmp`);
    const h = await fs.open(tmp, 'w', 0o600);
    try {
      await h.writeFile(seal(name, value));
      await h.sync();
    } catch (e) {
      await h.close().catch(() => undefined);
      await fs.rm(tmp, { force: true });
      throw e;
    }
    await h.close();
    try { await fs.rename(tmp, target); } catch (e) { await fs.rm(tmp, { force: true }); throw e; }
  }

  // Every write (and the first-use creation of the server secrets) goes through one queue: two session.changed notifications in a
  // row never interleave, and the last one queued is the one on disk.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  async function removeFiles(files: readonly FileName[]): Promise<void> {
    await Promise.all(files.map((f) => fs.rm(join(dataDir, f), { force: true })));
    let names: string[] = [];
    try { names = await fs.readdir(dataDir); } catch { /* no folder: nothing to clean */ }
    await Promise.all(names.filter((n) => n.startsWith('.') && n.endsWith('.tmp')).map((n) => fs.rm(join(dataDir, n), { force: true })));
  }

  return {
    loadCredentials: () => read<VpsCredentials>('credentials.enc'),
    saveCredentials: (c) => serial(() => writeNow('credentials.enc', c)),
    loadSession: () => read<SessionSnapshot>('session.enc'),
    saveSession: (s) => serial(() => writeNow('session.enc', s)),
    async loadMeta() { return (await read<VpsMeta>('meta.enc')) ?? {}; },
    saveMeta: (m) => serial(() => writeNow('meta.enc', m)),
    loadServerSecrets: () => serial(async () => {
      const stored = await read<{ secret: string; pairingCode: string }>('server.enc');
      if (stored) return { secret: Buffer.from(stored.secret, 'base64'), pairingCode: stored.pairingCode } satisfies VpsServerSecrets;
      const fresh = { secret: randomBytes(32), pairingCode: newPairingCode() };
      await writeNow('server.enc', { secret: fresh.secret.toString('base64'), pairingCode: fresh.pairingCode });
      return fresh;
    }),
    rotatePairingCode: () => serial(async () => {
      const stored = await read<{ secret: string; pairingCode: string }>('server.enc');
      const next = { secret: stored?.secret ?? randomBytes(32).toString('base64'), pairingCode: newPairingCode() };
      await writeNow('server.enc', next);
      return next.pairingCode;
    }),
    wipeAccount: () => serial(() => removeFiles(ACCOUNT_FILES)),
    wipe: () => serial(() => removeFiles(FILES)),
  };
}
