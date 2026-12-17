import type { DurableObjectNamespace, KVNamespace } from '@cloudflare/workers-types';
import type { OAuthStore } from './store.js';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/** Bindings of the Worker as workerd provides them. The iCloud credentials and the pairing code are Worker secrets:
 *  they are never stored, never put in a token and never logged. */
export interface Bindings {
  /** Durable Object namespace holding the OAuth state (clients, grants, hashed tokens, sign-in rate limit). */
  OAUTH_STORE: DurableObjectNamespace<OAuthStore>;
  ICLOUD_APPLE_ID: string;
  /** App-specific password (xxxx-xxxx-xxxx-xxxx). */
  ICLOUD_APP_PASSWORD: string;
  /** Pairing code the owner types on the authorization page. */
  OWNER_CODE: string;
  /** "1" registers only the read-only tools. */
  READ_ONLY?: string;
  /** Optional From address for outgoing mail. */
  ICLOUD_SEND_FROM?: string;
  /** Extra OAuth redirect URIs allowed at client registration (comma or space separated, exact match). */
  EXTRA_REDIRECT_URIS?: string;
}

/** What the OAuth provider and the handlers see: the bindings plus the KV-shaped view of the Durable Object. */
export interface Env extends Bindings {
  /** Adapter over OAUTH_STORE with the KV API the provider uses (set by the entry point on each request). */
  OAUTH_KV: KVNamespace;
  /** Injected by the OAuth provider into the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
}
