/* Minimal ambient declaration of the Cloudflare Workers TCP API (`cloudflare:sockets`).
 * Only the parts used by src/worker/mail.ts are declared. */
declare module 'cloudflare:sockets' {
  export interface SocketOptions {
    secureTransport?: 'on' | 'off' | 'starttls';
    allowHalfOpen?: boolean;
  }
  export interface Socket {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;
    readonly opened: Promise<unknown>;
    readonly closed: Promise<void>;
    close(): Promise<void>;
    startTls(options?: { expectedServerHostname?: string }): Socket;
  }
  export function connect(address: { hostname: string; port: number } | string, options?: SocketOptions): Socket;
}
