// Backend interface for the Messages module. Tool handlers only talk to this interface, never to SQLite or
// osascript directly, so another backend (for example an IMAP/iCloud one) can be plugged in via `apps.messages.backend`.

export type Direction = "sent" | "received";

export interface Reaction {
  /** love | like | dislike | laugh | emphasize | question | emoji | sticker | other */
  kind: string;
  /** true when the reaction was removed (tapback "undo"). */
  removed: boolean;
  emoji?: string;
  /** GUID of the message the reaction applies to (best effort). */
  targetGuid: string | null;
}

export interface MessageItem {
  id: number;
  guid: string;
  chatId: number | null;
  /** ISO 8601 UTC. */
  date: string | null;
  direction: Direction;
  /** "me" for sent messages, otherwise the contact name when resolvable, else the raw phone number or email. */
  sender: string;
  /** Raw handle (phone number or email) of the counterpart, null for some group events. */
  address: string | null;
  /** Message text, possibly truncated (see textTruncated). Null when the message has no text. */
  text: string | null;
  textTruncated: boolean;
  hasAttachments: boolean;
  service: string | null;
  reaction: Reaction | null;
  edited: boolean;
  retracted: boolean;
  read: boolean | null;
  /** GUID of the message this one replies to in an inline reply thread (thread_originator_guid), when present. */
  threadOriginatorGuid?: string | null;
  /** Screen/bubble effect name (e.g. "impact", "confetti", "invisibleink"), from expressive_send_style_id, when present. */
  effect?: string | null;
  /** ISO 8601 UTC time of the last edit / of the unsend, when the columns exist and are set. */
  editedAt?: string | null;
  retractedAt?: string | null;
  /** Net tapbacks on this message (removed ones cancelled out). Present only when requested. */
  tapbacks?: Tapback[];
}

export interface ChatSummary {
  id: number;
  guid: string;
  /** Display name, or participant names, or the chat identifier. */
  name: string;
  isGroup: boolean;
  service: string | null;
  archived: boolean;
  participants: { address: string; name: string | null }[];
  lastMessageDate: string | null;
  lastMessage: { text: string | null; textTruncated: boolean; direction: Direction; hasAttachments: boolean } | null;
  unreadCount: number;
}

export interface ChatDetail extends ChatSummary {
  identifier: string;
  messageCount: number;
  firstMessageDate: string | null;
}

export interface AttachmentInfo {
  id: number;
  messageId: number;
  chatId: number | null;
  date: string | null;
  fileName: string | null;
  mimeType: string | null;
  uti: string | null;
  sizeBytes: number | null;
  /** Absolute path on disk (the file may have been evicted from the device). */
  path: string | null;
  existsOnDisk: boolean;
  isSticker: boolean;
  direction: Direction;
}

export interface ListChatsOptions { limit: number; offset: number; unreadOnly: boolean; includeArchived: boolean; person?: string; textMax: number }
export interface ReadOptions { chatId: number; limit: number; beforeId?: number; before?: string; since?: string; includeReactions: boolean; textMax: number; /** Attach the net tapbacks to each message. */ includeTapbacks?: boolean }
export interface SearchOptions { query: string; limit: number; person?: string; chatId?: number; since?: string; until?: string; direction?: Direction; includeReactions: boolean; textMax: number }
export interface AttachmentOptions { messageId?: number; chatId?: number; mimeTypePrefix?: string; limit: number; /** Exact attachment id (message attachment row). */ attachmentId?: number }

export interface SendRequest {
  /** Phone number or email of a single recipient (mutually exclusive with chatGuid). */
  address?: string;
  /** Chat GUID for an existing (group) conversation. */
  chatGuid?: string;
  text: string;
  attachmentPath?: string;
  /** Transport for a single recipient (ignored for chats). Default iMessage. */
  service?: "iMessage" | "SMS";
}

export interface BackendStatus {
  available: boolean;
  permission: "granted" | "denied" | "unknown" | "not_required";
  detail: string;
  fix?: string;
}

export interface ContactCandidate { name: string; addresses: string[] }

export interface MessagesBackend {
  readonly id: string;
  status(): Promise<BackendStatus>;
  listChats(opts: ListChatsOptions): Promise<{ chats: ChatSummary[]; contactsResolved: boolean }>;
  getChat(chatId: number): Promise<ChatDetail | null>;
  /** Chat id of the most recently active direct (1:1) chat with a person (name, phone number or email), or null. */
  findDirectChat(person: string): Promise<number | null>;
  readMessages(opts: ReadOptions): Promise<{ messages: MessageItem[]; nextBeforeId: number | null; contactsResolved: boolean }>;
  searchMessages(opts: SearchOptions): Promise<{ messages: MessageItem[]; scanned: number; scanLimited: boolean; personMatched: boolean; contactsResolved: boolean }>;
  getAttachments(opts: AttachmentOptions): Promise<AttachmentInfo[]>;
  /** Find contacts by (partial) name for recipient resolution. */
  findContacts(name: string): Promise<ContactCandidate[]>;
  /** Tapbacks per target message (net of removals). Scope: one message, or the most recently reacted-to messages of a chat. */
  getTapbacks?(opts: TapbackOptions): Promise<{ items: TappedMessage[]; contactsResolved: boolean }>;
  /** Group conversations with participants, name, dates and message count; or one group by chat id. */
  listGroupChats?(opts: GroupChatOptions): Promise<{ groups: GroupChat[]; contactsResolved: boolean }>;
  /** Send a message. Returns whatever the transport returned (a dry-run description under APPLE_MCP_DRY_RUN=1). */
  send(req: SendRequest, opts: { smsFallback: boolean }): Promise<unknown>;
}

// ---- additions: tapbacks, groups ----

/** One person's current tapback on a message (a later removal cancels an earlier addition). */
export interface Tapback {
  /** "me", the contact name, or the raw handle. */
  sender: string;
  address: string | null;
  fromMe: boolean;
  /** love | like | dislike | laugh | emphasize | question | emoji | sticker | other */
  kind: string;
  /** Present for emoji reactions (macOS 15+/iOS 18+). */
  emoji?: string;
  /** ISO 8601 UTC time of the addition. */
  date: string | null;
}

export interface TapbackOptions { messageId?: number; chatId?: number; limit: number; textMax: number }
export interface TappedMessage { message: MessageItem | null; targetGuid: string; tapbacks: Tapback[]; counts: Record<string, number> }

export interface GroupChat {
  id: number;
  guid: string;
  /** Group name as set by the participants, or null when unnamed. */
  groupName: string | null;
  /** groupName, or the participant names joined. */
  name: string;
  service: string | null;
  archived: boolean;
  participantCount: number;
  participants: { address: string; name: string | null }[];
  firstMessageDate: string | null;
  lastMessageDate: string | null;
  /** Messages in the group, tapbacks and system events excluded. */
  messageCount: number;
}
export interface GroupChatOptions { limit: number; offset: number; chatId?: number; includeArchived: boolean }
