// A fake of the Python sidecar for tests: speaks the JSON-RPC protocol of src/vps/protocol.ts on stdio.
// The scenario is JSON in the environment variable FAKE_SIDECAR:
//   state            auth state after init: ok (default), needs_login, needs_2fa, adp_approval_required, locked, bad_password, not_set_up
//   unavailable      true: every Apple-facing method answers apple_unavailable (503), with retryAfter 30
//   expireAfterCalls N: after N successful Apple-facing calls the session expires (state becomes needs_login, 421 case)
//   errors           { method: { kind, message, retryAfter?, status? } } always fails that method
//   results          { method: result } overrides the canned result of a method
//   delayMs          { method: ms } waits before answering
//   hang             [methods] never answers
//   crashOn          method name: the process exits right after receiving it, once (marker file FAKE_SIDECAR_CRASH_MARKER)
//   sessionOn        { method: { files } } sends session.changed with these files BEFORE the answer
//   stderr           text written to stderr at init
//   code             the accepted 2FA code (default 123456)
//   trustedAt        trusted_at returned by verify_code
// Every request is appended as one JSON line to the file FAKE_SIDECAR_LOG (method, params; password and code are masked).
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const sc = JSON.parse(process.env.FAKE_SIDECAR || '{}');
const logFile = process.env.FAKE_SIDECAR_LOG;
let state = sc.state ?? 'ok';
let okCalls = 0;
let initialised = false;
const BLOCKING = ['needs_login', 'needs_2fa', 'adp_approval_required', 'locked', 'bad_password', 'not_set_up'];
const MESSAGES = {
  needs_login: 'The iCloud session has ended.',
  needs_2fa: 'A verification code is needed.',
  adp_approval_required: 'Advanced Data Protection: approve web access on your iPhone.',
  locked: 'Apple locked this account.',
  bad_password: 'Apple refused the password.',
  not_set_up: 'No Apple ID is stored.',
};

const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const fail = (id, kind, message, extra = {}) => send({ id, error: { code: -32000, message, data: { kind, ...extra } } });
const note = (line) => { if (logFile) appendFileSync(logFile, JSON.stringify(line) + '\n'); };

const DEFAULTS = {
  ping: { ok: true },
  'photos.list_albums': { albums: [{ id: 'a1', name: 'Favorites', kind: 'smart', count: 2 }] },
  'photos.search': { photos: [{ id: 'p1', filename: 'IMG_1.JPG', media_type: 'photo', created: '2026-01-01T10:00:00Z' }], scanned: 1, truncated: false },
  'photos.get': { id: 'p1', filename: 'IMG_1.JPG', media_type: 'photo', created: '2026-01-01T10:00:00Z', size: 1234, versions: [{ name: 'original', size: 1234, type: 'image/jpeg' }, { name: 'thumb', size: 99 }] },
  'photos.view': { images: [{ id: 'p1', ok: true, data_base64: Buffer.from('jpeg-1').toString('base64'), width: 10, height: 10, bytes: 6, filename: 'IMG_1.JPG', created: '2026-01-01T10:00:00Z', source: 'medium' }, { id: 'p2', ok: false, error: 'not found', error_kind: 'not_found' }], total_bytes: 6, reduced: false, max_dimension: 1568, quality: 0.8 },
  'photos.import': { id: 'n1', filename: 'x.jpg' },
  'notes.list_folders': { folders: [{ id: 'f1', name: 'Notes', count: 1 }] },
  'notes.list': { notes: [{ id: 'n1', title: 'Shopping', modified: '2026-01-02T00:00:00Z' }], truncated: false },
  'notes.search': { notes: [], scanned: 0, truncated: false },
  'notes.read': { id: 'n1', title: 'Shopping', text: 'milk', truncated: false, attachments: [] },
  'notes.create': { id: 'n2', title: 'New' },
  'notes.update': { id: 'n1', title: 'Shopping' },
  'notes.trash': { id: 'n1', trashed: true },
  'reminders.list_lists': { lists: [{ id: 'L1', name: 'Home', count: 2 }, { id: 'L2', name: 'Work' }] },
  'reminders.list': { reminders: [
    { id: 'r1', list_id: 'L1', title: 'Buy milk', completed: false, due: '2026-02-01T09:00:00Z', priority: 'high', tags: [], alarms: [], notes: 'two liters' },
    { id: 'r2', list_id: 'L1', title: 'Call Anna', completed: true, priority: 'none', tags: ['phone'], alarms: [] },
    { id: 'r3', list_id: 'L2', title: 'Report', completed: false, due: '2026-01-15T09:00:00Z', priority: 'low', tags: [], alarms: [] },
  ], truncated: false },
  'reminders.get': { id: 'r1', list_id: 'L1', title: 'Buy milk', completed: false, priority: 'high', tags: [], alarms: [], subtasks: [{ id: 'r9', list_id: 'L1', title: 'Oat milk', completed: false, priority: 'none', tags: [], alarms: [] }] },
  'reminders.create': { id: 'r4', list_id: 'L1', title: 'New', completed: false, priority: 'none', tags: [], alarms: [] },
  'reminders.update': { id: 'r1', list_id: 'L1', title: 'Updated', completed: false, priority: 'none', tags: [], alarms: [] },
  'reminders.complete': { id: 'r1', list_id: 'L1', title: 'Buy milk', completed: true, priority: 'none', tags: [], alarms: [] },
  'reminders.delete': { id: 'r1', deleted: true },
  'reminders.create_list': { id: 'L3', name: 'Trips' },
  'reminders.list_tags': { tags: [{ name: 'phone', count: 1 }] },
  'drive.list': { folder: { id: 'd0', name: 'Drive', path: '/', type: 'folder' }, items: [{ id: 'd1', name: 'a.txt', path: '/a.txt', type: 'file', size: 5 }], truncated: false },
  'drive.search': { items: [], scanned: 0, truncated: false },
  'drive.info': { id: 'd1', name: 'a.txt', path: '/a.txt', type: 'file', size: 5 },
  'drive.read_text': { item: { id: 'd1', name: 'a.txt', path: '/a.txt', type: 'file', size: 5 }, text: 'hello', truncated: false, encoding: 'utf-8' },
  'drive.write_text': { id: 'd2', name: 'b.txt', path: '/b.txt', type: 'file', size: 2 },
  'drive.make_folder': { id: 'd3', name: 'dir', path: '/dir', type: 'folder' },
};

function handle(msg) {
  const { id, method, params = {} } = msg;
  const masked = { ...params };
  if ('password' in masked) masked.password = '***';
  if ('code' in masked) masked.code = '***';
  note({ method, params: masked, ...(method === 'init' ? { hasDataKey: 'ICLOUD_MCP_DATA_KEY' in process.env, pythonPath: process.env.PYTHONPATH, cwd: process.cwd() } : {}) });

  if (sc.crashOn === method && process.env.FAKE_SIDECAR_CRASH_MARKER && !existsSync(process.env.FAKE_SIDECAR_CRASH_MARKER)) {
    writeFileSync(process.env.FAKE_SIDECAR_CRASH_MARKER, 'x');
    process.exit(3);
  }
  const run = () => {
    if (method === 'init') {
      initialised = true;
      if (sc.stderr) process.stderr.write(sc.stderr + '\n');
      return send({ id, result: { protocol: 1, pyicloud: 'fake', python: 'fake' } });
    }
    if (!initialised) return fail(id, 'not_initialized', 'init was not called');
    if (sc.errors?.[method]) { const e = sc.errors[method]; return fail(id, e.kind, e.message ?? 'failed', { ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}), ...(e.status ? { status: e.status } : {}) }); }
    if (method === 'ping') return send({ id, result: { ok: true } });

    if (method === 'auth.status') {
      if (sc.unavailable) return fail(id, 'apple_unavailable', 'Apple answered 503.', { retryAfter: 30, status: 503 });
      return send({ id, result: { state, ...(state === 'ok' ? { trusted: true } : { message: MESSAGES[state] }) } });
    }
    if (method === 'auth.login') {
      if (sc.unavailable) return fail(id, 'apple_unavailable', 'Apple answered 503.', { retryAfter: 30, status: 503 });
      if (state === 'bad_password' || state === 'locked') return fail(id, state, MESSAGES[state]);
      if (state === 'adp_approval_required') return fail(id, state, MESSAGES[state]);
      if (state === 'needs_login' || state === 'not_set_up') state = 'needs_2fa';
      return send({ id, result: { state, ...(state === 'needs_2fa' ? { delivery: 'trusted_device' } : {}) } });
    }
    if (method === 'auth.request_code') return send({ id, result: { state: 'needs_2fa', delivery: params.sms ? 'sms' : 'trusted_device', deliveryNotice: 'A code was sent.' } });
    if (method === 'auth.verify_code') {
      if (params.code !== (sc.code ?? '123456')) return fail(id, 'bad_code', 'The code was refused.');
      state = 'ok';
      return send({ id, result: { state: 'ok', trusted: true, trusted_at: sc.trustedAt ?? new Date().toISOString() } });
    }
    if (method === 'auth.logout') { send({ method: 'session.changed', params: { files: {} } }); return send({ id, result: { ok: true } }); }

    // Apple-facing methods
    if (sc.unavailable) return fail(id, 'apple_unavailable', 'Apple answered 503.', { retryAfter: 30, status: 503 });
    if (BLOCKING.includes(state)) return fail(id, state, MESSAGES[state]);
    if (sc.expireAfterCalls !== undefined && okCalls >= sc.expireAfterCalls) { state = 'needs_login'; return fail(id, 'needs_login', MESSAGES.needs_login, { status: 421 }); }
    okCalls += 1;
    if (sc.sessionOn?.[method]) send({ method: 'session.changed', params: sc.sessionOn[method] });
    const result = sc.results && method in sc.results ? sc.results[method] : DEFAULTS[method];
    if (result === undefined) return fail(id, 'invalid_params', `unknown method ${method}`);
    return send({ id, result });
  };
  if ((sc.hang ?? []).includes(method)) return;
  const d = sc.delayMs?.[method];
  if (d) setTimeout(run, d); else run();
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return;
  try { handle(JSON.parse(line)); } catch { /* ignore */ }
});
process.stdin.on('end', () => process.exit(0));
