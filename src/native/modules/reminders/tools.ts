// Tool definitions for the Reminders module. Handlers only talk to a RemindersBackend.
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InvalidInputError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { defineTool, type ToolContext, type ToolDef } from "../types.js";
import { isDryRun, type CreateInput, type Reminder, type RemindersBackend, type UpdateInput } from "./backend.js";
import { dateTimeString, dueString, idSchema, prioritySchema, recurrenceSchema, urlSchema } from "./schemas.js";

export type BackendResolver = (ctx: ToolContext) => RemindersBackend;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const MAX_TEXT_FIELD = 20000;

export function describeReminder(r: Reminder): string {
  const bits = [
    `${r.completed ? "[x]" : "[ ]"} ${r.title}`,
    r.listName ? `(${r.listName})` : "",
    r.due ? `due ${r.due}` : "",
    r.priority && r.priority !== "none" ? `priority ${r.priority}` : "",
    r.recurrence ? `repeats ${r.recurrence.interval > 1 ? `every ${r.recurrence.interval} ` : ""}${r.recurrence.frequency}` : "",
    `id=${r.id}`,
  ];
  return bits.filter(Boolean).join(" ");
}

function dry(data: object): CallToolResult {
  return ok({ ...data });
}

export function buildTools(resolve: BackendResolver): ToolDef[] {
  const listLists = defineTool({
    name: "reminders_list_lists",
    title: "List reminder lists",
    description: "List the Reminders lists (name, id, color, whether it is the default list and whether it accepts changes). Use the name or id as `list` in other reminders tools.",
    inputSchema: {},
    annotations: { title: "List reminder lists", ...READ },
    write: false,
    async handler(_a, ctx) {
      const r = await resolve(ctx).listLists();
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, r.lists.map((l) => `${l.isDefault ? "* " : "- "}${l.name} (id=${l.id})`).join("\n") || "No lists.");
    },
  });

  const list = defineTool({
    name: "reminders_list",
    title: "List reminders",
    description:
      "List reminders with filters. Returns id, externalId, listId/listName, title, notes, completed, due (YYYY-MM-DD for all-day or ISO 8601 date-time with UTC offset), priority (none|low|medium|high), url, alarms, recurrence. " +
      "By default only open (not completed) reminders. Reminders without a due date are sorted last. `limit` defaults to 50 (max 200); page with `offset`.",
    inputSchema: {
      list: z.string().max(200).optional().describe("Only this list: name (case-insensitive) or id."),
      status: z.enum(["open", "completed", "all"]).default("open").describe("open (default), completed, or all."),
      dueFrom: dueString("Only reminders due on or after this moment").optional(),
      dueTo: dueString("Only reminders due on or before this moment (a bare date includes that whole day)").optional(),
      text: z.string().max(200).optional().describe("Case-insensitive text to find in the title or notes."),
      priority: prioritySchema.optional().describe("Only this priority."),
      sort: z.enum(["due", "priority", "title", "created"]).default("due").describe("Sort key."),
      order: z.enum(["asc", "desc"]).default("asc").describe("Sort direction."),
      limit: z.number().int().min(1).max(200).default(50).describe("Maximum reminders returned (default 50, max 200)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Number of matching reminders to skip, for paging."),
    },
    annotations: { title: "List reminders", ...READ },
    write: false,
    async handler(a, ctx) {
      if (a.dueFrom && a.dueTo && Date.parse(a.dueFrom) > Date.parse(a.dueTo)) throw new InvalidInputError("dueFrom is after dueTo");
      const r = await resolve(ctx).list(a);
      if (isDryRun(r)) return dry(r);
      const head = `${r.count} of ${r.total} reminders${r.hasMore ? ` (more: use offset=${r.offset + r.count})` : ""}`;
      return ok({ ...r }, [head, ...r.reminders.map(describeReminder)].join("\n"));
    },
  });

  const get = defineTool({
    name: "reminders_get",
    title: "Get a reminder",
    description: "Get one reminder by id, with all its fields.",
    inputSchema: { id: idSchema },
    annotations: { title: "Get a reminder", ...READ },
    write: false,
    async handler(a, ctx) {
      const r = await resolve(ctx).get(a.id);
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, describeReminder(r.reminder) + (r.reminder.notes ? `\nNotes: ${r.reminder.notes}` : ""));
    },
  });

  const create = defineTool({
    name: "reminders_create",
    title: "Create a reminder",
    description:
      "Create a reminder. `due` is YYYY-MM-DD (all day) or an ISO 8601 date-time with UTC offset. `alarm` is an absolute date-time; `alarmMinutesBefore` is relative to a due date. " +
      "`recurrence` needs a due date. Defaults to the default list. Returns the created reminder.",
    inputSchema: {
      title: z.string().trim().min(1).max(500).describe("Reminder title."),
      notes: z.string().max(MAX_TEXT_FIELD).optional().describe("Free-text notes."),
      list: z.string().max(200).optional().describe("List name or id (default list when omitted)."),
      due: dueString("Due date").optional(),
      alarm: dateTimeString("Alarm time").optional(),
      alarmMinutesBefore: z.number().int().min(0).max(40320).optional().describe("Alert this many minutes before the due date-time (needs `due`)."),
      priority: prioritySchema.optional().describe("Priority (default none)."),
      url: urlSchema.optional().describe("A URL attached to the reminder."),
      recurrence: recurrenceSchema.optional().describe("Simple repeat rule. Needs `due`."),
    },
    annotations: { title: "Create a reminder", ...WRITE },
    write: true,
    async handler(a, ctx) {
      if (a.recurrence && !a.due) throw new InvalidInputError("recurrence needs a due date");
      if (a.alarmMinutesBefore !== undefined && !a.due) throw new InvalidInputError("alarmMinutesBefore needs a due date");
      const r = await resolve(ctx).create(a as CreateInput);
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, `Created: ${describeReminder(r.reminder)}`);
    },
  });

  const update = defineTool({
    name: "reminders_update",
    title: "Update a reminder",
    description:
      "Change fields of a reminder. Omit a field to keep it; pass null to clear notes, due, alarm, url or recurrence. " +
      "Giving `alarm` or `alarmMinutesBefore` replaces all alarms (null for both clears them). To mark done use reminders_complete.",
    inputSchema: {
      id: idSchema,
      title: z.string().trim().min(1).max(500).optional().describe("New title."),
      notes: z.string().max(MAX_TEXT_FIELD).nullable().optional().describe("New notes, or null to clear."),
      list: z.string().max(200).optional().describe("Move to this list (name or id)."),
      due: dueString("New due date").nullable().optional(),
      alarm: dateTimeString("Alarm time").nullable().optional(),
      alarmMinutesBefore: z.number().int().min(0).max(40320).nullable().optional().describe("Alert N minutes before due, or null."),
      priority: prioritySchema.optional().describe("New priority."),
      url: urlSchema.nullable().optional().describe("New URL, or null to clear."),
      recurrence: recurrenceSchema.nullable().optional().describe("New repeat rule, or null to stop repeating."),
    },
    annotations: { title: "Update a reminder", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(a, ctx) {
      const { id, ...patch } = a;
      const defined = Object.entries(patch).filter(([, v]) => v !== undefined);
      if (defined.length === 0) throw new InvalidInputError("Nothing to update: give at least one field besides id");
      const r = await resolve(ctx).update(id, Object.fromEntries(defined) as UpdateInput);
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, `Updated: ${describeReminder(r.reminder)}`);
    },
  });

  const complete = defineTool({
    name: "reminders_complete",
    title: "Complete a reminder",
    description: "Mark a reminder completed (or open again with completed=false). Idempotent: completing an already completed reminder changes nothing and reports changed=false.",
    inputSchema: {
      id: idSchema,
      completed: z.boolean().default(true).describe("true (default) to complete, false to reopen."),
    },
    annotations: { title: "Complete a reminder", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(a, ctx) {
      const r = await resolve(ctx).complete(a.id, a.completed);
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, `${r.changed ? "Updated" : "Already in that state"}: ${describeReminder(r.reminder)}`);
    },
  });

  const del = defineTool({
    name: "reminders_delete",
    title: "Delete a reminder",
    description: "Permanently delete a reminder. This cannot be undone from here; prefer reminders_complete unless the user asked to delete.",
    inputSchema: { id: idSchema },
    annotations: { title: "Delete a reminder", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(a, ctx) {
      const r = await resolve(ctx).delete(a.id);
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, `Deleted "${r.title}" (id=${r.id}).`);
    },
  });

  const createList = defineTool({
    name: "reminders_create_list",
    title: "Create a reminder list",
    description: "Create a new Reminders list in the default account. Returns the list with its id.",
    inputSchema: {
      name: z.string().trim().min(1).max(200).describe("List name."),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Optional color as #RRGGBB."),
    },
    annotations: { title: "Create a reminder list", ...WRITE },
    write: true,
    async handler(a, ctx) {
      const r = await resolve(ctx).createList(a.name, a.color);
      if (isDryRun(r)) return dry(r);
      return ok({ ...r }, `Created list "${r.list.name}" (id=${r.list.id}).`);
    },
  });

  return [listLists, list, get, create, update, complete, del, createList] as ToolDef[];
}
