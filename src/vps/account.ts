/* The account manager: owns the sidecar process and everything the rest of the server knows about the iCloud session.
 *
 * Rules it enforces:
 *  - the sidecar starts on demand and is given the stored credentials and the last session snapshot (`init`);
 *  - every `session.changed` is encrypted to the data volume right away;
 *  - while the known state needs a human (AUTH_BLOCKING_KINDS) no call reaches Apple: it fails at once with the /auth link, and the
 *    state is re-checked (auth.status, which never logs in) at most every 5 minutes. There is never a reconnect loop;
 *  - a crashed sidecar is restarted by the next call, after a growing wait (1 s, 2 s, 4 s ... 60 s).
 * Messages that reach the model carry no password, no code and no content. */
import { UserError } from '../types.js';
import { AUTH_BLOCKING_KINDS, type AuthState, type AuthStatus, type ErrorKind, type ParamsOf, type ResultOf, type RpcMethod } from './protocol.js';
import { spawnSidecar, SidecarDownError, type SpawnedSidecar } from './sidecar.js';
import { SidecarError, type AccountStatus, type Sidecar, type SidecarCallOptions, type VpsAccount, type VpsCredentials, type VpsEnv, type VpsMeta, type VpsStore } from './types.js';

const MIN_REFRESH_MS = 60_000;
const BLOCKED_RECHECK_MS = 5 * 60_000;
const TRUST_DAYS = 60;
const DAY_MS = 86_400_000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
const META_WRITE_EVERY_MS = 60_000;

/** The account manager plus what the server builder needs to know without waiting. */
export interface VpsAccountImpl extends VpsAccount {
  /** Whether an app-specific password is stored (loaded on the first call of any method that reads credentials). */
  hasAppPassword(): boolean;
}

const NEEDS_HUMAN: ReadonlySet<AuthState> = new Set(['not_set_up', 'needs_login', 'needs_2fa', 'adp_approval_required', 'locked', 'bad_password']);
const BLOCKING: ReadonlySet<string> = new Set(AUTH_BLOCKING_KINDS);
const AUTH_STATES: ReadonlySet<string> = new Set<AuthState>(['not_set_up', 'ok', 'needs_login', 'needs_2fa', 'adp_approval_required', 'locked', 'bad_password', 'apple_unavailable']);

const DEFAULT_MESSAGE: Record<AuthState, string> = {
  not_set_up: 'iCloud is not set up on this server: no Apple ID is stored.',
  ok: 'The iCloud session is active.',
  needs_login: 'The iCloud session has ended and must be opened again.',
  needs_2fa: 'Apple is waiting for a verification code.',
  adp_approval_required: 'Apple needs approval for web access (Advanced Data Protection): turn on "Access iCloud Data on the Web" in the iPhone settings, then sign in again.',
  locked: 'Apple locked this account. Unlock it at iforgot.apple.com, then sign in again.',
  bad_password: 'Apple refused the stored Apple ID password. Run setup again with the real Apple ID password (an app-specific password does not work here).',
  apple_unavailable: 'Apple is not answering right now. Nothing to do: try again later.',
};

const maskAppleId = (id: string): string => {
  const at = id.indexOf('@');
  if (at < 1) return id.length > 1 ? `${id[0]}***` : '***';
  return `${id[0]}***${id.slice(at)}`;
};

export function createVpsAccount(o: { store: VpsStore; env: VpsEnv; spawn?: () => Sidecar; now?: () => number; log?: (l: string) => void }): VpsAccountImpl {
  const { store, env } = o;
  const now = o.now ?? (() => Date.now());
  const log = o.log ?? (() => undefined);
  const spawn = o.spawn ?? (() => spawnSidecar({ python: env.python, log }));

  let creds: VpsCredentials | null | undefined; // undefined = not loaded yet
  let meta: VpsMeta | undefined;
  let known: { state: AuthState; message?: string; delivery?: AuthStatus['delivery']; deliveryNotice?: string; trusted?: boolean; retryAfter?: number } | undefined;
  let sidecar: Sidecar | null = null;
  let starting: Promise<Sidecar> | null = null;
  let failures = 0;
  let nextStartAt = 0;
  let lastAuthStatusAt = 0;
  let lastBlockedCheckAt = 0;
  let lastMetaWriteAt = 0;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;

  const authLink = (): string => (env.publicUrl ? `${env.publicUrl}/auth` : undefined) ?? '';
  const needHuman = (state: AuthState): boolean => NEEDS_HUMAN.has(state);
  const where = (): string => (authLink() ? `Open ${authLink()} to continue.` : 'Open the /auth page of this server to continue.');

  async function loadCreds(): Promise<VpsCredentials | null> {
    // While nothing is stored, look again each time: `setup` runs in another process (docker compose exec) while the server runs, and the
    // /auth page tells the user to reload once it has run. A stored account is cached.
    if (creds === undefined || creds === null) creds = await store.loadCredentials();
    return creds;
  }
  async function loadMeta(): Promise<VpsMeta> {
    if (!meta) meta = await store.loadMeta();
    return meta;
  }
  async function patchMeta(p: Partial<VpsMeta>, force = false): Promise<void> {
    const m = await loadMeta();
    const before = JSON.stringify(m);
    for (const [k, v] of Object.entries(p)) { if (v === undefined) delete (m as Record<string, unknown>)[k]; else (m as Record<string, unknown>)[k] = v; }
    if (!force && JSON.stringify(m) === before) return;
    lastMetaWriteAt = now();
    try { await store.saveMeta({ ...m }); } catch (e) { log(`account: cannot save the session facts (${(e as Error).message.slice(0, 120)})`); }
  }

  /** Records what Apple just said about the session (state and facts), and persists the part worth keeping. */
  async function learn(s: AuthStatus): Promise<void> {
    const m = await loadMeta();
    const stateChanged = known?.state !== s.state || m.lastState !== s.state;
    // Entering a blocked state starts the 5-minute wait before the next look at Apple.
    if (BLOCKING.has(s.state) && !(known && BLOCKING.has(known.state))) lastBlockedCheckAt = now();
    known = { state: s.state, ...(s.message ? { message: s.message } : {}), ...(s.delivery ? { delivery: s.delivery } : {}), ...(s.deliveryNotice ? { deliveryNotice: s.deliveryNotice } : {}), ...(s.trusted !== undefined ? { trusted: s.trusted } : {}), ...(s.retryAfter !== undefined ? { retryAfter: s.retryAfter } : {}) };
    const t = new Date(now()).toISOString();
    const patch: Partial<VpsMeta> = { lastState: s.state, lastCheckAt: t, ...(s.message ? { lastMessage: s.message } : { lastMessage: undefined }) };
    if (s.state === 'ok') patch.lastOkAt = t;
    const stale = now() - lastMetaWriteAt >= META_WRITE_EVERY_MS;
    if (stateChanged || stale) await patchMeta(patch, true);
    else Object.assign(m, patch);
  }

  const learnFromError = (e: SidecarError): Promise<void> | undefined => {
    if (e.kind === 'adp_approval_required' || e.kind === 'apple_unavailable' || BLOCKING.has(e.kind)) {
      return learn({ state: e.kind as AuthState, message: e.message, ...(e.retryAfter !== undefined ? { retryAfter: e.retryAfter } : {}) });
    }
    return undefined;
  };

  /* ---------------- sidecar lifecycle ---------------- */
  function markDown(sc: Sidecar): void {
    if (sidecar !== sc) return;
    sidecar = null;
    failures += 1;
    nextStartAt = now() + Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (failures - 1));
    // A 2FA challenge lives in the sidecar's memory: it does not survive a restart.
    if (known?.state === 'needs_2fa') {
      void learn({ state: 'needs_login', message: 'The sign-in was interrupted by a restart of the iCloud helper: start it again.' });
    }
  }

  async function ensureSidecar(): Promise<Sidecar> {
    if (closed) throw new UserError('The iCloud account manager is closed.');
    if (sidecar) return sidecar;
    if (starting) return starting;
    const wait = nextStartAt - now();
    if (wait > 0) throw new UserError(`The iCloud helper stopped and is restarting. Try again in ${Math.ceil(wait / 1000)} seconds.`);
    starting = (async () => {
      const c = await loadCreds();
      if (!c) {
        await learn({ state: 'not_set_up' });
        throw new UserError(`${DEFAULT_MESSAGE.not_set_up} ${where()}`);
      }
      const sc = spawn();
      const session = await store.loadSession();
      sc.onSession((snap) => { store.saveSession(snap).catch((e: Error) => log(`account: cannot save the session (${e.message.slice(0, 120)})`)); });
      (sc as Partial<SpawnedSidecar>).onExit?.(() => markDown(sc));
      try {
        await sc.call('init', { apple_id: c.appleId, password: c.password, ...(session ? { session } : {}), ...(c.chinaMainland ? { china_mainland: true } : {}) });
      } catch (e) {
        sidecar = sc; // so that markDown counts the failure once
        markDown(sc);
        void sc.close().catch(() => undefined);
        if (e instanceof SidecarError && !(e instanceof SidecarDownError)) throw new UserError(e.message);
        throw new UserError('The iCloud helper could not start. It will be tried again shortly.');
      }
      sidecar = sc;
      return sc;
    })();
    try { return await starting; } finally { starting = null; }
  }

  /** Runs one sidecar request, with the lifecycle bookkeeping. Throws SidecarError / UserError. */
  async function raw<M extends RpcMethod>(method: M, params: ParamsOf<M>, opts?: SidecarCallOptions): Promise<ResultOf<M>> {
    const sc = await ensureSidecar();
    try {
      const r = await sc.call(method, params, opts);
      if (failures > 0) { failures = 0; nextStartAt = 0; }
      return r;
    } catch (e) {
      if (e instanceof SidecarDownError) {
        markDown(sc);
        void sc.close().catch(() => undefined);
        throw new UserError(`${e.message} The iCloud helper restarts by itself: try again in a few seconds.`);
      }
      throw e;
    }
  }

  /* ---------------- status ---------------- */
  async function checkWithApple(): Promise<void> {
    lastAuthStatusAt = now();
    try {
      await learn(await raw('auth.status', {}));
    } catch (e) {
      if (e instanceof SidecarError) { await learnFromError(e); return; }
      if (e instanceof UserError) return; // not set up, restarting: status() reports what is known
      throw e;
    }
  }

  async function status(opts?: { refresh?: boolean }): Promise<AccountStatus> {
    const c = await loadCreds();
    const m = await loadMeta();
    if (!c) known = { state: 'not_set_up' };
    else if (known?.state === 'not_set_up') known = m.lastState ? { state: m.lastState, ...(m.lastMessage ? { message: m.lastMessage } : {}) } : undefined;
    else if (!known && m.lastState) known = { state: m.lastState, ...(m.lastMessage ? { message: m.lastMessage } : {}) };
    if (opts?.refresh && c && !closed && now() - lastAuthStatusAt >= MIN_REFRESH_MS) await checkWithApple();
    const cur = known ?? { state: 'needs_login' as AuthState };
    const m2 = await loadMeta();
    const out: AccountStatus = {
      state: cur.state,
      message: cur.message ?? DEFAULT_MESSAGE[cur.state],
      mailCalendarContacts: Boolean(c?.appPassword),
    };
    if (c) out.appleId = maskAppleId(c.appleId);
    if (cur.trusted !== undefined) out.trusted = cur.trusted;
    if (cur.delivery) out.delivery = cur.delivery;
    if (m2.trustedAt) {
      out.trustedAt = m2.trustedAt;
      const exp = Date.parse(m2.trustedAt) + TRUST_DAYS * DAY_MS;
      if (!Number.isNaN(exp)) {
        out.estimatedExpiry = new Date(exp).toISOString();
        out.daysLeft = Math.max(0, Math.ceil((exp - now()) / DAY_MS));
      }
    }
    if (m2.lastOkAt) out.lastOkAt = m2.lastOkAt;
    if (m2.lastCheckAt) out.lastCheckAt = m2.lastCheckAt;
    if (needHuman(cur.state)) {
      if (env.publicUrl) out.authUrl = `${env.publicUrl}/auth`;
      if (!out.message.includes('/auth')) out.message = `${out.message} ${where()}`;
    }
    return out;
  }

  /* ---------------- guarded calls ---------------- */
  const blockedError = (): UserError => {
    const msg = known?.message ?? DEFAULT_MESSAGE[known?.state ?? 'needs_login'];
    return new UserError(msg.includes(authLink() || '/auth') ? msg : `${msg} ${where()}`);
  };

  async function call<M extends RpcMethod>(method: M, params: ParamsOf<M>, opts?: SidecarCallOptions): Promise<ResultOf<M>> {
    const c = await loadCreds();
    if (!c) { known = { state: 'not_set_up' }; throw blockedError(); }
    const m = await loadMeta();
    if (known?.state === 'not_set_up') known = undefined; // the account was stored since (setup ran in another process)
    if (!known && m.lastState) known = { state: m.lastState, ...(m.lastMessage ? { message: m.lastMessage } : {}) };
    if (known && BLOCKING.has(known.state)) {
      // Blocked on a human. Look again at most every 5 minutes (auth.status never logs in); if it is fine now, go on.
      if (now() - lastBlockedCheckAt < BLOCKED_RECHECK_MS) throw blockedError();
      lastBlockedCheckAt = now();
      await checkWithApple();
      if (known && BLOCKING.has(known.state)) throw blockedError();
    }
    try {
      const r = await raw(method, params, opts);
      if (known?.state !== 'ok' || now() - lastMetaWriteAt >= META_WRITE_EVERY_MS) {
        const t = new Date(now()).toISOString();
        known = { state: 'ok', ...(known?.trusted !== undefined ? { trusted: known.trusted } : {}) };
        await patchMeta({ lastState: 'ok', lastOkAt: t, lastCheckAt: t, lastMessage: undefined }, true);
      }
      return r;
    } catch (e) {
      if (e instanceof SidecarError) {
        await learnFromError(e);
        if (BLOCKING.has(e.kind) || e.kind === 'adp_approval_required') {
          const base = e.message.includes(authLink() || '/auth') ? e.message : `${e.message} ${where()}`;
          throw new UserError(base);
        }
        if (e.kind === 'apple_unavailable') {
          const secs = e.retryAfter && e.retryAfter > 0 ? Math.ceil(e.retryAfter) : 60;
          throw new UserError(`Apple is not answering right now (${e.message}). Try again in about ${secs} seconds.`);
        }
        throw new UserError(e.message);
      }
      throw e;
    }
  }

  /* ---------------- sign-in (used by /auth and by setup) ---------------- */
  /** For the sign-in steps: an Apple answer that is a state, not a failure, comes back as a status. */
  async function authStep(fn: () => Promise<AuthStatus>): Promise<AuthStatus> {
    try {
      const r = await fn();
      await learn(r);
      lastBlockedCheckAt = now();
      return r;
    } catch (e) {
      if (e instanceof SidecarError) {
        if (AUTH_STATES.has(e.kind)) {
          await learnFromError(e);
          return { state: e.kind as AuthState, message: e.message, ...(e.retryAfter !== undefined ? { retryAfter: e.retryAfter } : {}) };
        }
        throw new UserError(e.message);
      }
      throw e;
    }
  }

  async function setCredentials(c: VpsCredentials): Promise<AuthStatus> {
    const previous = await loadCreds();
    await store.saveCredentials(c);
    creds = c;
    if (!previous || previous.appleId.toLowerCase() !== c.appleId.toLowerCase()) {
      await store.saveSession({ files: {} });
      meta = {};
      await store.saveMeta({});
    }
    const old = sidecar;
    sidecar = null;
    if (old) await old.close().catch(() => undefined);
    failures = 0; nextStartAt = 0; lastAuthStatusAt = 0; lastBlockedCheckAt = 0;
    known = { state: 'needs_login' };
    return login();
  }

  const login = (): Promise<AuthStatus> => authStep(() => raw('auth.login', {}));
  const requestCode = (opts?: { sms?: boolean }): Promise<AuthStatus> => authStep(() => raw('auth.request_code', opts?.sms ? { sms: true } : {}));

  async function verifyCode(code: string): Promise<AuthStatus> {
    try {
      const r = await raw('auth.verify_code', { code });
      if (r.state === 'ok') await patchMeta({ trustedAt: r.trusted_at ?? new Date(now()).toISOString(), lastOkAt: new Date(now()).toISOString() }, true);
      await learn(r);
      lastBlockedCheckAt = now();
      return { state: r.state, ...(r.delivery ? { delivery: r.delivery } : {}), ...(r.trusted !== undefined ? { trusted: r.trusted } : {}), ...(r.message ? { message: r.message } : {}) };
    } catch (e) {
      if (e instanceof SidecarError) {
        // `kind` lets the /auth page and the setup command tell a refused code from any other failure.
        if (e.kind === 'bad_code') throw Object.assign(new UserError('Apple refused that code. Ask for a new code and try again.'), { kind: 'bad_code' });
        if (AUTH_STATES.has(e.kind)) { await learnFromError(e); return { state: e.kind as AuthState, message: e.message }; }
        throw new UserError(e.message);
      }
      throw e;
    }
  }

  async function logout(): Promise<void> {
    const sc = sidecar;
    if (sc) {
      try { await sc.call('auth.logout', {}, { timeoutMs: 15_000 }); } catch { /* the account files are deleted anyway */ }
      sidecar = null;
      await sc.close().catch(() => undefined);
    }
    await store.wipeAccount(); // server.enc stays: connectors already added keep working
    creds = null; meta = {}; known = { state: 'not_set_up' };
    failures = 0; nextStartAt = 0;
  }

  async function protocolCreds(): Promise<{ appleId: string; appPassword: string } | null> {
    const c = await loadCreds();
    return c?.appPassword ? { appleId: c.appleId, appPassword: c.appPassword } : null;
  }

  async function close(): Promise<void> {
    closed = true;
    if (timer) { clearInterval(timer); timer = undefined; }
    const sc = sidecar;
    sidecar = null;
    if (sc) await sc.close().catch(() => undefined);
  }

  if (env.keepaliveHours > 0) {
    timer = setInterval(() => { void status({ refresh: true }).catch((e: Error) => log(`account: keepalive failed (${e.message.slice(0, 120)})`)); }, env.keepaliveHours * 3_600_000);
    timer.unref();
  }

  // Prime the credentials cache so that hasAppPassword() answers without waiting.
  void loadCreds().catch(() => undefined);

  return {
    status, setCredentials, login, requestCode, verifyCode, logout, call, protocolCreds, close,
    hasAppPassword: () => Boolean(creds?.appPassword),
  };
}
