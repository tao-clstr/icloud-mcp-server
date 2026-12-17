/* Minimal ambient declaration of `cloudflare:workers` (only what src/worker/store.ts uses). The full ambient
 * Workers types are not loaded globally: they clash with the Node types used by the rest of the package. */
declare module 'cloudflare:workers' {
  import type { DurableObjectState, Rpc } from '@cloudflare/workers-types';
  export abstract class DurableObject<Env = unknown> {
    [Rpc.__DURABLE_OBJECT_BRAND]: never;
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
