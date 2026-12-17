/* Runs the real Worker entry point (src/worker/index.ts) in Node, for the tests and the CPU bench: an in-memory stand-in for the Durable
 * Object that counts every call it gets (each one is an RPC, which costs Worker CPU), and the OAuth flow of a client (register, authorize,
 * token). The caller must have made `cloudflare:workers` loadable first (`vi.mock` in a test, test/bench/cf-workers-stub.mjs in the bench). */
import { createHash, randomBytes } from 'node:crypto';

export const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
export const BASE = 'https://harness.example.workers.dev';
export const OWNER_CODE = 'K7QM-92XD-ABCD';

type Row = { value: string; metadata: unknown; expiresAt: number | null };
export interface DoCounts { get: number; put: number; delete: number; list: number; stubs: number }

/** Same contract as `OAuthStore` (absolute expiry in Unix seconds, expired rows read as missing). */
export function createFakeNamespace() {
  const counts: DoCounts = { get: 0, put: 0, delete: 0, list: 0, stubs: 0 };
  const dbs = new Map<string, Map<string, Row>>();
  const live = (db: Map<string, Row>, k: string): Row | undefined => {
    const r = db.get(k);
    if (r && r.expiresAt !== null && r.expiresAt <= Math.floor(Date.now() / 1000)) { db.delete(k); return undefined; }
    return r;
  };
  const stubFor = (name: string) => {
    const db = dbs.get(name) ?? dbs.set(name, new Map()).get(name)!;
    return {
      async get(k: string) { counts.get++; return live(db, k)?.value ?? null; },
      async put(k: string, v: string, metadata: unknown, expiresAt: number | null) { counts.put++; db.set(k, { value: v, metadata, expiresAt }); },
      async delete(k: string) { counts.delete++; db.delete(k); },
      async list(prefix: string, limit: number, cursor: string | null) {
        counts.list++;
        const keys = [...db.keys()].filter((k) => k.startsWith(prefix) && live(db, k) && (cursor === null || k > cursor)).sort().slice(0, limit).map((name) => ({ name }));
        return { keys, complete: true };
      },
    };
  };
  return {
    namespace: { idFromName: (n: string) => n, get: (id: string) => { counts.stubs++; return stubFor(id); } },
    counts,
    reset() { counts.get = counts.put = counts.delete = counts.list = counts.stubs = 0; },
    /** Row of the OAuth instance, for tests that change the store behind the Worker's back (a revocation seen from another isolate). */
    oauthKeys: () => [...(dbs.get('oauth')?.keys() ?? [])],
    deleteRow: (key: string) => dbs.get('oauth')?.delete(key),
  };
}

export type Call = (request: Request) => Promise<Response>;

const b64u = (b: Buffer) => b.toString('base64url');
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

/** Registers a client and runs authorize + token against the Worker; returns what a client holds. */
export async function connectClient(call: Call, base = BASE, ownerCode = OWNER_CODE): Promise<{ clientId: string; access: string; refresh: string }> {
  const reg = await call(new Request(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'harness', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) }));
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = b64u(randomBytes(32));
  const q = form({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state: 's', scope: 'mcp offline_access', resource: `${base}/mcp` });
  const page = await call(new Request(`${base}/authorize?${q}`));
  const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;
  const ok = await call(new Request(`${base}/authorize?${q}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: form({ handle, pairing_code: ownerCode, decision: 'approve' }) }));
  const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
  const tok = await call(new Request(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }) }));
  const t = (await tok.json()) as { access_token: string; refresh_token: string };
  return { clientId, access: t.access_token, refresh: t.refresh_token };
}

/** A JSON-RPC request to /mcp with a bearer token (or none). */
export const rpc = (method: string, params: unknown, id: number, bearer: string | null, base = BASE): Request => new Request(`${base}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
});

export const revoke = (token: string, clientId: string, base = BASE): Request => new Request(`${base}/token`, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ token, token_type_hint: 'access_token', client_id: clientId }),
});
