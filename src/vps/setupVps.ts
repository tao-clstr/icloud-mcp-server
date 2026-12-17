/* `vps setup`: the one-time console sign-in of the VPS mode (also the way back when /auth cannot help).
 * Apple ID, real password (hidden), optional app-specific password, then the 2FA code. Works without a TTY: it then reads
 * one answer per stdin line. Passwords and codes are never echoed or logged. */
import { createInterface } from 'node:readline';
import { normalisePassword, type PromptIO } from '../deploy.js';
import { UserError } from '../types.js';
import type { AuthStatus } from './protocol.js';
import type { VpsAccount, VpsEnv, VpsStore } from './types.js';

export interface VpsSetupContext {
  account: VpsAccount;
  store: VpsStore;
  env: VpsEnv;
  /** Called at the end (stops the sidecar). */
  close?: () => Promise<void>;
}

export interface VpsSetupOptions {
  io: PromptIO;
  /** Pre-filled Apple ID (--apple-id). */
  appleId?: string;
  /** Builds the account manager from the environment. Defaults to the real one. */
  context: () => Promise<VpsSetupContext>;
  /** Checks an app-specific password against IMAP / CalDAV. Defaults to `createBackend(...).verify()`. */
  verifyAppPassword?: (c: { appleId: string; appPassword: string }) => Promise<void>;
  now?: () => Date;
  /** Wrong or malformed codes allowed (default 3). */
  maxCodeTries?: number;
}

const ICLOUD_DOMAINS = ['icloud.com', 'me.com', 'mac.com'];
const ADP_STEPS = [
  'Apple needs one more approval because Advanced Data Protection is on:',
  '  1. On your iPhone open Settings, tap your name, then iCloud.',
  '  2. Turn on "Access iCloud Data on the Web".',
  '  3. Approve the request that appears on the iPhone.',
];

/** A sidecar failure as an AuthStatus, so one loop handles both returned states and thrown errors. */
type Attempt = AuthStatus & { badCode?: boolean };
async function attempt(fn: () => Promise<AuthStatus>): Promise<Attempt> {
  try { return await fn(); } catch (e) {
    const o = (e && typeof e === 'object' ? e : {}) as { kind?: unknown; message?: unknown };
    const message = typeof o.message === 'string' ? o.message : undefined;
    const kind = typeof o.kind === 'string' ? o.kind : undefined;
    switch (kind) {
      case 'bad_code': return { state: 'needs_2fa', badCode: true, ...(message ? { message } : {}) };
      case 'adp_approval_required': case 'locked': case 'bad_password': case 'apple_unavailable': case 'needs_2fa': case 'needs_login': case 'not_set_up':
        return { state: kind, ...(message ? { message } : {}) };
      default:
        throw new UserError(kind && message ? message : 'Something went wrong while talking to Apple. Try again in a moment.');
    }
  }
}

function whereToLook(r: AuthStatus): string {
  if (r.deliveryNotice) return r.deliveryNotice;
  if (r.delivery === 'sms') return 'A code was sent to your phone by SMS.';
  if (r.delivery === 'security_key') return 'Apple asks for a security key: this setup cannot use one. Add a trusted phone number to your Apple ID, then run setup again.';
  return 'A code was sent to your trusted Apple devices (iPhone, iPad, Mac): look for the 6-digit code on their screen. Type "sms" below to get a text message instead.';
}

export async function runVpsSetup(o: VpsSetupOptions): Promise<void> {
  const { io } = o;
  const now = o.now ?? (() => new Date());
  const maxTries = o.maxCodeTries ?? 3;

  io.out('iCloud MCP server, VPS mode: one-time Apple sign-in.');
  io.out('  1. Photos, Notes, Drive and Reminders have no official API: this mode signs in like the iCloud website, with your REAL Apple ID password (an app-specific password does not work there).');
  io.out('  2. Apple asks for a 6-digit code (2FA) now, and again about every 1 to 2 months: type it on the /auth page of this server, or run this command again.');
  io.out('  3. These web endpoints are unofficial and Apple can change them at any time: a tool may break until the server is updated.');
  io.out('  4. Advanced Data Protection: if it is on, enable "Access iCloud Data on the Web" in iPhone Settings > [your name] > iCloud, then approve the request on the iPhone.');
  io.out('  5. Everything is stored encrypted in the data volume with ICLOUD_MCP_DATA_KEY. Mail, Calendar and Contacts use an optional app-specific password.');
  io.out('');

  const ctx = await o.context();
  try {
    /* --- Apple ID, password --- */
    const appleId = (o.appleId ?? await io.prompt('Apple ID (email): ')).trim();
    if (!appleId || /[\r\n]/.test(appleId) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(appleId)) throw new UserError('Enter a valid Apple ID (email address).');
    const domain = appleId.split('@')[1]!.toLowerCase();
    if (!ICLOUD_DOMAINS.includes(domain)) {
      io.out(`Note: ${appleId} is not an @icloud.com, @me.com or @mac.com address. Apple can refuse custom domains on the web services: if sign-in fails, use the @icloud.com address of the same account.`);
    }
    const password = await io.promptHidden('Apple ID password (input hidden): ');
    if (!password) throw new UserError('The password cannot be empty.');

    /* --- optional app-specific password --- */
    const verifyApp = o.verifyAppPassword ?? (async (c: { appleId: string; appPassword: string }) => {
      const { createBackend } = await import('../backend.js');
      await createBackend(c).verify();
    });
    let appPassword: string | undefined;
    for (let i = 0; i < 3 && !appPassword; i++) {
      const raw = await io.promptHidden('App-specific password for Mail, Calendar and Contacts (optional, press Enter to skip, input hidden): ');
      if (!raw.trim()) break;
      const pw = normalisePassword(raw);
      if (!pw) { io.out('That does not look like an app-specific password (xxxx-xxxx-xxxx-xxxx, 16 letters). Create one at appleid.apple.com > Sign-In and Security > App-Specific Passwords.'); continue; }
      try { await verifyApp({ appleId, appPassword: pw }); appPassword = pw; io.out('App-specific password accepted.'); }
      catch (e) { io.out(`Apple rejected the app-specific password (${e instanceof Error ? e.message : 'unknown error'}).`); }
    }
    if (!appPassword) io.out('Mail, Calendar and Contacts stay off until an app-specific password is added (run this setup again).');

    /* --- sign in --- */
    io.out('Signing in to Apple...');
    let r = await attempt(() => ctx.account.setCredentials({ appleId, password, ...(appPassword ? { appPassword } : {}) }));
    const saved = 'Your credentials are saved. You can finish the sign-in later';
    const authUrl = ctx.env.publicUrl ? `${ctx.env.publicUrl}/auth` : '/auth on your public URL';
    let tries = 0, resends = 0, adp = 0;
    /** True while no code was requested for the current login: the first pass asks Apple to send one. */
    let fresh = true;

    for (let guard = 0; guard < 30; guard++) {
      if (r.state === 'ok') break;
      if (r.state === 'bad_password') throw new UserError(`Apple refused the Apple ID or password. Run setup again. If the Apple ID is a custom domain, use the @icloud.com address. Do not use an app-specific password here.`);
      if (r.state === 'locked') throw new UserError('Apple locked this account. Unlock it at https://iforgot.apple.com, then run setup again.');
      if (r.state === 'apple_unavailable') throw new UserError(`Apple's servers did not answer. ${saved}: run setup again in a few minutes, or open ${authUrl}.`);
      if (r.state === 'not_set_up') throw new UserError('The credentials were not stored. Check that the data volume is writable, then run setup again.');

      if (r.state === 'adp_approval_required') {
        for (const l of ADP_STEPS) io.out(l);
        if (++adp > 3) throw new UserError(`Apple still waits for the approval. ${saved} at ${authUrl} once it is done.`);
        await io.prompt('Press Enter once you approved it on the iPhone: ');
        r = await attempt(() => ctx.account.login());
        fresh = true;
        continue;
      }
      if (r.state === 'needs_login') {
        if (++resends > 3) break;
        r = await attempt(() => ctx.account.login());
        fresh = true;
        continue;
      }

      /* needs_2fa: nothing was sent yet, or a code was refused */
      if (fresh) {
        fresh = false;
        r = await attempt(() => ctx.account.requestCode());
        if (r.state !== 'needs_2fa') continue;
        io.out(whereToLook(r));
      }
      const answer = (await io.prompt('6-digit code ("sms" for a text message, Enter for a new code): ')).trim();
      if (answer.toLowerCase() === 'sms') {
        if (++resends > 3) throw new UserError(`No code was entered. ${saved} at ${authUrl}.`);
        r = await attempt(() => ctx.account.requestCode({ sms: true }));
        if (r.state === 'needs_2fa') io.out(whereToLook({ ...r, delivery: 'sms' }));
        continue;
      }
      if (!answer) {
        if (++resends > 3) throw new UserError(`No code was entered. ${saved} at ${authUrl}.`);
        r = await attempt(() => ctx.account.requestCode());
        if (r.state === 'needs_2fa') io.out(whereToLook(r));
        continue;
      }
      const code = answer.replace(/[\s-]/g, '');
      if (!/^\d{6}$/.test(code)) {
        io.out('A code has 6 digits.');
        if (++tries >= maxTries) throw new UserError(`No valid code after ${maxTries} tries. ${saved} at ${authUrl}.`);
        r = { state: 'needs_2fa' };
        continue;
      }
      r = await attempt(() => ctx.account.verifyCode(code));
      if (r.state === 'needs_2fa') io.out('That code was refused.');
      if (r.state === 'needs_2fa' && ++tries >= maxTries) throw new UserError(`The code was refused ${maxTries} times. ${saved} at ${authUrl}.`);
    }
    if (r.state !== 'ok') throw new UserError(`Could not finish the sign-in. ${saved} at ${authUrl}.`);

    /* --- result --- */
    const st = await ctx.account.status();
    const secrets = await ctx.store.loadServerSecrets();
    const url = ctx.env.publicUrl;
    io.out('');
    io.out('State: ok (signed in to iCloud)');
    if (st.appleId) io.out(`Apple ID: ${st.appleId}`);
    if (st.estimatedExpiry) {
      const left = st.daysLeft !== undefined ? ` (about ${st.daysLeft} days; Apple publishes no duration, this is an estimate)` : '';
      io.out(`Trust estimated to expire: ${st.estimatedExpiry.slice(0, 10)}${left}`);
    } else io.out(`Signed in on ${now().toISOString().slice(0, 10)}.`);
    io.out(`Mail, Calendar, Contacts: ${st.mailCalendarContacts ? 'on' : 'off (no app-specific password)'}`);
    io.out(url ? `Connector URL: ${url}/mcp` : 'Connector URL: set ICLOUD_MCP_PUBLIC_URL, then it is <public URL>/mcp');
    io.out(url ? `Sign-in page for the next code: ${url}/auth` : 'Sign-in page: <public URL>/auth');
    io.out(`Pairing code: ${secrets.pairingCode}`);
  } finally {
    await ctx.close?.().catch(() => undefined);
  }
}

/** Console IO. On a TTY: the shared prompts (hidden input for passwords). Without one: one answer per stdin line, read
 *  through a single reader (several readline interfaces on a pipe would lose the lines buffered by the first). */
export function consoleIO(stdinIsTTY: boolean, out: (s: string) => void, defaults?: () => PromptIO): PromptIO & { close(): void } {
  if (stdinIsTTY && defaults) return { ...defaults(), out, close() {} };
  const rl = createInterface({ input: process.stdin });
  const queue: string[] = [];
  const waiters: ((l: string) => void)[] = [];
  let ended = false;
  rl.on('line', (l) => { const w = waiters.shift(); if (w) w(l); else queue.push(l); });
  rl.on('close', () => { ended = true; for (const w of waiters.splice(0)) w(''); });
  const next = (q: string): Promise<string> => {
    process.stdout.write(q + '\n');
    const l = queue.shift();
    if (l !== undefined) return Promise.resolve(l);
    if (ended) return Promise.resolve('');
    return new Promise((resolve) => waiters.push(resolve));
  };
  return { out, prompt: next, promptHidden: next, close: () => rl.close() };
}
