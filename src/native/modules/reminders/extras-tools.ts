// Read-only Reminders extras that EventKit cannot give: sub-tasks, hashtags, smart lists, sections, flags, attachments, sharing.
// Source: the Reminders Core Data stores (see store-db.ts). Ids returned here are EventKit ids: pass them to reminders_get.
import { z } from "zod";
import { ok } from "../../lib/result.js";
import { defineTool, type ToolContext, type ToolDef } from "../types.js";
import {
  describeStores,
  listByTag,
  listFlagged,
  listSections,
  listShared,
  listSmartLists,
  listSubtasks,
  listTags,
  listWithAttachments,
  openStores,
  smartListItems,
  type ExtraReminder,
  type Opened,
} from "./store-db.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const SOURCE_NOTE =
  "Read from the Reminders database (needs Full Disk Access); it can lag a few seconds behind the app. " +
  "Read-only: sub-tasks, tags and smart lists cannot be created or changed through any public Apple API, and this server never writes the database.";

const limitField = z.number().int().min(1).max(200).default(50).describe("Maximum results (1-200, default 50).");
const offsetField = z.number().int().min(0).max(100000).default(0).describe("Results to skip, for paging (default 0).");
const statusField = z.enum(["open", "completed", "all"]).default("open").describe("open (default), completed or all.");

function dbPathOf(ctx: ToolContext): string | undefined {
  const p = ctx.appConfig.dbPath;
  return typeof p === "string" && p ? p : undefined;
}

/** Open, run, close. Closing always happens, even when `fn` throws. */
function withStores<T>(ctx: ToolContext, fn: (o: Opened) => T): T {
  const o = openStores(dbPathOf(ctx));
  try {
    return fn(o);
  } finally {
    o.close();
  }
}

function line(r: ExtraReminder): string {
  return [
    `${r.completed ? "[x]" : "[ ]"} ${r.title || "(untitled)"}`,
    r.flagged ? "flagged" : "",
    r.listName ? `(${r.listName})` : "",
    r.due ? `due ${r.due}` : "",
    r.priority !== "none" ? `priority ${r.priority}` : "",
    `id=${r.id}`,
  ]
    .filter(Boolean)
    .join(" ");
}

function pageText(head: string, items: ExtraReminder[], hasMore: boolean, next: number): string {
  return [`${head}${hasMore ? ` (more: use offset=${next})` : ""}`, ...items.map(line)].join("\n");
}

export function buildExtrasTools(): ToolDef[] {
  const subtasks = defineTool({
    name: "reminders_list_subtasks",
    title: "List sub-tasks of a reminder",
    description:
      "List the sub-tasks (child reminders) of a reminder, given its id from reminders_list / reminders_get. Returns the parent and its children with their own ids. " +
      `${SOURCE_NOTE} Sub-tasks are not visible to reminders_list, which shows them as ordinary reminders; their \`parentId\` here links them.`,
    inputSchema: {
      id: z.string().min(1).max(256).describe("Parent reminder id (EventKit id or externalId)."),
      includeCompleted: z.boolean().default(true).describe("Include completed sub-tasks (default true)."),
    },
    annotations: { title: "List sub-tasks of a reminder", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = withStores(ctx, (o) => listSubtasks(o, a.id, a.includeCompleted));
      if (!r.found) return ok({ found: false, subtasks: [], note: r.note }, r.note);
      const text = [`${r.subtasks.length} sub-task(s) of: ${r.parent ? line(r.parent) : a.id}`, ...r.subtasks.map(line)].join("\n");
      return ok({ found: true, parent: r.parent, count: r.subtasks.length, subtasks: r.subtasks }, text);
    },
  });

  const tags = defineTool({
    name: "reminders_list_tags",
    title: "List reminder tags",
    description: `List the tags (#hashtags) used on reminders, with how many reminders carry each (total and still open). ${SOURCE_NOTE}`,
    inputSchema: {},
    annotations: { title: "List reminder tags", ...READ },
    write: false,
    async handler(_a, ctx) {
      const r = withStores(ctx, (o) => listTags(o));
      const text = r.available ? (r.tags.length ? r.tags.map((t) => `#${t.name}: ${t.reminders} reminder(s), ${t.open} open`).join("\n") : "No tags in use.") : r.note;
      return ok({ ...r, count: r.tags.length }, text);
    },
  });

  const byTag = defineTool({
    name: "reminders_list_by_tag",
    title: "List reminders with a tag",
    description: `List the reminders carrying a tag (#hashtag, case-insensitive, with or without the #). Ids work with reminders_get. ${SOURCE_NOTE}`,
    inputSchema: {
      tag: z.string().min(1).max(200).describe("Tag name, e.g. work or #work."),
      status: statusField,
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List reminders with a tag", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = withStores(ctx, (o) => listByTag(o, a.tag, a.status, a.limit, a.offset));
      if (!r.available) return ok({ available: false, reminders: [], note: "Hashtag tables not found in this Reminders database." }, "Tags are not available in this Reminders database.");
      return ok(
        { reminders: r.items, total: r.total, count: r.items.length, offset: r.offset, hasMore: r.hasMore },
        pageText(`${r.items.length} of ${r.total} reminders tagged #${a.tag.replace(/^#/, "")}`, r.items, r.hasMore, r.offset + r.items.length),
      );
    },
  });

  const smartLists = defineTool({
    name: "reminders_list_smart_lists",
    title: "List smart lists",
    description:
      "List the Reminders smart lists (Today, Scheduled, Flagged, All, Completed and custom filtered lists) with readable criteria and whether reminders_get_smart_list_items can evaluate them. " +
      `Custom filters use a private format and are shown only when readable. ${SOURCE_NOTE}`,
    inputSchema: {},
    annotations: { title: "List smart lists", ...READ },
    write: false,
    async handler(_a, ctx) {
      const r = withStores(ctx, (o) => listSmartLists(o));
      const text = r.available
        ? r.smartLists.map((l) => `- ${l.name}${l.builtIn ? ` [${l.builtIn}]` : ""}: ${l.criteria}${l.evaluable ? "" : " (not evaluable)"} id=${l.id}`).join("\n") || "No smart lists."
        : r.note;
      return ok({ ...r, count: r.smartLists.length }, text);
    },
  });

  const smartItems = defineTool({
    name: "reminders_get_smart_list_items",
    title: "Get the reminders of a smart list",
    description:
      "Reminders matching a smart list, by id or name from reminders_list_smart_lists. Only built-in smart lists (today, scheduled, flagged, all, completed) are evaluated; " +
      `custom smart lists are reported as not evaluable because their filter format is private and a guess would be wrong. 'Today' includes overdue reminders. ${SOURCE_NOTE}`,
    inputSchema: {
      smartList: z.string().min(1).max(200).describe("Smart list id or name (or built-in kind such as today)."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "Get the reminders of a smart list", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = withStores(ctx, (o) => smartListItems(o, a.smartList, a.limit, a.offset));
      if (!r.page) return ok({ evaluated: false, ...(r.list ? { smartList: r.list } : {}), reminders: [], note: r.note }, r.note);
      const p = r.page;
      return ok(
        { evaluated: true, smartList: r.list, reminders: p.items, total: p.total, count: p.items.length, offset: p.offset, hasMore: p.hasMore },
        pageText(`${p.items.length} of ${p.total} reminders in "${r.list?.name}"`, p.items, p.hasMore, p.offset + p.items.length),
      );
    },
  });

  const flagged = defineTool({
    name: "reminders_list_flagged",
    title: "List flagged reminders",
    description: `List the reminders marked with a flag. Ids work with reminders_get. ${SOURCE_NOTE}`,
    inputSchema: { status: statusField, limit: limitField, offset: offsetField },
    annotations: { title: "List flagged reminders", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = withStores(ctx, (o) => listFlagged(o, a.status, a.limit, a.offset));
      if (!r.available) return ok({ available: false, reminders: [], note: "No flag column in this Reminders database." }, "Flags are not available in this Reminders database.");
      return ok(
        { reminders: r.items, total: r.total, count: r.items.length, offset: r.offset, hasMore: r.hasMore },
        pageText(`${r.items.length} of ${r.total} flagged reminders`, r.items, r.hasMore, r.offset + r.items.length),
      );
    },
  });

  const sections = defineTool({
    name: "reminders_list_sections",
    title: "List list sections",
    description: `List the sections defined inside Reminders lists (name and parent list). Which reminder belongs to which section is stored in an opaque blob and is not decoded. ${SOURCE_NOTE}`,
    inputSchema: {},
    annotations: { title: "List list sections", ...READ },
    write: false,
    async handler(_a, ctx) {
      const r = withStores(ctx, (o) => listSections(o));
      const text = r.available ? r.sections.map((s) => `- ${s.name}${s.listName ? ` (${s.listName})` : ""}`).join("\n") || "No sections." : "Sections are not available in this Reminders database.";
      return ok({ ...r, count: r.sections.length }, text);
    },
  });

  const attachments = defineTool({
    name: "reminders_list_with_attachments",
    title: "List reminders with attachments",
    description: `List the reminders that have attachments (URLs, files, images, audio): kind, URL or file name. File contents are not read. ${SOURCE_NOTE}`,
    inputSchema: { limit: limitField, offset: offsetField },
    annotations: { title: "List reminders with attachments", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = withStores(ctx, (o) => listWithAttachments(o, a.limit, a.offset));
      if (!r.available) return ok({ available: false, reminders: [], note: "No attachment tables found." }, "Attachments are not available in this Reminders database.");
      const lines = r.items.map((x) => `${line(x)}\n    ${x.attachments.map((t) => `${t.kind}${t.url ? ` ${t.url}` : ""}${t.fileName ? ` ${t.fileName}` : ""}`).join("; ")}`);
      const head = `${r.items.length} of ${r.total} reminders with attachments${r.hasMore ? ` (more: use offset=${r.offset + r.items.length})` : ""}`;
      return ok({ reminders: r.items, total: r.total, count: r.items.length, offset: r.offset, hasMore: r.hasMore }, [head, ...lines].join("\n"));
    },
  });

  const shared = defineTool({
    name: "reminders_list_shared",
    title: "List shared lists and assigned reminders",
    description: `List the shared Reminders lists (name, owner) and the reminders assigned to someone, when the database exposes them. Best effort: the assignment layout could not be confirmed against real assignments. ${SOURCE_NOTE}`,
    inputSchema: { limit: limitField, offset: offsetField },
    annotations: { title: "List shared lists and assigned reminders", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = withStores(ctx, (o) => listShared(o, a.limit, a.offset));
      const text = [
        `${r.lists.length} shared list(s)${r.lists.length ? ": " + r.lists.map((l) => l.name).join(", ") : ""}`,
        `${r.assigned.total} assigned reminder(s)`,
        ...r.assigned.items.map((x) => `${line(x)}${x.assignee ? ` -> ${x.assignee}` : ""}`),
      ].join("\n");
      return ok({ sharedLists: r.lists, assigned: r.assigned.items, assignedTotal: r.assigned.total, hasMore: r.assigned.hasMore, notes: r.notes }, text);
    },
  });

  const stores = defineTool({
    name: "reminders_database_info",
    title: "Reminders database info",
    description: `Count the Reminders stores (one per account) found on this Mac and the reminders in each. Useful to check that the extras tools can read the database. ${SOURCE_NOTE}`,
    inputSchema: {},
    annotations: { title: "Reminders database info", ...READ },
    write: false,
    async handler(_a, ctx) {
      const r = withStores(ctx, (o) => describeStores(o));
      return ok({ stores: r, count: r.length }, r.map((s) => `${s.store}: ${s.reminders} reminders (${s.file})`).join("\n") || "No store found.");
    },
  });

  return [subtasks, tags, byTag, smartLists, smartItems, flagged, sections, attachments, shared, stores] as ToolDef[];
}
