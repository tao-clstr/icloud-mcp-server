import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  // `cloudflare:workers` only exists inside workerd: tests that load the Worker entry point (and the OAuth provider, which imports it) get a stub.
  resolve: { alias: { 'cloudflare:workers': fileURLToPath(new URL('./test/helpers/cloudflare-workers-stub.ts', import.meta.url)) } },
  test: { server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } } },
});
