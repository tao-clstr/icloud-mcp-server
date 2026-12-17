/* Lets Node load the Worker entry point: `cloudflare:workers` only exists inside workerd, so it resolves to a stub class.
 *   node --import ./test/bench/cf-workers-stub.mjs --import tsx test/bench/mcp-path.ts */
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject {}; export class WorkerEntrypoint {}', shortCircuit: true };
  return next(specifier, context);
}`));
