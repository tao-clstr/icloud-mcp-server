// Backend interface for the Notes module. Tool handlers only talk to this interface; `native.ts` implements it for the
// local macOS Notes app. A future backend (for example IMAP/iCloud) can be plugged in from `index.ts` without touching the tools.

export interface FolderInfo {
  /** Stable folder identifier. */
  id: string;
  name: string;
  /** Full path for nested folders, e.g. "Projects/2026". Equals `name` for top-level folders. */
  path: string;
  /** Account the folder belongs to, e.g. "iCloud" or "On My Mac". */
  account: string;
  noteCount: number;
}

export interface NoteSummary {
  /** Stable note identifier (UUID). Pass it to notes_read / notes_update / notes_append / notes_move. */
  id: string;
  title: string;
  /** Short preview. Null for locked notes. */
  snippet: string | null;
  folder: string;
  folderId: string;
  account: string;
  /** ISO 8601 (UTC). */
  createdAt: string | null;
  /** ISO 8601 (UTC). */
  modifiedAt: string | null;
  /** True for password-protected notes: their content is never readable. */
  locked: boolean;
  pinned: boolean;
}

export interface NoteAttachment {
  name: string | null;
  /** Uniform Type Identifier, e.g. "public.jpeg". */
  type: string | null;
  /** Size in bytes when known. */
  size: number | null;
}

export interface NoteDetail extends NoteSummary {
  /** Plain text body (the first line is the title). Null when locked or undecodable. */
  text: string | null;
  /** Simple markdown rendering of the body. Null when locked or undecodable. */
  markdown: string | null;
  /** True when text/markdown were cut at `maxChars`. */
  truncated: boolean;
  /** Full length in characters of the plain text before truncation. */
  textLength: number | null;
  attachments: NoteAttachment[];
  /** Set when the body could not be decoded (unknown format), with the reason. */
  bodyError?: string;
}

export interface SearchHit extends NoteSummary {
  /** Where the query matched. */
  matchedIn: "title" | "body";
  /** Short excerpt around the first body match (null for title matches). */
  excerpt: string | null;
}

export interface Page<T> {
  items: T[];
  offset: number;
  limit: number;
  /** Exact total when cheap to compute (list), otherwise undefined. */
  total?: number;
  hasMore: boolean;
}

export interface ListQuery {
  folder?: string;
  account?: string;
  sort: "modified" | "created";
  limit: number;
  offset: number;
}

export interface SearchQuery {
  query: string;
  folder?: string;
  account?: string;
  limit: number;
  offset: number;
}

export interface SearchPage extends Page<SearchHit> {
  /** Number of notes examined. */
  scanned: number;
  /** True when the scan cap was reached before all notes were examined. */
  scanCapped: boolean;
}

export interface CreateInput { title: string; body: string; folder?: string; account?: string }
export interface UpdateInput { id: string; title?: string; body: string; dropAttachments: boolean }
export interface AppendInput { id: string; text: string }
export interface MoveInput { id: string; folder: string; account?: string }

export interface WriteOutcome {
  dryRun: boolean;
  /** Stable note id (UUID) when it could be determined; null right after creation if the database has not caught up yet. */
  id: string | null;
  /** Backend-native id (for the native backend: the AppleScript `x-coredata://` id). */
  nativeId: string | null;
  title: string | null;
  /** Only in dry-run: what would have been executed. */
  script?: string;
  args?: string[];
}

export interface BackendStatus {
  available: boolean;
  permission: "granted" | "denied" | "unknown";
  detail: string;
  fix?: string;
}

export interface NotesBackend {
  readonly id: string;
  status(): Promise<BackendStatus>;
  listFolders(): Promise<FolderInfo[]>;
  listNotes(q: ListQuery): Promise<Page<NoteSummary>>;
  searchNotes(q: SearchQuery): Promise<SearchPage>;
  readNote(id: string, maxChars: number): Promise<NoteDetail>;
  createNote(input: CreateInput): Promise<WriteOutcome>;
  updateNote(input: UpdateInput): Promise<WriteOutcome>;
  appendToNote(input: AppendInput): Promise<WriteOutcome>;
  moveNote(input: MoveInput): Promise<WriteOutcome>;
  // ---- read-only extras (appended; see extras.ts) ----
  listShared(q: SharedQuery): Promise<Page<SharedItem>>;
  listAttachments(noteId: string): Promise<AttachmentList>;
  exportAttachment(q: ExportAttachmentQuery): Promise<ExportedAttachment>;
  viewAttachment(q: ViewAttachmentQuery): Promise<ViewedAttachment>;
  readTables(q: ReadTablesQuery): Promise<TablesResult>;
  listTags(q: TagQuery): Promise<TagPage>;
  listPinned(q: PinnedQuery): Promise<Page<NoteSummary>>;
}

// ---- extras: sharing, attachment files, tables, tags, pinned ---------------------------------------------------------

export interface ShareParticipant {
  name: string | null;
  email: string | null;
  phone: string | null;
  permission: "none" | "read_only" | "read_write" | "unknown";
  acceptance: "pending" | "accepted" | "removed" | "unknown";
  role: "owner" | "private_user" | "public_user" | "unknown";
  isCurrentUser: boolean;
}

export interface SharingInfo {
  participants: ShareParticipant[];
  /** The participant with the owner role, when present. */
  owner: ShareParticipant | null;
  /** True when the signed-in user owns the share (shared by me), false when shared with me, null when unknown. */
  ownedByMe: boolean | null;
  /** What anyone with the link may do. The link itself is never returned. */
  publicPermission: "none" | "read_only" | "read_write" | "unknown";
  hasShareUrl: boolean;
}

export interface SharedItem {
  kind: "note" | "folder";
  id: string;
  title: string;
  folder: string;
  folderId: string;
  account: string;
  modifiedAt: string | null;
  locked: boolean;
  /** True when a note is shared because its folder is shared (the share data belongs to the folder). */
  viaFolder: boolean;
  /** Null when the share data could not be decoded. */
  sharing: SharingInfo | null;
  sharingError?: string;
}

export interface SharedQuery { kind: "all" | "notes" | "folders"; limit: number; offset: number }

export interface AttachmentRef {
  /** 1-based position, same order as notes_read. */
  index: number;
  /** Attachment identifier (accepted by the other attachment tools). */
  id: string;
  name: string | null;
  type: string | null;
  size: number | null;
  kind: "image" | "table" | "pdf" | "audio" | "video" | "other";
  /** True when an original file exists on this Mac (images/PDFs added to the note). Tables and drawings have none. */
  hasFile: boolean;
}
export interface AttachmentList { noteId: string; title: string; locked: boolean; attachments: AttachmentRef[] }

export interface ExportAttachmentQuery { id: string; attachment: string; fileName?: string; maxBytes: number; exportDir?: string }
export interface ExportedAttachment { path: string; fileName: string; bytes: number; mimeType: string | null; exportDir: string; attachmentId: string }

export interface ViewAttachmentQuery { id: string; attachment: string; maxBytes: number; maxDimension: number }
export interface ViewedAttachment { attachmentId: string; base64: string; mimeType: "image/jpeg"; bytes: number; width: number | null; height: number | null; attempts: number }

export interface ReadTablesQuery { id: string; attachment?: string; maxCells: number }
export interface NoteTable {
  attachmentId: string;
  index: number;
  rows: number;
  columns: number;
  /** cells[row][column]; cut at maxCells (see `truncated`). */
  cells: string[][];
  markdown: string;
  truncated: boolean;
  error?: string;
}
export interface TablesResult { noteId: string; title: string; locked: boolean; tables: NoteTable[] }

export interface TagQuery { tag?: string; limit: number; offset: number }
export interface TagInfo { tag: string; noteCount: number }
export interface TagPage {
  tags: TagInfo[];
  /** Only when `tag` was given: the notes carrying it. */
  notes?: Page<NoteSummary>;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface PinnedQuery { account?: string; limit: number; offset: number }
