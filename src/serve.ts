/* Local HTTP server: listens on 127.0.0.1 only; a tunnel on the same machine exposes it. */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createBackend } from './backend.js';
import { createApp } from './http.js';
import { buildMcpServer } from './mcp.js';
import type { Backend, BackendFactory, Creds } from './types.js';

export interface ServeOptions {
  /** 0 = any free port. */
  port: number;
  /** Listen address. Default 127.0.0.1 (a tunnel on the same machine); the VPS container sets 0.0.0.0. */
  host?: string;
  /** https://... (or http://127.0.0.1:port in tests), no trailing slash. */
  publicUrl: string;
  /** Token sealing key (from the Keychain), at least 32 bytes. */
  secret: Buffer;
  /** Pairing code (XXXX-XXXX) expected on the connect page. */
  pairingCode: string;
  /** Read on every MCP request. null = not set up (the request gets a 503). */
  credentials: () => Promise<Creds | null>;
  backendFactory?: BackendFactory;
  buildServer?: (b: Backend, o?: { readOnly?: boolean }) => McpServer;
  /** true = only tools with readOnlyHint:true are exposed. */
  readOnly?: boolean;
  extraRedirectUris?: string[];
  /** Sober log: never receives secrets, tokens or codes. */
  log?: (line: string) => void;
  /** See AppOptions.extraRoutes. */
  extraRoutes?: (app: import('express').Express) => void;
  /** See AppOptions.notSetUpMessage. */
  notSetUpMessage?: string;
}

export function startServer(o: ServeOptions): Promise<{ port: number; close(): Promise<void> }> {
  const app = createApp({
    publicUrl: o.publicUrl,
    secret: o.secret,
    pairingCode: o.pairingCode,
    credentials: o.credentials,
    backendFactory: o.backendFactory ?? createBackend,
    buildServer: o.buildServer ?? buildMcpServer,
    readOnly: o.readOnly,
    extraRedirectUris: o.extraRedirectUris,
    log: o.log,
    ...(o.extraRoutes ? { extraRoutes: o.extraRoutes } : {}),
    ...(o.notSetUpMessage ? { notSetUpMessage: o.notSetUpMessage } : {}),
  });
  return new Promise((resolve, reject) => {
    const host = o.host ?? '127.0.0.1';
    const srv: Server = app.listen(o.port, host);
    srv.once('error', reject);
    srv.once('listening', () => {
      srv.off('error', reject);
      const port = (srv.address() as AddressInfo).port;
      o.log?.(`listening on ${host}:${port}`);
      resolve({
        port,
        close: () => new Promise<void>((res) => {
          srv.close(() => res());
          srv.closeAllConnections();
        }),
      });
    });
  });
}
