// Messages module (iMessage / SMS). Tools talk to a MessagesBackend (see backend.ts); the "native" backend reads
// the local Messages database read-only and sends through AppleScript. Another backend can be added in `getBackend`.
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { InvalidInputError, NotFoundError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { defineTool, type AppModule, type ModuleStatus } from "../types.js";
import { statusTool } from "../status-tool.js";
import type { MessageItem, MessagesBackend } from "./backend.js";
import { DEFAULT_MAX_BYTES, exportAttachment, VIEW_MAX_DIMENSION, viewAttachment } from "./attachments.js";
import { NativeMessagesBackend } from "./native.js";

export type { MessagesBackend } from "./backend.js";

const cache = new Map<string, MessagesBackend>();

/** Select the backend from `apps.messages.backend` (default "native"). Instances are cached so contact names are loaded once per minute. */
export function getBackend(config: AppConfig): MessagesBackend {
  const mc = config.apps.messages as { backend?: string; dbPath?: string };
  const kind = mc.backend ?? "native";
  if (kind !== "native") throw new InvalidInputError(`Unknown Messages backend "${kind}". Supported: native.`);
  const dir = process.env.APPLE_MCP_ADDRESSBOOK_DIR; // override used by tests
  const key = `${kind}|${mc.dbPath ?? ""}|${dir ?? ""}`;
  let b = cache.get(key);
  if (!b) { b = new NativeMessagesBackend({ dbPath: mc.dbPath, addressBookDir: dir }); cache.set(key, b); }
  return b;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const limitField = z.number().int().min(1).max(100).default(20).describe("Maximum number of items to return (1-100, default 20).");
const textMaxField = z.number().int().min(50).max(20000).default(1000).describe("Truncate each message text to this many characters (50-20000, default 1000).");
const isoField = (what: string) => z.string().max(40).optional().describe(`${what} as an ISO 8601 date or date-time, e.g. 2025-03-01 or 2025-03-01T09:00:00Z.`);

function checkIso(v: string | undefined, name: string): void {
  if (v !== undefined && Number.isNaN(new Date(v).getTime())) throw new InvalidInputError(`${name} is not a valid ISO 8601 date: "${v}"`);
}

function line(m: MessageItem): string {
  const tag = m.reaction ? ` [reaction: ${m.reaction.removed ? "removed " : ""}${m.reaction.kind}]` : "";
  const flags = `${m.edited ? " [edited]" : ""}${m.retracted ? " [unsent]" : ""}${m.hasAttachments ? " [attachment]" : ""}${m.effect ? ` [effect: ${m.effect}]` : ""}${m.threadOriginatorGuid ? " [reply]" : ""}` +
    (m.tapbacks && m.tapbacks.length ? ` [tapbacks: ${m.tapbacks.map((t) => `${t.sender} ${t.emoji ?? t.kind}`).join(", ")}]` : "");
  return `#${m.id} ${m.date ?? "?"} ${m.sender}${tag}${flags}: ${m.text ?? ""}`;
}

const listChats = defineTool({
  name: "messages_list_chats",
  title: "List recent chats",
  description:
    "List recent iMessage/SMS conversations, most recently active first. Each chat has an id (use it with messages_read, messages_get_chat, messages_get_attachments), a name, participants (contact names when available, otherwise phone numbers or emails), the last message (text truncated) and an unread count (tapbacks excluded). Dates are ISO 8601 UTC. Read-only.",
  inputSchema: {
    limit: limitField,
    offset: z.number().int().min(0).max(100000).default(0).describe("Number of chats to skip, for pagination."),
    unreadOnly: z.boolean().default(false).describe("Only chats with unread incoming messages."),
    includeArchived: z.boolean().default(false).describe("Include archived chats."),
    person: z.string().max(200).optional().describe("Only chats involving this person: a contact name (partial), phone number or email."),
    textMax: z.number().int().min(50).max(2000).default(200).describe("Truncate the last-message preview to this many characters."),
  },
  annotations: { title: "List recent chats", ...READ },
  write: false,
  async handler(a, ctx) {
    const { chats, contactsResolved } = await getBackend(ctx.config).listChats(a);
    return ok({ count: chats.length, contactsResolved, chats },
      chats.length === 0 ? "No chats found." : chats.map((c) => `#${c.id} ${c.name}${c.isGroup ? " (group)" : ""} | ${c.lastMessageDate ?? "?"} | unread ${c.unreadCount} | ${c.lastMessage ? `${c.lastMessage.direction === "sent" ? "me" : "them"}: ${c.lastMessage.text ?? "[no text]"}` : ""}`).join("\n"));
  },
});

const getChat = defineTool({
  name: "messages_get_chat",
  title: "Get chat details",
  description: "Get metadata of one chat by id: name, participants, group or direct, service (iMessage/SMS), total message count, first and last message dates, unread count. Does not return the messages (use messages_read). Read-only.",
  inputSchema: { chatId: z.number().int().min(1).describe("Chat id from messages_list_chats.") },
  annotations: { title: "Get chat details", ...READ },
  write: false,
  async handler(a, ctx) {
    const chat = await getBackend(ctx.config).getChat(a.chatId);
    if (!chat) throw new NotFoundError(`No chat with id ${a.chatId}.`);
    return ok({ chat });
  },
});

const readMessages = defineTool({
  name: "messages_read",
  title: "Read messages of a chat",
  description:
    "Read messages of one conversation, newest first. Identify the chat with chatId (from messages_list_chats) or with person (name, phone number or email: uses the most recent direct chat with that person). Each message has direction (sent/received), sender, ISO 8601 date, text (truncated, see textMax), attachment flag, flags for edited/unsent messages (with editedAt/retractedAt), threadOriginatorGuid for inline replies, and `effect` for messages sent with a bubble/screen effect. Tapbacks (reactions) are hidden unless includeReactions is true, in which case they carry a `reaction` object. Pagination: pass the returned nextBeforeId as beforeId to get older messages. Read-only.",
  inputSchema: {
    chatId: z.number().int().min(1).optional().describe("Chat id from messages_list_chats."),
    person: z.string().max(200).optional().describe("Alternative to chatId: contact name, phone number or email."),
    limit: limitField,
    beforeId: z.number().int().min(1).optional().describe("Only messages with an id lower than this (pagination cursor)."),
    before: isoField("Only messages strictly before this moment"),
    since: isoField("Only messages at or after this moment"),
    includeReactions: z.boolean().default(false).describe("Include tapbacks/reactions as separate items."),
    textMax: textMaxField,
    includeTapbacks: z.boolean().default(false).describe("Attach to each message its current tapbacks (`tapbacks`: who reacted and with what; removed ones are cancelled out), without listing reactions as separate items."),
  },
  annotations: { title: "Read messages of a chat", ...READ },
  write: false,
  async handler(a, ctx) {
    checkIso(a.before, "before"); checkIso(a.since, "since");
    const b = getBackend(ctx.config);
    let chatId = a.chatId;
    if (chatId === undefined) {
      if (!a.person) throw new InvalidInputError("Provide chatId or person.");
      const found = await b.findDirectChat(a.person);
      if (found === null) throw new NotFoundError("No direct chat found for that person. Use messages_list_chats to find the chat id.");
      chatId = found;
    }
    const r = await b.readMessages({ chatId, limit: a.limit, beforeId: a.beforeId, before: a.before, since: a.since, includeReactions: a.includeReactions, textMax: a.textMax, includeTapbacks: a.includeTapbacks });
    return ok({ chatId, count: r.messages.length, nextBeforeId: r.nextBeforeId, contactsResolved: r.contactsResolved, messages: r.messages },
      `${r.messages.map(line).join("\n") || "No messages."}${r.nextBeforeId ? `\n[more: beforeId=${r.nextBeforeId}]` : ""}`);
  },
});

const search = defineTool({
  name: "messages_search",
  title: "Search messages",
  description:
    "Full-text search over the text of all iMessage/SMS messages (including messages whose text is stored in the rich-text blob on recent macOS). Case and accent insensitive; every word of the query must appear. Optional filters: person (contact name, phone number or email), chatId, since/until (ISO 8601), direction. Newest matches first. The search scans recent messages in batches; if `scanLimited` is true the history was only partially searched, so narrow with since/person/chatId. Read-only.",
  inputSchema: {
    query: z.string().min(1).max(500).describe("Words to look for."),
    person: z.string().max(200).optional().describe("Only messages exchanged with this person (name, phone number or email)."),
    chatId: z.number().int().min(1).optional().describe("Only this chat."),
    since: isoField("Only messages at or after this moment"),
    until: isoField("Only messages strictly before this moment"),
    direction: z.enum(["sent", "received"]).optional().describe("Only messages I sent, or only messages I received."),
    includeReactions: z.boolean().default(false).describe("Also search tapbacks."),
    limit: limitField,
    textMax: textMaxField,
  },
  annotations: { title: "Search messages", ...READ },
  write: false,
  async handler(a, ctx) {
    checkIso(a.since, "since"); checkIso(a.until, "until");
    const r = await getBackend(ctx.config).searchMessages(a);
    return ok({ count: r.messages.length, scanned: r.scanned, scanLimited: r.scanLimited, personMatched: r.personMatched, contactsResolved: r.contactsResolved, messages: r.messages },
      `${r.messages.map(line).join("\n") || (r.personMatched ? "No matches." : "No contact or handle matches that person.")}${r.scanLimited ? "\n[search stopped early; narrow the filters]" : ""}`);
  },
});

const attachments = defineTool({
  name: "messages_get_attachments",
  title: "List message attachments",
  description: "List attachment metadata (file name, MIME type, size in bytes, absolute path on this Mac, whether the file still exists on disk, sticker flag, direction, date) for one message or one chat. Returns no file contents. Provide messageId or chatId. Read-only.",
  inputSchema: {
    messageId: z.number().int().min(1).optional().describe("Message id from messages_read or messages_search."),
    chatId: z.number().int().min(1).optional().describe("Chat id: attachments of the whole chat, newest first."),
    mimeTypePrefix: z.string().max(100).optional().describe('Only attachments whose MIME type starts with this, e.g. "image/".'),
    limit: limitField,
  },
  annotations: { title: "List message attachments", ...READ },
  write: false,
  async handler(a, ctx) {
    if (a.messageId === undefined && a.chatId === undefined) throw new InvalidInputError("Provide messageId or chatId.");
    const list = await getBackend(ctx.config).getAttachments(a);
    return ok({ count: list.length, attachments: list });
  },
});

const ADDRESS = /^(\+?[\d\s().-]{5,}|[^\s@]+@[^\s@]+\.[^\s@]+)$/;

const send = defineTool({
  name: "messages_send",
  title: "Send a message",
  description:
    "Send an iMessage (or SMS if the service is SMS or fallback is configured) from this Mac. This sends a real message to a real person and cannot be undone. The model must show the draft (recipient, exact text, attachment) to the user first and get their explicit approval; call with confirmed=false to get a draft preview, and only call with confirmed=true after the user approved that exact draft. Recipient: `to` as a phone number (with country code), an email, or a contact name that matches exactly one contact with exactly one address; or `chatId` to reply in an existing chat (including groups). Optional attachmentPath: absolute path of an existing file.",
  inputSchema: {
    to: z.string().max(200).optional().describe("Phone number, email, or contact name. Not needed when chatId is given."),
    chatId: z.number().int().min(1).optional().describe("Existing chat id from messages_list_chats (required for group chats)."),
    text: z.string().max(20000).default("").describe("Message text. Empty only when an attachment is sent."),
    attachmentPath: z.string().max(1000).optional().describe("Absolute path of a file to send."),
    service: z.enum(["iMessage", "SMS"]).default("iMessage").describe("Service to use for a single recipient. SMS requires an iPhone with Text Message Forwarding."),
    confirmed: z.boolean().default(false).describe("Must be true to actually send; set it only after the user approved the exact draft."),
  },
  annotations: { title: "Send a message", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  write: true,
  enabledWhen: (config) => config.apps.messages.allowSend === true,
  async handler(a, ctx) {
    const b = getBackend(ctx.config);
    if (a.text === "" && !a.attachmentPath) throw new InvalidInputError("Provide text or attachmentPath.");
    if (a.attachmentPath) {
      let isFile = false;
      try { isFile = isAbsolute(a.attachmentPath) && statSync(a.attachmentPath).isFile(); } catch { /* handled below */ }
      if (!isFile) throw new InvalidInputError("attachmentPath must be the absolute path of an existing file.");
    }
    let address: string | undefined;
    let chatGuid: string | undefined;
    let recipient: string;
    if (a.chatId !== undefined) {
      const chat = await b.getChat(a.chatId);
      if (!chat) throw new NotFoundError(`No chat with id ${a.chatId}.`);
      chatGuid = chat.guid;
      recipient = `chat "${chat.name}"`;
    } else {
      if (!a.to) throw new InvalidInputError("Provide `to` or `chatId`.");
      const to = a.to.trim();
      if (ADDRESS.test(to)) {
        address = to.includes("@") ? to : to.replace(/[\s().-]/g, "");
        recipient = address;
      } else {
        const found = await b.findContacts(to);
        if (found.length === 0) throw new InvalidInputError(`No contact matches "${to}". Give a phone number or email.`);
        if (found.length > 1) throw new InvalidInputError(`Several contacts match "${to}": ${found.slice(0, 8).map((c) => c.name).join("; ")}. Be more specific or give a phone number or email.`);
        const c = found[0]!;
        if (c.addresses.length !== 1) throw new InvalidInputError(`${c.name} has several addresses (${c.addresses.join(", ")}). Pass the one to use in \`to\`.`);
        address = c.addresses[0]!.includes("@") ? c.addresses[0]! : c.addresses[0]!.replace(/[\s().-]/g, "");
        recipient = `${c.name} (${address})`;
      }
    }
    const draft = { recipient, text: a.text, attachmentPath: a.attachmentPath ?? null, service: chatGuid ? "chat default" : a.service };
    if (!a.confirmed) {
      return ok({ sent: false, needsConfirmation: true, draft }, `Nothing sent. Show this draft to the user and call again with confirmed=true once approved:\nTo: ${recipient}\n${a.text}`);
    }
    const smsFallback = (ctx.appConfig as { smsFallback?: boolean }).smsFallback === true;
    const res = await b.send({ address, chatGuid, text: a.text, attachmentPath: a.attachmentPath, service: a.service }, { smsFallback });
    const dry = typeof res === "object" && res !== null && (res as { dryRun?: boolean }).dryRun === true;
    return ok({ sent: !dry, dryRun: dry, draft, result: dry ? res : String(res ?? "") }, dry ? "Dry run: nothing was sent." : `Sent to ${recipient}.`);
  },
});


// ---- additions: tapbacks, groups, attachment export / view ----

const attachmentIdField = z.number().int().min(1).describe("Attachment id from messages_get_attachments.");

async function findAttachment(ctx: { config: AppConfig }, id: number) {
  const [info] = await getBackend(ctx.config).getAttachments({ attachmentId: id, limit: 1 });
  if (!info) throw new NotFoundError(`No attachment with id ${id}.`);
  return info;
}

const getTapbacks = defineTool({
  name: "messages_get_tapbacks",
  title: "Get tapbacks (reactions)",
  description:
    "Who reacted to which message and how: love, like, dislike, laugh, emphasize, question, or an emoji (recent macOS), sticker reactions included. Reactions that were later removed are cancelled out. Give messageId for one message, or chatId for the most recently reacted-to messages of a chat (each with its text, truncated). Read-only.",
  inputSchema: {
    messageId: z.number().int().min(1).optional().describe("Message id from messages_read or messages_search."),
    chatId: z.number().int().min(1).optional().describe("Chat id: the latest messages that received reactions."),
    limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of messages (1-100, default 20)."),
    textMax: textMaxField,
  },
  annotations: { title: "Get tapbacks (reactions)", ...READ },
  write: false,
  async handler(a, ctx) {
    if (a.messageId === undefined && a.chatId === undefined) throw new InvalidInputError("Provide messageId or chatId.");
    const b = getBackend(ctx.config);
    if (!b.getTapbacks) throw new InvalidInputError("This Messages backend does not support tapbacks.");
    const r = await b.getTapbacks(a);
    const text = r.items.map((it) => `${it.message ? `#${it.message.id} ${it.message.sender}: ${it.message.text ?? ""}` : it.targetGuid} <- ${it.tapbacks.map((t) => `${t.sender} ${t.emoji ?? t.kind}`).join(", ") || "(no reaction left)"}`).join("\n");
    return ok({ count: r.items.length, contactsResolved: r.contactsResolved, messages: r.items }, text || "No reactions found.");
  },
});

const listGroups = defineTool({
  name: "messages_list_group_chats",
  title: "List group chats",
  description:
    "List group conversations, most recently active first: group name, participants (contact names when available), participant count, first and last message dates, message count (tapbacks and system events excluded). Pass chatId to get the members of one group. Read-only.",
  inputSchema: {
    chatId: z.number().int().min(1).optional().describe("Only this chat (returns its members)."),
    limit: limitField,
    offset: z.number().int().min(0).max(100000).default(0).describe("Number of groups to skip, for pagination."),
    includeArchived: z.boolean().default(false).describe("Include archived groups."),
  },
  annotations: { title: "List group chats", ...READ },
  write: false,
  async handler(a, ctx) {
    const b = getBackend(ctx.config);
    if (!b.listGroupChats) throw new InvalidInputError("This Messages backend does not support group listing.");
    const r = await b.listGroupChats(a);
    if (a.chatId !== undefined && r.groups.length === 0) throw new NotFoundError(`Chat ${a.chatId} does not exist or is not a group.`);
    return ok({ count: r.groups.length, contactsResolved: r.contactsResolved, groups: r.groups },
      r.groups.map((g) => `#${g.id} ${g.name} | ${g.participantCount} members | ${g.messageCount} messages | ${g.firstMessageDate ?? "?"} -> ${g.lastMessageDate ?? "?"}`).join("\n") || "No group chats.");
  },
});

const exportAtt = defineTool({
  name: "messages_export_attachment",
  title: "Export a message attachment",
  description:
    "Copy one attachment file into the export folder (apps.messages.exportDir, otherwise a dedicated temp folder, mode 0700) under a plain file name, and return its path, size and MIME type. Only files inside ~/Library/Messages/Attachments can be exported; nothing is written anywhere else and existing files are never overwritten. format=jpeg (or maxDimension) converts images, HEIC included, to JPEG with macOS sips. Does not touch Messages. To look at an image, use messages_view_attachment instead.",
  inputSchema: {
    attachmentId: attachmentIdField,
    fileName: z.string().min(1).max(120).optional().describe("Optional plain file name (no directories). Default: attachment id plus original name."),
    format: z.enum(["original", "jpeg"]).default("original").describe('"jpeg" converts an image (e.g. HEIC) to JPEG; "original" copies the file as is.'),
    maxDimension: z.number().int().min(16).max(8192).optional().describe("Downscale images so the longest side is at most this many pixels (implies JPEG output)."),
    maxBytes: z.number().int().min(1).max(1_000_000_000).default(DEFAULT_MAX_BYTES).describe("Refuse files bigger than this many bytes (default 50 MiB)."),
  },
  // Creates a file in the export folder only; never modifies Messages data nor overwrites a file.
  annotations: { title: "Export a message attachment", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  write: true,
  async handler(a, ctx) {
    const info = await findAttachment(ctx, a.attachmentId);
    const exportDir = typeof ctx.appConfig.exportDir === "string" ? ctx.appConfig.exportDir : undefined;
    const res = await exportAttachment(info, { exportDir, fileName: a.fileName, format: a.format, maxDimension: a.maxDimension, maxBytes: a.maxBytes });
    return ok({ attachmentId: a.attachmentId, ...res }, `Exported to ${res.path} (${res.mimeType ?? "unknown type"}, ${res.bytes} bytes${res.width ? `, ${res.width}x${res.height}` : ""}).`);
  },
});

const viewAtt = defineTool({
  name: "messages_view_attachment",
  title: "View an image attachment",
  description:
    `Return an image attachment as an image you can see, re-encoded as JPEG with the longest side at most ${VIEW_MAX_DIMENSION} px and at most maxBytes bytes (HEIC supported through macOS sips). Only files inside ~/Library/Messages/Attachments; nothing is written to disk permanently. Images only: use messages_export_attachment for other files.`,
  inputSchema: {
    attachmentId: attachmentIdField,
    maxBytes: z.number().int().min(10_000).max(5_000_000).default(1_500_000).describe("Maximum size of the returned JPEG in bytes (default 1.5 MB, max 5 MB). Quality and size are lowered to fit."),
    maxDimension: z.number().int().min(64).max(VIEW_MAX_DIMENSION).default(VIEW_MAX_DIMENSION).describe(`Longest side in pixels (max ${VIEW_MAX_DIMENSION}).`),
  },
  annotations: { title: "View an image attachment", ...READ },
  write: false,
  async handler(a, ctx) {
    const info = await findAttachment(ctx, a.attachmentId);
    const v = await viewAttachment(info, { maxBytes: a.maxBytes, maxDimension: a.maxDimension });
    const meta = { attachmentId: a.attachmentId, mimeType: v.mimeType, bytes: v.bytes, width: v.width ?? null, height: v.height ?? null, attempts: v.attempts };
    return {
      content: [
        { type: "image" as const, data: v.base64, mimeType: v.mimeType },
        { type: "text" as const, text: `Attachment ${a.attachmentId}: JPEG ${v.width ?? "?"}x${v.height ?? "?"}, ${v.bytes} bytes.` },
      ],
      structuredContent: meta,
    };
  },
});

export const module: AppModule = {
  id: "messages",
  title: "Messages",
  tools: [listChats, getChat, readMessages, search, attachments, send, getTapbacks, listGroups, exportAtt, viewAtt],
  async status(config): Promise<ModuleStatus> {
    try {
      const s = await getBackend(config).status();
      const send = config.apps.messages.allowSend ? "Sending is enabled." : "Sending is disabled (set apps.messages.allowSend to enable messages_send).";
      return { app: "messages", available: s.available, permission: s.permission, detail: `${s.detail} ${send}`, ...(s.fix ? { fix: s.fix } : {}) };
    } catch (err) {
      return { app: "messages", available: false, permission: "unknown", detail: err instanceof Error ? err.message : "Backend error." };
    }
  },
};
module.tools.push(statusTool("messages", () => module));
