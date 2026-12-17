/* VPS mode: the contract between the Node server and the Python sidecar (sidecar/icloud_mcp_sidecar), and between the
 * pieces of src/vps/. Plain data and types only: nothing here touches the network, the disk or a process.
 *
 * Why a sidecar: the iCloud web services (Photos, Notes, iCloud Drive, CloudKit Reminders) have no official API. The
 * maintained client is timlaing/pyicloud (MIT, Python, about 60 000 lines: SRP login, HSA2 2FA with the trusted-device
 * bridge, PCS/ADP consent, CloudKit records, protobuf note bodies). The sidecar embeds one pinned pyicloud version and
 * exposes a few dozen narrow methods over JSON-RPC 2.0 on stdio. Mail, Calendar and Contacts keep using the official
 * protocols (IMAP/SMTP, CalDAV, CardDAV) of the standard backend.
 *
 * Framing: one JSON object per line (UTF-8, `\n`), both directions. The Node side writes requests on the sidecar's stdin;
 * the sidecar writes responses and notifications on stdout and nothing else (its logs go to stderr, scrubbed). Requests are
 * handled one at a time, in order (pyicloud is not thread-safe). The sidecar never prints a password, a code, a cookie,
 * a token, or note, mail or file content to stderr.
 *
 * Session persistence: the sidecar keeps pyicloud's cookie directory in a private temporary folder (0700, deleted on
 * exit). Whenever the files of that folder changed while handling a request, it sends the notification
 * `session.changed` (params: SessionSnapshot) BEFORE the response of that request. The Node side encrypts the snapshot
 * and writes it to the data volume (src/vps/store.ts). At start, Node hands the last snapshot back with `init`.
 */

export const PROTOCOL_VERSION = 1;

/* ---------------- JSON-RPC envelopes ---------------- */
export interface RpcRequest { jsonrpc: '2.0'; id: number; method: RpcMethod; params?: Record<string, unknown> }
export interface RpcSuccess { jsonrpc: '2.0'; id: number; result: unknown }
export interface RpcFailure { jsonrpc: '2.0'; id: number | null; error: { code: number; message: string; data?: RpcErrorData } }
export interface RpcNotification { jsonrpc: '2.0'; method: 'session.changed' | 'log'; params: Record<string, unknown> }

/** Every failure carries `data.kind`. `message` is short, English, safe to show to the user and the model. */
export interface RpcErrorData {
  kind: ErrorKind;
  /** Seconds after which a retry makes sense (apple_unavailable, rate_limited). */
  retryAfter?: number;
  /** HTTP status Apple answered, when there was one. */
  status?: number;
}

/**
 * The error kinds, and what the Node side does with each:
 *  - not_initialized     `init` was not called yet (programming error).
 *  - not_set_up          no Apple ID / password stored: run `setup --mode vps`.
 *  - needs_login         the session is gone (401, 421 the token refresh could not fix, logged out): open /auth.
 *  - needs_2fa           a 2FA code is needed (login started, or the trust expired): open /auth, type the code.
 *  - bad_code            the 2FA code was refused; a new code must be requested.
 *  - bad_password        Apple refused the Apple ID / password (wrong password, app-specific password given, custom domain).
 *  - locked              Apple locked the account (iforgot.apple.com).
 *  - adp_approval_required  Advanced Data Protection: "Access iCloud Data on the Web" is off, or the iPhone approval was
 *                        not given in time. The message says which.
 *  - service_not_activated  the iCloud service is off for this account (for example Photos not in iCloud).
 *  - apple_unavailable   Apple answered 5xx (503 on signin/init seen 2026-12-11) or could not be reached. Not an auth problem.
 *  - endpoint_gone       Apple answered 410: the endpoint was withdrawn, pyicloud needs an update.
 *  - not_found           the id does not exist (anymore).
 *  - conflict            the record changed since it was read (CloudKit change tag); read again.
 *  - unsupported         the operation is impossible for this item (shared note: read-only; note body with an attachment
 *                        cannot be replaced; locked note).
 *  - too_large           over a size cap (view budget, download cap, upload cap).
 *  - invalid_params      the params do not match the method.
 *  - internal            anything else (the message is generic; details only on stderr, scrubbed).
 */
export type ErrorKind =
  | 'not_initialized' | 'not_set_up' | 'needs_login' | 'needs_2fa' | 'bad_code' | 'bad_password' | 'locked'
  | 'adp_approval_required' | 'service_not_activated' | 'apple_unavailable' | 'endpoint_gone' | 'not_found'
  | 'conflict' | 'unsupported' | 'too_large' | 'invalid_params' | 'internal';

/** JSON-RPC error codes used by the sidecar (data.kind is what callers switch on). */
export const RPC_ERROR_CODES = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603, app: -32000 } as const;

/** Kinds that mean "a human must act in /auth": the Node side stops calling Apple until the state changes (no reconnect loop). */
export const AUTH_BLOCKING_KINDS: readonly ErrorKind[] = ['not_set_up', 'needs_login', 'needs_2fa', 'bad_password', 'locked'];

/* ---------------- Session snapshot ---------------- */
/** Files of pyicloud's cookie directory, by base name (no path), base64. Two files today: `<account>.cookiejar` and
 *  `<account>.session`. The Node side treats the map as opaque. */
export interface SessionSnapshot { files: Record<string, string> }

/* ---------------- Auth ---------------- */
/** How Apple delivers the 2FA code for the current challenge. */
export type DeliveryMethod = 'trusted_device' | 'sms' | 'security_key' | 'unknown';

export type AuthState =
  | 'not_set_up'          // no credentials stored
  | 'ok'                  // trusted session, services reachable
  | 'needs_login'         // session gone; /auth will log in again with the stored password and ask for a code
  | 'needs_2fa'           // a challenge is open: type the code in /auth or at the console
  | 'adp_approval_required'
  | 'locked'
  | 'bad_password'        // stored password refused: run setup again (the page cannot fix it)
  | 'apple_unavailable';  // Apple 5xx or unreachable: wait; nothing to do

export interface AuthStatus {
  state: AuthState;
  /** Set when state is needs_2fa. */
  delivery?: DeliveryMethod;
  /** Human sentence about the delivery (for example "A code was sent to your trusted devices"). */
  deliveryNotice?: string;
  /** True when the session is trusted (no 2FA prompt on the next login with the stored password). */
  trusted?: boolean;
  /** Short English message for the user. */
  message?: string;
  retryAfter?: number;
}

/* ---------------- Methods ---------------- */
/** Params and results, method by method. Keys are snake_case on the wire (Python side); the Node client converts nothing. */
export interface RpcMethods {
  /** Must be the first call. Gives the sidecar the account and the last session snapshot. `password` may be omitted when
   *  only the cached session is to be reused; a login then fails with needs_login. */
  'init': { params: { apple_id: string; password?: string; session?: SessionSnapshot; china_mainland?: boolean }; result: { protocol: number; pyicloud: string; python: string } };
  /** Liveness; no network. */
  'ping': { params: Record<string, never>; result: { ok: true } };
  /** Validates the cached session against Apple (network). Never starts an SRP login and never requests a code. */
  'auth.status': { params: Record<string, never>; result: AuthStatus };
  /** Full SRP login with the password given to init (or this one, which then replaces it in memory). When Apple asks for
   *  2FA, the state is needs_2fa and nothing is sent yet: call auth.request_code. */
  'auth.login': { params: { password?: string }; result: AuthStatus };
  /** Asks Apple to deliver a code for the open challenge (push to the trusted devices, else SMS). `sms: true` prefers SMS. */
  'auth.request_code': { params: { sms?: boolean }; result: AuthStatus };
  /** Checks the 6-digit code, then trusts the session (trust_session). Result state ok, or an error bad_code. */
  'auth.verify_code': { params: { code: string }; result: AuthStatus & { trusted_at?: string } };
  /** Logs out at Apple when possible and clears the session folder (a session.changed with empty files follows). */
  'auth.logout': { params: Record<string, never>; result: { ok: true } };

  /* Photos. `id` is pyicloud's asset id; `album` is an album name or id ("All Photos" by default). Dates are ISO 8601. */
  'photos.list_albums': { params: { include_shared?: boolean }; result: { albums: PhotoAlbum[] } };
  'photos.search': { params: { album?: string; start_date?: string; end_date?: string; media_type?: PhotoMediaType; favorites_only?: boolean; filename?: string; limit?: number; scan_limit?: number }; result: { photos: PhotoAsset[]; scanned: number; truncated: boolean } };
  'photos.get': { params: { id: string; album?: string }; result: PhotoAsset & { versions: { name: string; width?: number; height?: number; size?: number; type?: string }[] } };
  /** JPEG bytes of 1 to 6 assets, resized so the longest side is at most max_dimension, total under max_total_bytes. */
  'photos.view': { params: { ids: string[]; max_dimension?: number; quality?: number; max_total_bytes?: number }; result: PhotoViewResult };
  /** Prepares a download into the sidecar's private temp folder; read it with download.read, then download.close. */
  'photos.download': { params: { id: string; version?: 'original' | 'medium' | 'thumb' }; result: DownloadHandle };
  /** Uploads a file (base64) to the library, optionally into an album. */
  'photos.import': { params: { filename: string; data_base64: string; album?: string }; result: { id?: string; filename: string; album?: string } };

  /* Notes. Bodies are untrusted text. */
  'notes.list_folders': { params: Record<string, never>; result: { folders: NoteFolder[] } };
  'notes.list': { params: { folder?: string; limit?: number }; result: { notes: NoteSummary[]; truncated: boolean } };
  'notes.search': { params: { query: string; limit?: number; scan_limit?: number; in_body?: boolean }; result: { notes: NoteSummary[]; scanned: number; truncated: boolean } };
  'notes.read': { params: { id: string; max_chars?: number }; result: NoteFull };
  'notes.create': { params: { title: string; body?: string; folder?: string }; result: NoteSummary };
  /** Replaces the text of the note (title is the first line). Fails with `unsupported` for shared notes, locked notes and
   *  notes whose body holds an attachment; with `conflict` when the note changed since `expected_modified`. */
  'notes.update': { params: { id: string; title?: string; body?: string; expected_modified?: string }; result: NoteSummary };
  /** Moves the note to Recently Deleted (recoverable in the Notes app for 30 days). Never deletes forever. */
  'notes.trash': { params: { id: string }; result: { id: string; trashed: true } };

  /* Reminders (CloudKit, the iOS 13+ reminders; not CalDAV). */
  'reminders.list_lists': { params: Record<string, never>; result: { lists: ReminderListInfo[] } };
  'reminders.list': { params: { list_id?: string; include_completed?: boolean; due_from?: string; due_to?: string; text?: string; tag?: string; limit?: number }; result: { reminders: ReminderItem[]; truncated: boolean } };
  'reminders.get': { params: { id: string }; result: ReminderItem & { subtasks: ReminderItem[] } };
  'reminders.create': { params: ReminderInput & { list_id: string; parent_id?: string }; result: ReminderItem };
  'reminders.update': { params: Partial<ReminderInput> & { id: string; clear_fields?: ('due' | 'notes' | 'url' | 'alarms' | 'tags')[] }; result: ReminderItem };
  'reminders.complete': { params: { id: string; completed?: boolean }; result: ReminderItem };
  'reminders.delete': { params: { id: string }; result: { id: string; deleted: true } };
  'reminders.create_list': { params: { name: string; color?: string }; result: ReminderListInfo };
  'reminders.list_tags': { params: Record<string, never>; result: { tags: { name: string; count: number }[] } };

  /* iCloud Drive. `id` is the drive node id (drivewsid); paths are "/"-separated from the Drive root. */
  'drive.list': { params: { path?: string; id?: string; limit?: number }; result: { folder: DriveItem; items: DriveItem[]; truncated: boolean } };
  'drive.search': { params: { query: string; path?: string; max_depth?: number; limit?: number; scan_limit?: number }; result: { items: DriveItem[]; scanned: number; truncated: boolean } };
  'drive.info': { params: { path?: string; id?: string }; result: DriveItem };
  /** Text of a file (UTF-8, replacement characters for invalid bytes), at most max_bytes read. Refuses binary files. */
  'drive.read_text': { params: { path?: string; id?: string; max_bytes?: number }; result: { item: DriveItem; text: string; truncated: boolean; encoding: 'utf-8' } };
  'drive.download': { params: { path?: string; id?: string }; result: DownloadHandle };
  /** Creates or replaces one file. Never deletes anything else. Gated on the Node side (ICLOUD_MCP_ALLOW_FILES_WRITE). */
  'drive.write_text': { params: { path: string; text: string; overwrite?: boolean }; result: DriveItem };
  'drive.make_folder': { params: { path: string }; result: DriveItem };

  /* Downloads prepared by photos.download / drive.download. Files are deleted on close, on exit, and 15 min after the last read. */
  'download.read': { params: { handle: string; offset: number; length: number }; result: { data_base64: string; eof: boolean } };
  'download.close': { params: { handle: string }; result: { ok: true } };
}
export type RpcMethod = keyof RpcMethods;
export type ParamsOf<M extends RpcMethod> = RpcMethods[M]['params'];
export type ResultOf<M extends RpcMethod> = RpcMethods[M]['result'];

/* ---------------- Data shapes (snake_case on the wire) ---------------- */
export type PhotoMediaType = 'photo' | 'video' | 'live_photo' | 'screenshot' | 'any';
export interface PhotoAlbum { id: string; name: string; kind: 'smart' | 'user' | 'folder' | 'shared'; count?: number }
export interface PhotoAsset { id: string; filename: string; media_type: 'photo' | 'video' | 'live_photo' | 'unknown'; created: string; added?: string; width?: number; height?: number; size?: number; favorite?: boolean }
export interface PhotoViewResult {
  images: { id: string; ok: boolean; data_base64?: string; width?: number; height?: number; bytes?: number; filename?: string; created?: string; source?: 'medium' | 'thumb' | 'original' | 'video_poster'; error?: string; error_kind?: ErrorKind }[];
  total_bytes: number; reduced: boolean; max_dimension: number; quality: number;
}
export interface DownloadHandle { handle: string; filename: string; size: number; mime_type: string }

export interface NoteFolder { id: string; name: string; parent_id?: string; count?: number }
export interface NoteSummary { id: string; title: string; folder_id?: string; folder?: string; modified?: string; snippet?: string; shared?: boolean; locked?: boolean; has_attachments?: boolean }
export interface NoteFull extends NoteSummary { text: string; truncated: boolean; attachments: { id: string; type: string; filename?: string }[] }

export interface ReminderListInfo { id: string; name: string; color?: string; count?: number }
export interface ReminderAlarm { kind: 'date' | 'location'; date?: string; location?: string; proximity?: 'arriving' | 'leaving' }
export interface ReminderItem {
  id: string; list_id: string; title: string; notes?: string; completed: boolean; completed_at?: string; due?: string; all_day?: boolean;
  priority: 'none' | 'low' | 'medium' | 'high'; flagged?: boolean; url?: string; parent_id?: string; tags: string[]; alarms: ReminderAlarm[];
  recurrence?: string; created?: string; modified?: string;
}
export interface ReminderInput { title: string; notes?: string; due?: string; all_day?: boolean; priority?: 'none' | 'low' | 'medium' | 'high'; flagged?: boolean; url?: string; tags?: string[]; alarms?: { date: string }[] }

export interface DriveItem { id: string; name: string; path: string; type: 'folder' | 'file' | 'app_library'; size?: number; modified?: string; extension?: string; etag?: string }
