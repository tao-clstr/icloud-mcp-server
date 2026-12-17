/* The /auth page of the VPS mode: where the owner types the Apple 2FA code again (about every 1 to 2 months).
 *
 * Never open: without a page session every GET shows the pairing-code form (the same code as the connector sign-in).
 * The session is a sealed cookie (AES-256-GCM, key = HKDF of the server secret with its own info string), HttpOnly,
 * SameSite=Strict, Secure when the public URL is https, valid 15 minutes. Every POST form carries a sealed CSRF token.
 * Nothing secret is logged or rendered: no password, no 2FA code, no cookie, no token. */
import { hkdfSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { createSealer, type Sealer } from '../crypto.js';
import { esc, pageHeaders } from '../loginPage.js';
import type { AuthStatus } from './protocol.js';
import type { AccountStatus, VpsAccount } from './types.js';

/** The exact console command the page shows when only the console can fix the state. */
export const SETUP_COMMAND = 'docker compose exec -it icloud-mcp node dist/index.js setup --mode vps';

export interface AuthRouterOptions {
  account: VpsAccount;
  /** Expected pairing code (any case, dashes and spaces ignored). A function is read at every attempt. */
  pairingCode: string | (() => Promise<string>);
  /** Server secret: the cookie and CSRF keys are derived from it. */
  secret: Buffer;
  /** Public origin; https makes the cookie Secure. */
  publicUrl: string;
  log?: (line: string) => void;
  now?: () => number;
}

const SESSION_TTL = 900;
const CSRF_TTL = 1800;
const LOGIN_SID = 'login';

/* ---------- small helpers ---------- */

class Limiter {
  private m = new Map<string, { n: number; reset: number }>();
  constructor(private max: number, private windowMs: number, private now: () => number) {}
  private live(key: string) {
    const e = this.m.get(key);
    if (e && e.reset <= this.now()) { this.m.delete(key); return undefined; }
    return e;
  }
  blocked(key: string): boolean { return (this.live(key)?.n ?? 0) >= this.max; }
  hit(key: string): void {
    const e = this.live(key);
    if (e) e.n++;
    else {
      if (this.m.size > 20000) this.m.clear();
      this.m.set(key, { n: 1, reset: this.now() + this.windowMs });
    }
  }
  clear(key: string): void { this.m.delete(key); }
}

const sha = (v: string) => createHash('sha256').update(v).digest();
const normalizeCode = (v: string) => v.toUpperCase().replace(/[-\s]/g, '');
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function day(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString().slice(0, 10);
}

/** A sidecar-style error carries a `kind`; its message is safe to show. Anything else is shown as a generic sentence. */
function errorKind(e: unknown): { kind?: string; message?: string } {
  if (e && typeof e === 'object') {
    const o = e as { kind?: unknown; message?: unknown };
    return { ...(typeof o.kind === 'string' ? { kind: o.kind } : {}), ...(typeof o.message === 'string' ? { message: o.message } : {}) };
  }
  return {};
}

/* ---------- HTML ---------- */

const CSS = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f7;color:#1d1d1f;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
main{background:#fff;max-width:440px;width:100%;padding:28px 24px;border-radius:14px;box-shadow:0 2px 14px rgba(0,0,0,.12)}
h1{font-size:1.3rem;margin:0 0 .5rem}
h2{font-size:1rem;margin:1.25rem 0 .25rem}
p{margin:.5rem 0}
.err{background:#fde8e8;color:#8a1111;border:1px solid #e9a4a4;padding:10px 12px;border-radius:8px}
.ok{background:#e6f4ea;color:#14532d;border:1px solid #9fd3ae;padding:10px 12px;border-radius:8px}
.info{background:#e8f0fe;color:#0b2f6b;border:1px solid #a9c3f5;padding:10px 12px;border-radius:8px}
label{display:block;font-weight:600;margin:1rem 0 .25rem}
input[type=text]{width:100%;font:inherit;padding:10px;border:1px solid #6e6e73;border-radius:8px;background:#fff;color:#1d1d1f}
input.code{font-size:1.5rem;letter-spacing:.3em;text-align:center}
input:focus,button:focus,a:focus{outline:3px solid #0050c8;outline-offset:2px}
.row{display:flex;gap:10px;margin-top:1rem}
form{margin:0}
button{flex:1;width:100%;font:inherit;font-weight:600;padding:12px;border-radius:8px;border:1px solid #0050c8;cursor:pointer}
button.go{background:#0050c8;color:#fff}
button.no{background:#fff;color:#0050c8}
button.link{background:none;border:0;padding:6px 0;width:auto;flex:none;color:#0050c8;text-decoration:underline;font-weight:400}
dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem 1rem;margin:.75rem 0}
dt{color:#444}
dd{margin:0;font-weight:600;word-break:break-word}
pre{background:#f0f0f2;padding:10px 12px;border-radius:8px;overflow-x:auto;font-size:.875rem;white-space:pre-wrap;word-break:break-all}
ol{padding-left:1.25rem;margin:.5rem 0}
.small{font-size:.875rem;color:#444}
a{color:#0050c8}
.foot{margin-top:1.5rem;border-top:1px solid #d2d2d7;padding-top:.75rem}
@media (prefers-color-scheme:dark){body{background:#111;color:#f2f2f2}main{background:#1c1c1e}.err{background:#4a1515;color:#ffd6d6;border-color:#8a3a3a}.ok{background:#12351f;color:#c9f0d4;border-color:#2e6b45}.info{background:#14284d;color:#d0e0ff;border-color:#385a9a}input[type=text]{background:#2a2a2c;color:#f2f2f2;border-color:#98989d}button.go{background:#3b82f6;border-color:#3b82f6;color:#fff}button.no{background:#1c1c1e;color:#8ab4ff;border-color:#8ab4ff}button.link{color:#8ab4ff;background:none}a{color:#8ab4ff}.small,dt{color:#c7c7cc}pre{background:#2a2a2c}.foot{border-color:#3a3a3c}}
`;

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><main>
${body}
</main></body></html>`;
}

type Tone = 'ok' | 'err' | 'info';
interface Notice { tone: Tone; text: string }
const noticeHtml = (n?: Notice) => (n ? `<p class="${n.tone}" role="${n.tone === 'err' ? 'alert' : 'status'}">${esc(n.text)}</p>` : '');

const postForm = (action: string, csrf: string, inner: string) =>
  `<form method="post" action="${action}" autocomplete="off"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;

export function renderAuthLogin(o: { csrf: string; notice?: Notice }): string {
  return shell('iCloud connector: sign in', `<h1>iCloud connector</h1>
<p>Enter the pairing code to manage the Apple sign-in of this server.</p>
${noticeHtml(o.notice)}
${postForm('/auth', o.csrf, `<label for="pairing_code">Pairing code</label>
<input id="pairing_code" name="pairing_code" type="text" autocomplete="off" required placeholder="XXXX-XXXX" spellcheck="false" autocapitalize="characters" maxlength="32">
<p class="small">The same code you typed when connecting Claude. To read it, run <code>docker compose exec icloud-mcp node dist/index.js vps pairing-code</code> on the server.</p>
<div class="row"><button class="go" type="submit">Continue</button></div>`)}`);
}

const STATE_LABEL: Record<string, string> = {
  ok: 'Signed in',
  needs_login: 'Sign-in needed',
  needs_2fa: 'Waiting for the 6-digit code',
  adp_approval_required: 'Approval needed on your iPhone',
  locked: 'Locked by Apple',
  bad_password: 'Password refused by Apple',
  not_set_up: 'Not set up',
  apple_unavailable: 'Apple is not answering',
};

export function renderAuthStatus(o: { csrf: string; status: AccountStatus; notice?: Notice; done?: boolean }): string {
  const s = o.status;
  const rows: [string, string | undefined][] = [
    ['State', STATE_LABEL[s.state] ?? s.state],
    ['Apple ID', s.appleId],
    ['Trusted since', day(s.trustedAt)],
    ['Estimated expiry', day(s.estimatedExpiry)],
    ['Days left (estimate)', s.daysLeft !== undefined ? String(s.daysLeft) : undefined],
  ];
  const dl = `<dl>${rows.filter(([, v]) => v).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v!)}</dd>`).join('')}</dl>`;
  const sendCode = postForm('/auth/send-code', o.csrf, `<div class="row"><button class="go" type="submit">Send a code to my iPhone</button></div>`);
  const sms = postForm('/auth/send-sms', o.csrf, `<button class="link" type="submit">Send it by SMS instead</button>`);
  const codeForm = postForm('/auth/verify', o.csrf, `<label for="code">6-digit code</label>
<input id="code" class="code" name="code" type="text" inputmode="numeric" pattern="[0-9 ]*" autocomplete="one-time-code" required maxlength="12" spellcheck="false" autofocus>
<div class="row"><button class="go" type="submit">Verify</button></div>`);

  let action = '';
  switch (s.state) {
    case 'ok':
      action = o.done
        ? `<p class="ok" role="status">Done. The connector is signed in to iCloud again. You can close this page.</p>`
        : `<p>Everything works. Nothing to do.</p>${s.daysLeft !== undefined && s.daysLeft <= 7 ? `<h2>Renew early</h2><p class="small">The trust is estimated to end soon. You can renew it now with a new code.</p>${sendCode}` : ''}`;
      break;
    case 'needs_login':
      action = `<p>Apple needs you to confirm this server with a code.</p>${sendCode}<p>${sms}</p>`;
      break;
    case 'needs_2fa':
      action = `<p>Type the 6-digit code Apple sent you.</p>${codeForm}<h2>No code?</h2>${postForm('/auth/send-code', o.csrf, `<button class="no" type="submit">Send a new code to my iPhone</button>`)}<p>${sms}</p>`;
      break;
    case 'adp_approval_required':
      action = `<p class="err" role="alert">Apple needs one more approval because Advanced Data Protection is on.</p>
<ol><li>On your iPhone, open Settings, tap your name, then iCloud.</li>
<li>Turn on <strong>Access iCloud Data on the Web</strong>.</li>
<li>Approve the request that appears on the iPhone.</li></ol>
<p>Then try again:</p>${sendCode}`;
      break;
    case 'bad_password':
    case 'not_set_up':
      action = `<p class="err" role="alert">${s.state === 'bad_password' ? 'Apple refused the stored Apple ID or password.' : 'No Apple account is stored on this server yet.'} This page cannot fix it. Run this command on the server, then reload this page:</p>
<pre><code>${esc(SETUP_COMMAND)}</code></pre>
<p class="small">Use your real Apple ID password (not an app-specific password). If the Apple ID is a custom domain, use the @icloud.com address.</p>`;
      break;
    case 'locked':
      action = `<p class="err" role="alert">Apple locked this account. Unlock it at <a href="https://iforgot.apple.com" rel="noopener noreferrer">iforgot.apple.com</a>, then reload this page.</p>`;
      break;
    case 'apple_unavailable':
      action = `<p class="info" role="status">Apple's servers did not answer or returned an error. Nothing is wrong with your setup. Try again in a few minutes.</p><p><a href="/auth">Check again</a></p>`;
      break;
    default:
      action = `<p><a href="/auth">Reload</a></p>`;
  }
  return shell('iCloud connector', `<h1>iCloud connector</h1>
${noticeHtml(o.notice)}
${dl}
${action}
<div class="foot">${postForm('/auth/logout', o.csrf, `<button class="no" type="submit">Close this page session</button>`)}<p class="small">This page closes itself after 15 minutes.</p></div>`);
}

export function renderAuthMessage(title: string, text: string, tone: Tone = 'err'): string {
  return shell(title, `<h1>${esc(title)}</h1><p class="${tone}" role="${tone === 'err' ? 'alert' : 'status'}">${esc(text)}</p><p><a href="/auth">Back</a></p>`);
}

/* ---------- router ---------- */

export function authRouter(o: AuthRouterOptions): Router {
  const { account } = o;
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => Date.now());
  const secure = /^https:/i.test(o.publicUrl);
  const cookieName = secure ? '__Host-icloud_mcp_auth' : 'icloud_mcp_auth';
  const sub = Buffer.from(hkdfSync('sha256', o.secret, Buffer.alloc(0), 'icloud-mcp/vps/v1/auth-page', 32));
  const sealer: Sealer = createSealer(sub, now);
  const readCode = async (): Promise<string> => (typeof o.pairingCode === 'function' ? await o.pairingCode() : o.pairingCode);

  const loginIp = new Limiter(5, 15 * 60_000, now);
  const loginAll = new Limiter(20, 3600_000, now);
  const actions = new Limiter(12, 15 * 60_000, now);

  const router = Router();
  router.use((_req, res, next) => { res.set(pageHeaders()); next(); });
  const form = express.urlencoded({ extended: false, limit: '4kb' });

  const cookieAttrs = (maxAge: number) => `; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  const setSession = (res: Response, sid: string) => {
    res.append('Set-Cookie', `${cookieName}=${sealer.seal('access', { sid }, SESSION_TTL)}${cookieAttrs(SESSION_TTL)}`);
  };
  const clearSession = (res: Response) => { res.append('Set-Cookie', `${cookieName}=${cookieAttrs(0)}`); };
  /** Session ids closed with the logout button, kept until their cookie would have expired anyway. */
  const revoked = new Map<string, number>();
  const sessionOf = (req: Request): string | undefined => {
    const v = readCookie(req.headers.cookie, cookieName);
    if (!v) return undefined;
    try {
      const sid = sealer.open<{ sid: string }>('access', v).sid;
      for (const [k, until] of revoked) if (until <= now()) revoked.delete(k);
      return revoked.has(sid) ? undefined : sid;
    } catch { return undefined; }
  };
  const csrfFor = (sid: string) => sealer.seal('tx', { sid }, CSRF_TTL);
  const csrfOk = (req: Request, sid: string): boolean => {
    const t = str((req.body as Record<string, unknown> | undefined)?.csrf);
    try { return sealer.open<{ sid: string }>('tx', t).sid === sid; } catch { return false; }
  };

  const send = (res: Response, status: number, html: string) => { res.status(status).send(html); };
  const loginPage = (res: Response, status = 200, notice?: Notice) => send(res, status, renderAuthLogin({ csrf: csrfFor(LOGIN_SID), ...(notice ? { notice } : {}) }));
  const safeStatus = async (refresh: boolean, fallbackState: AccountStatus['state'] = 'apple_unavailable'): Promise<AccountStatus> => {
    try { return await account.status(refresh ? { refresh: true } : undefined); } catch {
      return { state: fallbackState, message: '', mailCalendarContacts: false };
    }
  };

  /* GET: login form or state */
  router.get('/', async (req, res) => {
    const sid = sessionOf(req);
    if (!sid) return loginPage(res);
    let status: AccountStatus;
    try { status = await account.status({ refresh: true }); } catch {
      return send(res, 502, renderAuthMessage('Cannot read the state', 'The account state could not be read. Try again in a moment.'));
    }
    send(res, 200, renderAuthStatus({ csrf: csrfFor(sid), status }));
  });

  /* POST /auth: pairing code */
  router.post('/', form, async (req, res) => {
    if (!csrfOk(req, LOGIN_SID)) return loginPage(res, 403, { tone: 'err', text: 'This page expired. Enter the code again.' });
    const ip = req.ip ?? '?';
    if (loginIp.blocked(ip) || loginAll.blocked('all')) {
      log(`auth: locked out (${loginIp.blocked(ip) ? 'ip' : 'global'})`);
      return loginPage(res, 429, { tone: 'err', text: 'Too many attempts. Please wait and try again later.' });
    }
    const given = normalizeCode((str((req.body as Record<string, unknown>).pairing_code) ?? '').slice(0, 64));
    let expected: string;
    try { expected = await readCode(); } catch { return send(res, 500, renderAuthMessage('Cannot continue', 'The server could not read its pairing code.')); }
    if (!timingSafeEqual(sha(given), sha(normalizeCode(expected)))) {
      loginIp.hit(ip);
      loginAll.hit('all');
      log('auth: pairing code rejected');
      return loginPage(res, 401, { tone: 'err', text: 'Incorrect pairing code.' });
    }
    loginIp.clear(ip);
    setSession(res, randomBytes(16).toString('base64url'));
    log('auth: page session opened');
    res.redirect(303, '/auth');
  });

  /* Everything below needs a session and a CSRF token. */
  const guarded = (handler: (req: Request, res: Response, sid: string) => Promise<void>) => [form, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const sid = sessionOf(req);
      if (!sid) return loginPage(res, 401, { tone: 'err', text: 'Your session ended. Enter the pairing code again.' });
      if (!csrfOk(req, sid)) return send(res, 403, renderAuthMessage('This page expired', 'Reload the page and try again.'));
      await handler(req, res, sid);
    } catch (e) { next(e); }
  }];

  /** Renders the page for an Apple answer: the cached account facts, with the state Apple just reported. */
  const showResult = async (res: Response, sid: string, r: { state: AccountStatus['state']; message?: string }, notice?: Notice, done = false) => {
    const base = await safeStatus(false, r.state);
    send(res, 200, renderAuthStatus({ csrf: csrfFor(sid), status: { ...base, state: r.state }, ...(notice ? { notice } : {}), ...(done ? { done } : {}) }));
  };
  const deliveryNotice = (r: AuthStatus, sms: boolean): Notice => ({
    tone: 'info',
    text: r.deliveryNotice ?? (sms || r.delivery === 'sms' ? 'A code was sent to your phone by SMS.' : 'A code was sent to your trusted Apple devices. Look at your iPhone.'),
  });
  /** Turns a thrown sidecar error into something the page can show. */
  const fromError = async (res: Response, sid: string, e: unknown) => {
    const { kind, message } = errorKind(e);
    log(`auth: apple call failed (${kind ?? 'error'})`);
    switch (kind) {
      case 'bad_code':
        return showResult(res, sid, { state: 'needs_2fa' }, { tone: 'err', text: 'That code was not accepted. Check it, or ask for a new one below.' });
      case 'adp_approval_required': case 'locked': case 'bad_password': case 'apple_unavailable': case 'not_set_up': case 'needs_2fa':
        return showResult(res, sid, { state: kind });
      case 'needs_login':
        return showResult(res, sid, { state: 'needs_login' }, { tone: 'info', text: 'The sign-in expired. Ask for a new code.' });
      default:
        return showResult(res, sid, (await safeStatus(false)), { tone: 'err', text: kind && message ? message : 'Something went wrong. Try again in a moment.' });
    }
  };
  const actionAllowed = (res: Response): boolean => {
    if (actions.blocked('all')) {
      send(res, 429, renderAuthMessage('Too many requests', 'Please wait a few minutes before asking Apple again.'));
      return false;
    }
    actions.hit('all');
    return true;
  };

  /** Full login if no challenge is open, then asks Apple to deliver the code. */
  const sendCode = (sms: boolean) => async (_req: Request, res: Response, sid: string) => {
    if (!actionAllowed(res)) return;
    try {
      let r: AuthStatus | undefined;
      const cur = await safeStatus(false);
      if (cur.state !== 'needs_2fa') {
        r = await account.login();
        if (r.state === 'ok') { log('auth: signed in without a code'); return showResult(res, sid, r, undefined, true); }
        if (r.state !== 'needs_2fa') return showResult(res, sid, r);
      }
      r = await account.requestCode(sms ? { sms: true } : undefined);
      log(`auth: code requested (${sms ? 'sms' : 'devices'})`);
      if (r.state === 'ok') return showResult(res, sid, r, undefined, true);
      return showResult(res, sid, r, r.state === 'needs_2fa' ? deliveryNotice(r, sms) : undefined);
    } catch (e) { await fromError(res, sid, e); }
  };

  router.post('/send-code', ...guarded(sendCode(false)));
  router.post('/send-sms', ...guarded(sendCode(true)));

  router.post('/verify', ...guarded(async (req, res, sid) => {
    const raw = (str((req.body as Record<string, unknown>).code) ?? '').replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(raw)) {
      return showResult(res, sid, await safeStatus(false, 'needs_2fa'), { tone: 'err', text: 'The code has 6 digits.' });
    }
    if (!actionAllowed(res)) return;
    try {
      const r = await account.verifyCode(raw);
      if (r.state === 'ok') {
        log('auth: code accepted');
        const st = await safeStatus(false, 'ok');
        return send(res, 200, renderAuthStatus({ csrf: csrfFor(sid), status: { ...st, state: 'ok' }, done: true }));
      }
      log(`auth: code not accepted (${r.state})`);
      return showResult(res, sid, r, r.state === 'needs_2fa' ? { tone: 'err', text: r.message ?? 'That code was not accepted. Check it, or ask for a new one below.' } : undefined);
    } catch (e) { await fromError(res, sid, e); }
  }));

  router.post('/logout', ...guarded(async (_req, res, sid) => {
    revoked.set(sid, now() + SESSION_TTL * 1000);
    clearSession(res);
    log('auth: page session closed');
    send(res, 200, renderAuthLogin({ csrf: csrfFor(LOGIN_SID), notice: { tone: 'info', text: 'Session closed.' } }));
  }));

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const bad = typeof (err as { status?: unknown })?.status === 'number' && (err as { status: number }).status < 500;
    log('auth: request failed');
    send(res, bad ? 400 : 500, renderAuthMessage('Cannot continue', bad ? 'The request could not be read.' : 'Something went wrong. Try again in a moment.'));
  });

  return router;
}
