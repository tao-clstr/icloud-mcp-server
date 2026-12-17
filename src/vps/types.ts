/* VPS mode: the interfaces shared by the pieces of src/vps/ (sidecar client, encrypted store, account manager, tools,
 * /auth page, CLI). Types only. See protocol.ts for the wire protocol with the Python sidecar. */
import type { AuthState, AuthStatus, ErrorKind, ParamsOf, ResultOf, RpcMethod, SessionSnapshot } from './protocol.js';

/* ---------------- Settings (environment, Docker-friendly) ---------------- */
/**
 * Read from the environment by `readVpsEnv` (src/vps/env.ts). Names:
 *   ICLOUD_MCP_DATA_DIR          data volume, default /data (created 0700)
 *   ICLOUD_MCP_DATA_KEY          REQUIRED: 32 random bytes as 64 hex chars or base64 (`openssl rand -hex 32`). Encrypts
 *                                every file of the data volume. Never written to disk by this program.
 *   ICLOUD_MCP_PUBLIC_URL        https origin the clients reach (reverse proxy, Tailscale Funnel, Cloudflare Tunnel)
 *   ICLOUD_MCP_HOST / PORT       listen address, default 0.0.0.0:3000 inside the container
 *   ICLOUD_MCP_READ_ONLY=1       only read-only tools
 *   ICLOUD_MCP_TOOLSETS=a,b|all  toolsets loaded besides the core
 *   ICLOUD_MCP_ALLOW_SEND=0      set 0 to hide mail_send (default: listed, like the standard mode)
 *   ICLOUD_MCP_ALLOW_FILES_WRITE=1  drive writes (files_write_text, files_make_folder)
 *   ICLOUD_MCP_SIDECAR_PYTHON    python executable of the sidecar, default `python3` (the image sets /opt/sidecar/bin/python)
 *   ICLOUD_MCP_KEEPALIVE_HOURS   session check period, default 6 (0 = off)
 */
export interface VpsEnv {
  dataDir: string;
  /** 32 bytes. */
  dataKey: Buffer;
  publicUrl?: string;
  host: string;
  port: number;
  readOnly: boolean;
  toolsets: string[];
  allowSend: boolean;
  allowFilesWrite: boolean;
  python: string;
  keepaliveHours: number;
}

/* ---------------- Encrypted store on the data volume ---------------- */
export interface VpsCredentials {
  /** Apple ID: preferably the @icloud.com / @me.com address (a custom iCloud+ domain can be refused, pyicloud #605). */
  appleId: string;
  /** The real Apple ID password (the web services refuse app-specific passwords). */
  password: string;
  /** Optional app-specific password for Mail, Calendar and Contacts over IMAP/SMTP, CalDAV, CardDAV. */
  appPassword?: string;
  chinaMainland?: boolean;
}

/** Non-secret facts about the session, kept to answer account_status without calling Apple. */
export interface VpsMeta {
  /** When the last 2FA code was accepted and the session trusted (ISO). */
  trustedAt?: string;
  lastOkAt?: string;
  lastCheckAt?: string;
  lastState?: AuthState;
  lastMessage?: string;
}

export interface VpsServerSecrets {
  /** Token-sealing key of the OAuth server, 32 bytes. */
  secret: Buffer;
  /** XXXX-XXXX, typed on the connect page and on /auth. */
  pairingCode: string;
}

/**
 * Files (all AES-256-GCM, key derived with HKDF-SHA256 from ICLOUD_MCP_DATA_KEY, one info string per file, written
 * atomically 0600 in a 0700 folder): credentials.enc, session.enc, meta.enc (the Apple account) and server.enc (the OAuth secret
 * and the pairing code: they belong to the connectors, not to the account). A wrong key reads as
 * "cannot decrypt" (a clear error naming ICLOUD_MCP_DATA_KEY), never as empty data.
 */
export interface VpsStore {
  loadCredentials(): Promise<VpsCredentials | null>;
  saveCredentials(c: VpsCredentials): Promise<void>;
  loadSession(): Promise<SessionSnapshot | null>;
  saveSession(s: SessionSnapshot): Promise<void>;
  loadMeta(): Promise<VpsMeta>;
  saveMeta(m: VpsMeta): Promise<void>;
  /** Created on first use. */
  loadServerSecrets(): Promise<VpsServerSecrets>;
  rotatePairingCode(): Promise<string>;
  /** Deletes the Apple account files only (credentials, session, meta): `server.enc` stays, so connectors already added keep working. */
  wipeAccount(): Promise<void>;
  /** Deletes every file, `server.enc` included (the `logout` command: clients must connect again). */
  wipe(): Promise<void>;
}

/* ---------------- Sidecar client ---------------- */
export interface SidecarCallOptions { timeoutMs?: number }
export interface Sidecar {
  call<M extends RpcMethod>(method: M, params: ParamsOf<M>, o?: SidecarCallOptions): Promise<ResultOf<M>>;
  /** Called with every session.changed notification (already decoded). */
  onSession(cb: (s: SessionSnapshot) => void): void;
  close(): Promise<void>;
}
/** A sidecar failure, typed. `message` is safe to show. */
export class SidecarError extends Error {
  constructor(public kind: ErrorKind, message: string, public retryAfter?: number, public status?: number) { super(message); }
}

/* ---------------- Account manager (src/vps/account.ts) ---------------- */
/** What account_status returns (snake_case once through the tool layer). */
export interface AccountStatus {
  state: AuthState;
  /** j***@icloud.com */
  appleId?: string;
  trusted?: boolean;
  trustedAt?: string;
  /** trustedAt + 60 days: an estimate (Apple publishes no duration; icloudpd observes about 2 months, rclone 30 days). */
  estimatedExpiry?: string;
  daysLeft?: number;
  lastOkAt?: string;
  lastCheckAt?: string;
  /** `${publicUrl}/auth` when a human must act. */
  authUrl?: string;
  message: string;
  /** Whether Mail, Calendar and Contacts are available (app-specific password stored). */
  mailCalendarContacts: boolean;
  delivery?: AuthStatus['delivery'];
}

export interface VpsAccount {
  /** Cached unless `refresh` (then auth.status at Apple). Never sends a code. */
  status(o?: { refresh?: boolean }): Promise<AccountStatus>;
  /** Stores new credentials, restarts the sidecar on them and runs a full login. Result needs_2fa or ok. */
  setCredentials(c: VpsCredentials): Promise<AuthStatus>;
  /** Full login with the stored password (from /auth: "send me a code"). */
  login(): Promise<AuthStatus>;
  requestCode(o?: { sms?: boolean }): Promise<AuthStatus>;
  verifyCode(code: string): Promise<AuthStatus>;
  logout(): Promise<void>;
  /** A guarded Apple call for the tools: fails fast with the /auth link while the state needs a human; maps errors. */
  call<M extends RpcMethod>(method: M, params: ParamsOf<M>, o?: SidecarCallOptions): Promise<ResultOf<M>>;
  /** Stored app-specific password credentials for the protocol backend, or null. */
  protocolCreds(): Promise<{ appleId: string; appPassword: string } | null>;
  close(): Promise<void>;
}
