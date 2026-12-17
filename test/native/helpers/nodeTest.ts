// Thin adapter that lets the node:test style used by the copied native tests run under vitest.
import { afterAll, afterEach as vAfterEach, beforeAll, beforeEach as vBeforeEach, describe as vDescribe, test as vTest } from 'vitest';

type Fn = () => unknown | Promise<unknown>;
interface Opts { skip?: boolean | string; timeout?: number }

const DEFAULT_TIMEOUT = 60_000;

function testFn(name: string, a: Opts | Fn, b?: Fn): void {
  const opts: Opts = typeof a === 'function' ? {} : a;
  const fn = (typeof a === 'function' ? a : b) as Fn;
  const run = opts.skip ? vTest.skip : vTest;
  run(name, async () => { await fn(); }, opts.timeout ?? DEFAULT_TIMEOUT);
}

export function describe(name: string, a: Opts | Fn, b?: Fn): void {
  const opts: Opts = typeof a === 'function' ? {} : a;
  const fn = (typeof a === 'function' ? a : b) as Fn;
  (opts.skip ? vDescribe.skip : vDescribe)(name, () => { void fn(); });
}
export const before = (fn: Fn) => beforeAll(async () => { await fn(); }, DEFAULT_TIMEOUT);
export const after = (fn: Fn) => afterAll(async () => { await fn(); }, DEFAULT_TIMEOUT);
export const beforeEach = (fn: Fn) => vBeforeEach(async () => { await fn(); });
export const afterEach = (fn: Fn) => vAfterEach(async () => { await fn(); });

// node:test also exposes the hooks on `test` (test.after(...)).
export const test = Object.assign(testFn, { before, after, beforeEach, afterEach });
export const it = test;
