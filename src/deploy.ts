/* `deploy cloudflare`: publishes the Worker to the user's own Cloudflare account through wrangler.
 *
 * Secrets (Apple ID, app-specific password, pairing code) are written to a temporary 0600 file that is handed to
 * wrangler and deleted in a `finally`. They never appear in argv, in logs or in the local configuration. */
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAppConfig, saveAppConfig } from './appConfig.js';
import { createCalendarService } from './calendar.js';
import { verifyImap } from './mail.js';
import { UserError, type Creds } from './types.js';
import { parseExtraRedirectUris } from './worker/redirects.js';

export interface PromptIO {
  prompt(q: string): Promise<string>;
  promptHidden(q: string): Promise<string>;
  out(s: string): void;
}

export const PASSWORD_HELP =
  'Create one at https://appleid.apple.com (Sign-In and Security > App-Specific Passwords). ' +
  'Guide: https://support.apple.com/en-us/102654';

/** Normalises spaces/case and checks the xxxx-xxxx-xxxx-xxxx shape. Returns null when invalid. */
export function normalisePassword(raw: string): string | null {
  const t = raw.trim().toLowerCase().replace(/\s+/g, '');
  const compact = t.replace(/-/g, '');
  if (!/^[a-z]{16}$/.test(compact)) return null;
  if (t.includes('-') && !/^[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}$/.test(t)) return null;
  return compact.replace(/(.{4})(?=.)/g, '$1-');
}

export interface RunResult { code: number; stdout: string; stderr: string }
export interface RunOptions {
  cwd: string;
  /** The user must interact (browser login, prompts): stdin is inherited and the output is shown as it arrives. */
  interactive?: boolean;
}
/** Runs one program. Injected in tests; the default really spawns the process. */
export type Runner = (command: string, args: string[], opts: RunOptions) => Promise<RunResult>;

export interface DeployOptions {
  readOnly?: boolean;
  name?: string;
  rotateCode?: boolean;
  /** Extra OAuth redirect URIs for other MCP clients (sent as EXTRA_REDIRECT_URIS, exact match). */
  extraRedirectUris?: string[];
  /** Skip the confirmation question. */
  yes?: boolean;
  /** Print the plan and run nothing. */
  dryRun?: boolean;
  /** Credentials already entered and verified (by `setup`): they are not asked again. */
  creds?: Creds;
}

export interface DeployDeps {
  io: PromptIO;
  run?: Runner;
  platform?: NodeJS.Platform;
  /** Path flavour used to build paths (tests simulate Windows with path.win32). */
  pathMod?: typeof path.posix;
  packageRoot?: string;
  nodeVersion?: string;
  tmpRoot?: string;
  env?: NodeJS.ProcessEnv;
  verify?: (c: Creds) => Promise<void>;
  makeCode?: () => string;
  fileExists?: (p: string) => boolean;
  now?: () => Date;
}

export interface DeployResult {
  dryRun: boolean;
  name: string;
  url?: string;
  connectorUrl?: string;
  /** Present only when a new code was generated. */
  pairingCode?: string;
}

export const DEFAULT_WORKER_NAME = 'icloud-mcp';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MIN_NODE = 22;

/* ---------------- Pure helpers ---------------- */

/** Same alphabet and shape as the pairing code of the local server: no 0, O, 1, I or L. */
export function generateOwnerCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[randomInt(alphabet.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export function npxCommand(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'npx.cmd' : 'npx';
}

export const WRANGLER = ['-y', 'wrangler@4'] as const;

export function packageRootFromUrl(url: string): string {
  return path.resolve(path.dirname(fileURLToPath(url)), '..');
}

export function wranglerConfigPath(pathMod: typeof path.posix, packageRoot: string): string {
  return pathMod.resolve(packageRoot, 'wrangler.jsonc');
}

export function deployArgs(o: { name: string; config: string; secretsFile?: string }): string[] {
  return [...WRANGLER, 'deploy', '--config', o.config, '--name', o.name, ...(o.secretsFile ? ['--secrets-file', o.secretsFile] : [])];
}

export function bulkArgs(o: { name: string; config: string; secretsFile: string }): string[] {
  return [...WRANGLER, 'secret', 'bulk', o.secretsFile, '--config', o.config, '--name', o.name];
}

/** Quotes one argument for cmd.exe (used only with `shell: true` on Windows). */
export function quoteWindowsArg(a: string): string {
  return /[\s&|<>^()%!"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a;
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
export function stripAnsi(s: string): string { return s.replace(ANSI, ''); }

/** Finds the workers.dev URL in the wrangler output, preferring the one that starts with the Worker name. */
export function parseWorkerUrl(output: string, name?: string): string | undefined {
  const found = [...stripAnsi(output).matchAll(/https:\/\/([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)\.workers\.dev/gi)];
  if (found.length === 0) return undefined;
  const pick = (name && found.find((m) => m[1]!.toLowerCase() === name.toLowerCase())) || found[0]!;
  return pick[0].toLowerCase();
}

/** Removes secret values from text that may be shown to the user. */
export function redact(text: string, secrets: string[]): string {
  let t = text;
  for (const s of secrets) if (s) t = t.split(s).join('***');
  return t;
}

/** The commands `deploy cloudflare` runs, in order, without any secret. */
export function planLines(o: { platform: NodeJS.Platform; pathMod: typeof path.posix; packageRoot: string; name: string }): string[] {
  const npx = npxCommand(o.platform);
  const config = wranglerConfigPath(o.pathMod, o.packageRoot);
  const secretsFile = '<temporary 0600 file with the secrets, deleted afterwards>';
  const show = (args: string[]) => [npx, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  return [
    `1. ${show(['--version'])}`,
    `2. ${show([...WRANGLER, 'whoami'])}`,
    `3. ${show([...WRANGLER, 'login'])}   (only if not signed in: you approve in your browser)`,
    '4. Ask for the Apple ID and the app-specific password (hidden input), test them against iCloud',
    '5. Generate the pairing code (OWNER_CODE) in memory',
    `6. ${show(deployArgs({ name: o.name, config, secretsFile }))}`,
  ];
}

/* ---------------- Real runner ---------------- */

export function spawnRunner(platform: NodeJS.Platform = process.platform): Runner {
  return (command, args, opts) => new Promise<RunResult>((resolve) => {
    const win = platform === 'win32';
    const child = spawn(command, win ? args.map(quoteWindowsArg) : args, {
      cwd: opts.cwd,
      shell: win,
      stdio: [opts.interactive ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { stdout += d; if (opts.interactive) process.stderr.write(d); });
    child.stderr.on('data', (d: string) => { stderr += d; if (opts.interactive) process.stderr.write(d); });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: stderr + String(e.message) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/* ---------------- Credentials ---------------- */

/** CalDAV first; IMAP when CalDAV refuses (an Apple ID that is not an iCloud address has no mailbox but still has a calendar). */
export async function verifyCredentials(c: Creds): Promise<void> {
  try {
    await createCalendarService(c).listCalendars();
  } catch (calErr) {
    try { await verifyImap(c); } catch { throw calErr; }
  }
}

export async function askCredentials(io: PromptIO, verify: (c: Creds) => Promise<void>): Promise<Creds> {
  const appleId = (await io.prompt('Apple ID (email): ')).trim();
  if (!appleId || /[\r\n]/.test(appleId) || !appleId.includes('@')) throw new UserError('Enter a valid Apple ID (email address).');
  const appPassword = normalisePassword(await io.promptHidden('App-specific password (xxxx-xxxx-xxxx-xxxx, input hidden): '));
  if (!appPassword) {
    throw new UserError(`The app-specific password must look like xxxx-xxxx-xxxx-xxxx (16 lowercase letters). Your normal Apple ID password does not work. ${PASSWORD_HELP}`);
  }
  const creds = { appleId, appPassword };
  try {
    await verify(creds);
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    throw new UserError(`Apple rejected these credentials (${reason}). Nothing was deployed. ${PASSWORD_HELP}`);
  }
  return creds;
}

/* ---------------- Main ---------------- */

const yes = (a: string): boolean => /^y(es)?$/i.test(a.trim());

export async function deployCloudflare(opts: DeployOptions, deps: DeployDeps): Promise<DeployResult> {
  const io = deps.io;
  const platform = deps.platform ?? process.platform;
  const pathMod = deps.pathMod ?? path;
  const env = deps.env ?? process.env;
  const root = deps.packageRoot ?? packageRootFromUrl(import.meta.url);
  const name = opts.name ?? DEFAULT_WORKER_NAME;
  if (!NAME_RE.test(name)) throw new UserError('--name must be lowercase letters, digits and dashes (max 63 characters).');
  const extraRedirects = opts.extraRedirectUris ?? [];
  for (const u of extraRedirects) {
    if (parseExtraRedirectUris(u).length !== 1 || /[\s,]/.test(u)) throw new UserError(`--extra-redirect-uri must be an absolute URI (not javascript:, data: or file:): ${u}`);
  }
  const config = wranglerConfigPath(pathMod, root);
  const npx = npxCommand(platform);
  const run = deps.run ?? spawnRunner(platform);
  const at = { cwd: root };

  if (opts.dryRun) {
    io.out(`Dry run: nothing is executed. Worker name: ${name}${opts.readOnly ? ' (read-only)' : ''}. Plan:`);
    for (const l of planLines({ platform, pathMod, packageRoot: root, name })) io.out('  ' + l);
    return { dryRun: true, name };
  }

  // (a) Node and npx
  const major = Number((deps.nodeVersion ?? process.versions.node).split('.')[0]);
  if (!(major >= MIN_NODE)) throw new UserError(`Node.js ${MIN_NODE} or newer is required (found ${deps.nodeVersion ?? process.versions.node}). Install it from https://nodejs.org`);
  if ((await run(npx, ['--version'], at)).code !== 0) {
    throw new UserError(`Could not run ${npx}. Install Node.js ${MIN_NODE}+ (it includes npx) from https://nodejs.org`);
  }
  if (!(deps.fileExists ?? existsSync)(config)) throw new UserError(`The Worker configuration was not found (${config}). Reinstall the package.`);

  // (b) Cloudflare session
  const signedIn = async (): Promise<boolean> => {
    const r = await run(npx, [...WRANGLER, 'whoami'], at);
    return r.code === 0 && !/not authenticated|not logged in/i.test(stripAnsi(r.stdout + r.stderr));
  };
  if (!(await signedIn())) {
    io.out('You are not signed in to Cloudflare. A browser window will open: sign in (or create a free account) and approve the access there.');
    const l = await run(npx, [...WRANGLER, 'login'], { ...at, interactive: true });
    if (l.code !== 0 || !(await signedIn())) throw new UserError('Cloudflare sign-in did not complete. Run the command again once you are signed in.');
  }
  io.out('Signed in to Cloudflare.');

  // (c) Apple credentials, kept in memory only
  const verify = deps.verify ?? verifyCredentials;
  const creds = opts.creds ?? (await askCredentials(io, verify));
  if (!opts.creds) io.out('Apple credentials accepted.');

  // Is this a redeploy of the same Worker? Then the pairing code stays unless asked otherwise.
  let previous: { name: string } | undefined;
  try { previous = loadAppConfig(env).cloudflare; } catch { /* a broken config is not our concern here */ }
  const reuseCode = previous?.name === name && !opts.rotateCode;

  if (!opts.yes) {
    const a = await io.prompt(`Deploy the Worker "${name}" to your Cloudflare account now? (y/n): `);
    if (!yes(a)) { io.out('Cancelled. Nothing was deployed.'); return { dryRun: false, name }; }
  }

  // (d) pairing code, in memory
  const ownerCode = reuseCode ? undefined : (deps.makeCode ?? generateOwnerCode)();
  const secrets: Record<string, string> = {
    ICLOUD_APPLE_ID: creds.appleId,
    ICLOUD_APP_PASSWORD: creds.appPassword,
    READ_ONLY: opts.readOnly ? '1' : '0',
    ...(extraRedirects.length ? { EXTRA_REDIRECT_URIS: extraRedirects.join(' ') } : {}),
    ...(ownerCode ? { OWNER_CODE: ownerCode } : {}),
  };
  const secretValues = [creds.appPassword, ownerCode ?? '', creds.appleId];

  // (e) + (f) secrets file, deploy, cleanup
  const supportsFile = (await run(npx, [...WRANGLER, 'deploy', '--help'], at)).stdout.includes('--secrets-file');
  let output = '';
  const dir = await mkdtemp(path.join(deps.tmpRoot ?? tmpdir(), 'icloud-mcp-'));
  try {
    const file = path.join(dir, 'secrets.json');
    await writeFile(file, JSON.stringify(secrets), { mode: 0o600 });
    io.out('Deploying (this takes a minute; the first deploy also creates a storage namespace)...');
    const fail = (what: string, r: RunResult): never => {
      const tail = redact(stripAnsi(r.stderr || r.stdout), secretValues).trim().split('\n').slice(-12).join('\n');
      throw new UserError(`${what} failed (exit code ${r.code}).${tail ? '\n' + tail : ''}`);
    };
    if (supportsFile) {
      const r = await run(npx, deployArgs({ name, config, secretsFile: file }), { ...at, interactive: true });
      if (r.code !== 0) fail('wrangler deploy', r);
      output = r.stdout + '\n' + r.stderr;
    } else {
      const r = await run(npx, deployArgs({ name, config }), { ...at, interactive: true });
      if (r.code !== 0) fail('wrangler deploy', r);
      output = r.stdout + '\n' + r.stderr;
      const s = await run(npx, bulkArgs({ name, config, secretsFile: file }), at);
      if (s.code !== 0) fail('wrangler secret bulk', s);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // (g) result
  const url = parseWorkerUrl(output, name);
  const cfg = (() => { try { return loadAppConfig(env); } catch { return undefined; } })();
  if (cfg) {
    cfg.cloudflare = { name, ...(url ? { url } : {}), deployedAt: (deps.now ?? (() => new Date()))().toISOString() };
    try { saveAppConfig(cfg, env); } catch { /* the deployment worked; remembering it is optional */ }
  }
  io.out('');
  io.out('Deployed.');
  let connectorUrl: string | undefined;
  if (url) {
    connectorUrl = `${url}/mcp`;
    io.out(`Connector URL: ${connectorUrl}`);
    io.out('Add it in claude.ai: Settings > Connectors > Add custom connector.');
  } else {
    io.out('Could not read the Worker URL from the wrangler output. Find it in the Cloudflare dashboard (Workers & Pages), then add <URL>/mcp in claude.ai: Settings > Connectors > Add custom connector.');
  }
  if (ownerCode) io.out(`Pairing code (shown once, not stored on this computer): ${ownerCode}`);
  else io.out('Pairing code: unchanged (use --rotate-code to generate a new one).');
  io.out('Cost: Free plan: $0.');
  io.out(`To remove it: npx wrangler delete --name ${name}  (then use --rotate-code if you deploy again)`);
  return { dryRun: false, name, ...(url ? { url } : {}), ...(connectorUrl ? { connectorUrl } : {}), ...(ownerCode ? { pairingCode: ownerCode } : {}) };
}
