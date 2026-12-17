// Pure JSON types and the backend interface of the Mail module.
// The shapes mirror a conventional IMAP-style mail service (folders, summaries, messages, outgoing mail),
// plus a few additive fields (account, accountId, bodyAvailable, ...). Nothing here depends on MCP or macOS.

export interface MailFolder {
  /** `<Account>/<Mailbox>[/<Sub>]`. Pass it back verbatim as `folder`. */
  path: string;
  /** Last path segment, decoded. */
  name: string;
  specialUse?: "inbox" | "sent" | "drafts" | "trash" | "junk" | "archive" | "flagged" | "all";
  messages?: number;
  unseen?: number;
  /** Display name of the Mail.app account that owns the folder. */
  account: string;
  /** Stable account identifier (the account UUID Mail.app uses). */
  accountId: string;
}

export interface MailSummary {
  /** Folder path, same format as MailFolder.path. */
  folder: string;
  /**
   * Row id of the message in Mail's Envelope Index database. It is stable for as long as Mail keeps the message in
   * that database; it changes if Mail rebuilds its index or the message is moved to another mailbox.
   */
  uid: number;
  subject: string;
  from: string;
  to: string[];
  /** ISO 8601, UTC (date the message was received). */
  date: string;
  seen: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  account: string;
  accountId: string;
}

export interface MailAttachment {
  filename: string;
  contentType: string;
  /** Decoded size in bytes (0 when the part was not downloaded). */
  size: number;
}

export interface MailMessage extends MailSummary {
  cc: string[];
  /** RFC 5322 Message-ID header (with angle brackets) when known. */
  messageId?: string;
  text: string;
  /** true when `text` was cut at maxChars. */
  truncated: boolean;
  attachments: MailAttachment[];
  /** false when the body was not downloaded by Mail (text is then ""). */
  bodyAvailable: boolean;
  /** true when Mail holds only a partial copy (`.partial.emlx`). */
  partial: boolean;
  /** Short preview computed by Mail, when the database has one (useful when bodyAvailable is false). */
  preview?: string;
  /** Raw size of the message as recorded by Mail, in bytes. */
  sizeBytes?: number;
}

export interface MailSearchQuery {
  /** Folder path; omit to search every mailbox of every account. */
  folder?: string;
  /** Matches subject, sender, recipients and Mail's body preview (case-insensitive for ASCII). */
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  /** ISO 8601 date or date-time, inclusive. */
  since?: string;
  /** ISO 8601 date or date-time, exclusive. */
  before?: string;
  unseenOnly?: boolean;
  /** Default 20, max 100. */
  limit?: number;
  /** Only flagged messages. */
  flaggedOnly?: boolean;
  /** Only messages that have at least one attachment. */
  hasAttachments?: boolean;
  /** Also scan the downloaded bodies of the most recent candidates for `text` (slower). */
  searchBody?: boolean;
}

export interface OutgoingMail {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  /** Accepted for shape compatibility; Mail's scripting interface only takes plain text, so it is not applied. */
  html?: string;
  /** Accepted for shape compatibility; Mail's scripting interface cannot set headers, so it is not applied. */
  inReplyTo?: string;
  /** Sender account (display name or account id). Defaults to Mail's default account. */
  account?: string;
}

export interface DraftResult {
  folder: string;
  uid?: number;
  /** Things the caller asked for that the native backend could not apply. */
  warnings?: string[];
}

export interface SendResult {
  /** Mail.app does not expose the Message-ID of a message it just queued, so this is "" for the native backend. */
  messageId: string;
  /** Recipients handed to Mail.app (not confirmed by an SMTP server). */
  accepted: string[];
  warnings?: string[];
}

export interface MailBackend {
  listFolders(): Promise<MailFolder[]>;
  search(q: MailSearchQuery): Promise<MailSummary[]>;
  read(folder: string, uid: number, maxChars?: number): Promise<MailMessage>;
  setSeen(folder: string, uid: number, seen: boolean): Promise<void>;
  move(folder: string, uid: number, destination: string): Promise<{ folder: string; uid?: number }>;
  /** Saves a draft in Mail. Does not send. */
  createDraft(m: OutgoingMail): Promise<DraftResult>;
  /** Hands the message to Mail.app, which sends it through the account's SMTP server. */
  send(m: OutgoingMail): Promise<SendResult>;
}

/* ---------------- attachments, rules, VIPs (additive; implemented by the native backend) ---------------- */

export interface MailAttachmentDetail extends MailAttachment {
  /** Position of the part among the message's attachments; pass it as `index` to the export and view tools. */
  index: number;
}

export interface AttachmentSearchQuery {
  folder?: string;
  since?: string;
  before?: string;
  /** Lower-case extensions without the dot. */
  extensions?: string[];
  /** Attachment file name contains. */
  name?: string;
  limit?: number;
  offset?: number;
}

export interface AttachmentHit extends MailSummary {
  /** File names the index stores for the message's attachments (type and size need mail_list_attachments with folder and uid). */
  attachmentNames: string[];
}

export interface MailExtrasBackend {
  listMessageAttachments(folder: string, uid: number): Promise<{ message: MailSummary; attachments: MailAttachmentDetail[]; fileOnDisk: boolean; partial: boolean }>;
  searchAttachments(q: AttachmentSearchQuery): Promise<{ messages: AttachmentHit[]; hasMore: boolean; offset: number }>;
  /** Decoded bytes of one attachment, refused above `maxBytes`. */
  getAttachmentBytes(folder: string, uid: number, index: number, maxBytes: number): Promise<{ message: MailSummary; attachment: MailAttachmentDetail; data: Buffer }>;
  listRules(): Promise<import("./settings.js").RulesResult>;
  listVips(): Promise<import("./settings.js").VipsResult>;
}

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;
export const DEFAULT_MAX_CHARS = 20000;
