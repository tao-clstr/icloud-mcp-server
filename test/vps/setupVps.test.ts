import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { consoleIO, runVpsSetup, type VpsSetupContext } from '../../src/vps/setupVps.js';
import type { AuthStatus } from '../../src/vps/protocol.js';
import type { AccountStatus, VpsAccount, VpsEnv, VpsStore } from '../../src/vps/types.js';

const PW = 'S3cret-Pass-word!';
const APP_PW = 'abcd-efgh-ijkl-mnop';
const PUBLIC = 'https://icloud.example.com';
const PAIR = 'WXYZ-2345';

type Step = AuthStatus | Error;
interface Script { setCredentials?: Step[]; requestCode?: Step[]; login?: Step[]; verifyCode?: Step[] }
const kindErr = (kind: string, message = `msg ${kind}`) => Object.assign(new Error(message), { kind });

function harness(script: Script, answers: { prompts: string[]; hidden: string[] }, o: { publicUrl?: string | null; status?: Partial<AccountStatus> } = {}) {
  const calls: { m: string; a?: unknown }[] = [];
  const steps = { ...script } as Record<string, Step[]>;
  const next = (m: string, a?: unknown) => async (): Promise<AuthStatus> => {
    calls.push({ m, a });
    const s = steps[m]?.shift();
    if (!s) throw new Error(`unscripted call ${m}`);
    if (s instanceof Error) throw s;
    return s;
  };
  const account = {
    setCredentials: vi.fn(async (c: unknown) => next('setCredentials', c)()),
    login: vi.fn(async () => next('login')()),
    requestCode: vi.fn(async (a?: unknown) => next('requestCode', a)()),
    verifyCode: vi.fn(async (c: string) => next('verifyCode', c)()),
    status: async (): Promise<AccountStatus> => ({ state: 'ok', appleId: 'j***@icloud.com', trustedAt: '2026-12-17T10:00:00Z', estimatedExpiry: '2027-02-15T10:00:00Z', daysLeft: 60, message: 'ok', mailCalendarContacts: false, ...o.status }),
  } as unknown as VpsAccount;
  const store = { loadServerSecrets: async () => ({ secret: Buffer.alloc(32), pairingCode: PAIR }) } as unknown as VpsStore;
  const env = { ...(o.publicUrl === null ? {} : { publicUrl: o.publicUrl ?? PUBLIC }) } as VpsEnv;
  const closed = { n: 0 };
  const context = async (): Promise<VpsSetupContext> => ({ account, store, env, close: async () => { closed.n++; } });
  const out: string[] = []; const asked: string[] = [];
  const prompts = [...answers.prompts]; const hidden = [...answers.hidden];
  const io = {
    out: (s: string) => out.push(s),
    prompt: async (q: string) => { asked.push(q); return prompts.shift() ?? ''; },
    promptHidden: async (q: string) => { asked.push(q); return hidden.shift() ?? ''; },
  };
  return { account, calls, out, asked, io, context, closed, run: (extra: Partial<Parameters<typeof runVpsSetup>[0]> = {}) => runVpsSetup({ io, context, ...extra }) };
}
const methods = (h: { calls: { m: string }[] }) => h.calls.map((c) => c.m);
const leaks = (h: { out: string[]; asked: string[] }, ...secrets: string[]) => {
  const all = [...h.out, ...h.asked].join('\n');
  return secrets.filter((s) => all.includes(s));
};

describe('vps setup', () => {
  it('walks the whole 2FA path and prints the result', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa', delivery: 'trusted_device' }], verifyCode: [{ state: 'ok', trusted: true }] },
      { prompts: ['jane@icloud.com', '123456'], hidden: [PW, ''] });
    await h.run();
    expect(methods(h)).toEqual(['setCredentials', 'requestCode', 'verifyCode']);
    expect(h.calls[0]!.a).toEqual({ appleId: 'jane@icloud.com', password: PW });
    expect(h.calls[2]!.a).toBe('123456');
    const text = h.out.join('\n');
    expect(text).toMatch(/real Apple ID password/i);
    expect(text).toMatch(/every 1 to 2 months/);
    expect(text).toMatch(/unofficial/);
    expect(text).toMatch(/Advanced Data Protection/);
    expect(text).toContain('trusted Apple devices');
    expect(text).toContain('State: ok');
    expect(text).toContain('Trust estimated to expire: 2027-02-15');
    expect(text).toContain('about 60 days');
    expect(text).toContain(`Connector URL: ${PUBLIC}/mcp`);
    expect(text).toContain(`${PUBLIC}/auth`);
    expect(text).toContain(`Pairing code: ${PAIR}`);
    expect(text).toContain('Mail, Calendar, Contacts: off');
    expect(leaks(h, PW, '123456')).toEqual([]);
    expect(h.closed.n).toBe(1);
  });

  it('asks for the password with hidden input and warns about a custom domain', async () => {
    const h = harness({ setCredentials: [{ state: 'ok' }] }, { prompts: ['me@example.org'], hidden: [PW, ''] });
    await h.run();
    expect(h.out.join('\n')).toMatch(/not an @icloud\.com, @me\.com or @mac\.com address[^]*@icloud\.com address/);
    expect(h.asked.filter((q) => /password/i.test(q))).toHaveLength(2);
    expect(methods(h)).toEqual(['setCredentials']);
  });

  it('does not warn for @me.com and @mac.com', async () => {
    for (const id of ['a@me.com', 'a@mac.com', 'a@iCloud.com']) {
      const h = harness({ setCredentials: [{ state: 'ok' }] }, { prompts: [id], hidden: [PW, ''] });
      await h.run();
      expect(h.out.join('\n')).not.toContain('is not an @icloud.com');
    }
  });

  it('rejects an invalid Apple ID and an empty password before calling Apple', async () => {
    let h = harness({}, { prompts: ['not-an-email'], hidden: [PW] });
    await expect(h.run()).rejects.toThrow(/valid Apple ID/);
    h = harness({}, { prompts: ['a@icloud.com'], hidden: [''] });
    await expect(h.run()).rejects.toThrow(/password cannot be empty/);
    expect(h.calls).toEqual([]);
    expect(h.closed.n).toBe(1);
  });

  it('a wrong code then the right one', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }], verifyCode: [kindErr('bad_code'), { state: 'ok' }] },
      { prompts: ['a@icloud.com', '000000', '654321'], hidden: [PW, ''] });
    await h.run();
    expect(h.calls.filter((c) => c.m === 'verifyCode').map((c) => c.a)).toEqual(['000000', '654321']);
    expect(h.out.join('\n')).toContain('That code was refused.');
    expect(h.out.join('\n')).toContain('State: ok');
  });

  it('a refused code reported as a returned needs_2fa counts the same way', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }], verifyCode: [{ state: 'needs_2fa' }, { state: 'ok' }] },
      { prompts: ['a@icloud.com', '000000', '654321'], hidden: [PW, ''] });
    await h.run();
    expect(h.calls.filter((c) => c.m === 'verifyCode')).toHaveLength(2);
  });

  it('stops after 3 wrong codes and says the credentials are saved and /auth finishes the job', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }], verifyCode: [kindErr('bad_code'), kindErr('bad_code'), kindErr('bad_code')] },
      { prompts: ['a@icloud.com', '111111', '222222', '333333', '444444'], hidden: [PW, ''] });
    await expect(h.run()).rejects.toThrow(new RegExp(`refused 3 times[^]*credentials are saved[^]*${PUBLIC}/auth`));
    expect(h.calls.filter((c) => c.m === 'verifyCode')).toHaveLength(3);
    expect(h.closed.n).toBe(1);
  });

  it('a malformed code is not sent to Apple but counts as a try', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }], verifyCode: [{ state: 'ok' }] },
      { prompts: ['a@icloud.com', '12', '123456'], hidden: [PW, ''] });
    await h.run();
    expect(h.out.join('\n')).toContain('A code has 6 digits.');
    expect(h.calls.filter((c) => c.m === 'verifyCode')).toHaveLength(1);
  });

  it('typing sms asks for a text message; an empty answer asks for a new code', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa', delivery: 'trusted_device' }, { state: 'needs_2fa', delivery: 'sms' }, { state: 'needs_2fa', delivery: 'trusted_device' }], verifyCode: [{ state: 'ok' }] },
      { prompts: ['a@icloud.com', 'SMS', '', '123456'], hidden: [PW, ''] });
    await h.run();
    expect(h.calls.filter((c) => c.m === 'requestCode').map((c) => c.a)).toEqual([undefined, { sms: true }, undefined]);
    expect(h.out.join('\n')).toContain('text message');
    expect(methods(h).at(-1)).toBe('verifyCode');
  });

  it('with no input at all (EOF) it gives up instead of looping', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }, { state: 'needs_2fa' }, { state: 'needs_2fa' }, { state: 'needs_2fa' }] },
      { prompts: ['a@icloud.com'], hidden: [PW, ''] });
    await expect(h.run()).rejects.toThrow(/No code was entered/);
    expect(h.calls.filter((c) => c.m === 'requestCode').length).toBeLessThanOrEqual(4);
  });

  it('Advanced Data Protection: instructions, wait for Enter, log in again, then the code', async () => {
    const h = harness({ setCredentials: [{ state: 'adp_approval_required' }], login: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }], verifyCode: [{ state: 'ok' }] },
      { prompts: ['a@icloud.com', '', '123456'], hidden: [PW, ''] });
    await h.run();
    expect(methods(h)).toEqual(['setCredentials', 'login', 'requestCode', 'verifyCode']);
    const text = h.out.join('\n');
    expect(text).toContain('Access iCloud Data on the Web');
    expect(text).toMatch(/Approve the request/);
    expect(h.asked.some((q) => /Press Enter once you approved/.test(q))).toBe(true);
  });

  it('ADP raised by the code check is handled too', async () => {
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }, { state: 'needs_2fa' }], verifyCode: [kindErr('adp_approval_required'), { state: 'ok' }], login: [{ state: 'needs_2fa' }] },
      { prompts: ['a@icloud.com', '123456', '', '123456'], hidden: [PW, ''] });
    await h.run();
    expect(h.out.join('\n')).toContain('Access iCloud Data on the Web');
    expect(methods(h)).toEqual(['setCredentials', 'requestCode', 'verifyCode', 'login', 'requestCode', 'verifyCode']);
  });

  it.each([
    ['bad_password', /refused the Apple ID or password[^]*@icloud\.com address/],
    ['locked', /iforgot\.apple\.com/],
    ['apple_unavailable', /did not answer[^]*credentials are saved/],
  ] as const)('%s ends with a clear message', async (state, re) => {
    const h = harness({ setCredentials: [{ state }] }, { prompts: ['a@icloud.com'], hidden: [PW, ''] });
    await expect(h.run()).rejects.toThrow(re);
    expect(leaks(h, PW)).toEqual([]);
  });

  it('an unknown sidecar error shows its safe message; a plain exception stays generic', async () => {
    let h = harness({ setCredentials: [kindErr('invalid_params', 'Bad parameters.')] }, { prompts: ['a@icloud.com'], hidden: [PW, ''] });
    await expect(h.run()).rejects.toThrow('Bad parameters.');
    h = harness({ setCredentials: [new Error(`crash with ${PW}`)] }, { prompts: ['a@icloud.com'], hidden: [PW, ''] });
    await expect(h.run()).rejects.toThrow(/Something went wrong/);
    await h.run().catch((e: Error) => expect(e.message).not.toContain(PW));
  });

  describe('app-specific password', () => {
    it('is verified, normalised and stored with the credentials', async () => {
      const verify = vi.fn(async () => undefined);
      const h = harness({ setCredentials: [{ state: 'ok' }] }, { prompts: ['a@icloud.com'], hidden: [PW, 'ABCD EFGH IJKL MNOP'] }, { status: { mailCalendarContacts: true } });
      await h.run({ verifyAppPassword: verify });
      expect(verify).toHaveBeenCalledWith({ appleId: 'a@icloud.com', appPassword: APP_PW });
      expect(h.calls[0]!.a).toEqual({ appleId: 'a@icloud.com', password: PW, appPassword: APP_PW });
      expect(h.out.join('\n')).toContain('Mail, Calendar, Contacts: on');
      expect(leaks(h, PW, APP_PW)).toEqual([]);
    });
    it('a refused one is reported and can be retried or skipped', async () => {
      const verify = vi.fn(async () => { throw new Error('login refused'); });
      const h = harness({ setCredentials: [{ state: 'ok' }] }, { prompts: ['a@icloud.com'], hidden: [PW, APP_PW, ''] });
      await h.run({ verifyAppPassword: verify });
      expect(verify).toHaveBeenCalledTimes(1);
      expect(h.out.join('\n')).toContain('Apple rejected the app-specific password (login refused)');
      expect(h.calls[0]!.a).toEqual({ appleId: 'a@icloud.com', password: PW });
    });
    it('a malformed one is not sent to Apple', async () => {
      const verify = vi.fn();
      const h = harness({ setCredentials: [{ state: 'ok' }] }, { prompts: ['a@icloud.com'], hidden: [PW, 'hello', ''] });
      await h.run({ verifyAppPassword: verify });
      expect(verify).not.toHaveBeenCalled();
      expect(h.out.join('\n')).toContain('does not look like an app-specific password');
    });
  });

  it('uses --apple-id without asking, and tells what to set when there is no public URL', async () => {
    const h = harness({ setCredentials: [{ state: 'ok' }] }, { prompts: [], hidden: [PW, ''] }, { publicUrl: null });
    await h.run({ appleId: 'x@icloud.com' });
    expect(h.asked.some((q) => /Apple ID \(email\)/.test(q))).toBe(false);
    expect(h.out.join('\n')).toContain('set ICLOUD_MCP_PUBLIC_URL');
  });
});

describe('without a TTY', () => {
  const realStdin = process.stdin;
  afterEach(() => { Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true }); vi.restoreAllMocks(); });
  const feed = (text: string) => {
    const pass = new PassThrough();
    Object.defineProperty(process, 'stdin', { value: pass, configurable: true });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    pass.end(text);
  };

  it('reads one answer per line, even when every line arrives at once, and gives "" at the end', async () => {
    feed('one\ntwo\nthree\n');
    const io = consoleIO(false, () => undefined);
    expect(await io.prompt('a')).toBe('one');
    expect(await io.promptHidden('b')).toBe('two');
    expect(await io.prompt('c')).toBe('three');
    expect(await io.prompt('d')).toBe('');
    io.close();
  });

  it('the whole setup runs from piped lines', async () => {
    feed(`jane@icloud.com\n${PW}\n\n123456\n`);
    const out: string[] = [];
    const io = consoleIO(false, (s) => out.push(s));
    const h = harness({ setCredentials: [{ state: 'needs_2fa' }], requestCode: [{ state: 'needs_2fa' }], verifyCode: [{ state: 'ok' }] }, { prompts: [], hidden: [] });
    await runVpsSetup({ io, context: h.context });
    io.close();
    expect(methods(h)).toEqual(['setCredentials', 'requestCode', 'verifyCode']);
    expect(h.calls[0]!.a).toEqual({ appleId: 'jane@icloud.com', password: PW });
    expect(out.join('\n')).toContain('State: ok');
    expect(out.join('\n')).not.toContain(PW);
  });
});
