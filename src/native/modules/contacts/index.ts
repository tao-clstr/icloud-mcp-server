// Contacts module: Contacts.framework through a pluggable backend (`apps.contacts.backend`, default "native").
// Notes are not readable or writable: Apple gates them behind the restricted com.apple.developer.contacts.notes entitlement,
// so `contacts_get` reports `notesAvailable: false`. There is no delete tool.
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { InvalidInputError } from "../../lib/errors.js";
import { resolveHelperPath } from "../../lib/helper.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus } from "../types.js";
import type { Contact, ContactInput, ContactsBackend } from "./backend.js";
import { createNativeBackend, PERMISSION_FIX } from "./native.js";
import { normalizePhone } from "./phone.js";
import { PHOTO_DEFAULT_DIMENSION, PHOTO_MAX_DIMENSION } from "./photo.js";

let cached: { name: string; backend: ContactsBackend } | undefined;

/** Pick the backend named by apps.contacts.backend (default "native"). Only "native" exists today. */
export function getBackend(appConfig: Record<string, unknown> = {}): ContactsBackend {
  const name = typeof appConfig.backend === "string" ? appConfig.backend : "native";
  if (name !== "native") throw new InvalidInputError(`Unknown contacts backend "${name}". Available: native.`);
  if (!cached || cached.name !== name) cached = { name, backend: createNativeBackend() };
  return cached.backend;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const limitSchema = z.number().int().min(1).max(100).default(25).describe("Maximum number of results (default 25, max 100).");

const labeled = z.object({
  label: z.string().max(60).optional().describe('Label such as "mobile", "home", "work", "other", "main", "iPhone", or any custom text.'),
  value: z.string().min(1).max(500),
});
const address = z.object({
  label: z.string().max(60).optional(),
  street: z.string().max(300).optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(100).optional(),
  postalCode: z.string().max(30).optional(),
  country: z.string().max(100).optional(),
  isoCountryCode: z.string().max(2).optional().describe("Two-letter country code, e.g. us."),
});
const social = z.object({
  service: z.string().min(1).max(60).describe('For example "Twitter", "LinkedIn", "Mastodon".'),
  username: z.string().min(1).max(200),
  url: z.string().max(500).optional(),
});

const writableFields = {
  givenName: z.string().max(200).optional().describe("First name."),
  familyName: z.string().max(200).optional().describe("Last name."),
  middleName: z.string().max(200).optional(),
  namePrefix: z.string().max(50).optional(),
  nameSuffix: z.string().max(50).optional(),
  nickname: z.string().max(200).optional(),
  org: z.string().max(300).optional().describe("Company / organization."),
  department: z.string().max(300).optional(),
  jobTitle: z.string().max(300).optional(),
  phones: z.array(labeled).max(20).optional().describe("Phone numbers with optional labels."),
  emails: z.array(labeled).max(20).optional().describe("Email addresses with optional labels."),
  addresses: z.array(address).max(10).optional().describe("Postal addresses."),
  urls: z.array(labeled).max(20).optional().describe("Web URLs with optional labels."),
  socialProfiles: z.array(social).max(20).optional(),
  birthday: z.string().max(10).optional().describe('ISO date "YYYY-MM-DD", or "--MM-DD" when the year is unknown.'),
};

type WritableArgs = {
  [K in keyof typeof writableFields]?: z.infer<(typeof writableFields)[K]>;
};

function toInput(a: WritableArgs): ContactInput {
  const { phones, emails, addresses, ...rest } = a;
  const out: ContactInput = { ...rest };
  if (phones) out.phoneEntries = phones;
  if (emails) out.emailEntries = emails;
  if (addresses) out.addressEntries = addresses;
  return out;
}

function line(c: Contact): string {
  const bits = [c.fullName, c.org ? `(${c.org})` : "", ...(c.phones ?? []), ...(c.emails ?? [])].filter(Boolean);
  const where = c.container ? ` [${c.container.name}]` : "";
  return `- ${bits.join(" ")}${where} id=${c.id}`;
}

function asData(d: unknown): Record<string, unknown> {
  return d as Record<string, unknown>;
}

export const module: AppModule = {
  id: "contacts",
  title: "Contacts",
  tools: [],
  async status(config: AppConfig): Promise<ModuleStatus> {
    const appConfig = config.apps.contacts as unknown as Record<string, unknown>;
    const backendName = typeof appConfig.backend === "string" ? appConfig.backend : "native";
    if (backendName !== "native") {
      return { app: "contacts", available: false, permission: "unknown", detail: `Unknown contacts backend "${backendName}".`, fix: 'Set apps.contacts.backend to "native".' };
    }
    if (process.env.APPLE_MCP_DRY_RUN !== "1" && !resolveHelperPath()) {
      return { app: "contacts", available: false, permission: "unknown", detail: "The Swift helper binary was not found.", fix: "npm run build:helper" };
    }
    try {
      const a = await getBackend(appConfig).authStatus();
      const s = (a as { status?: string }).status;
      if (s === undefined) return { app: "contacts", available: true, permission: "unknown", detail: "Dry run: authorization not checked." };
      if (s === "authorized" || s === "limited") {
        return { app: "contacts", available: true, permission: "granted", detail: s === "limited" ? "Contacts access granted (limited)." : "Contacts access granted." };
      }
      if (s === "notDetermined") {
        return { app: "contacts", available: true, permission: "unknown", detail: "Contacts access has not been requested yet.", fix: PERMISSION_FIX };
      }
      return { app: "contacts", available: false, permission: "denied", detail: `Contacts access is ${s}.`, fix: PERMISSION_FIX };
    } catch (err) {
      return { app: "contacts", available: false, permission: "unknown", detail: `Helper error: ${err instanceof Error ? err.message : String(err)}`, fix: "npm run build:helper" };
    }
  },
};

module.tools.push(
  statusTool("contacts", () => module),

  defineTool({
    name: "contacts_search",
    title: "Search contacts",
    description:
      "Search the macOS Contacts address book (all accounts). Give `query` to match across name, email, phone and organization, " +
      "or any of name / email / phone / organization (combined with AND). Phone numbers are normalised, so any formatting works " +
      "(\"555-0100\" matches \"+1 (555) 0100\"; at least 4 digits). Returns names, organization, all phone numbers and emails with labels, " +
      "and the account (`container`) of each record. The same person stored in several accounts is returned once per account. " +
      "Use contacts_get with an id for addresses, URLs, birthday and the rest. Default limit 25, max 100; `total`/`truncated` say if more exist.",
    inputSchema: {
      query: z.string().max(200).optional().describe("Free text matched against name, email, phone and organization."),
      name: z.string().max(200).optional().describe("Part of a first, last or full name (accent and case insensitive)."),
      email: z.string().max(200).optional().describe("Full or partial email address."),
      phone: z.string().max(60).optional().describe("Phone number in any format."),
      organization: z.string().max(200).optional().describe("Company name or part of it."),
      limit: limitSchema,
    },
    annotations: { title: "Search contacts", ...READ },
    write: false,
    async handler(args, ctx) {
      const { limit, ...criteria } = args;
      if (![criteria.query, criteria.name, criteria.email, criteria.phone, criteria.organization].some((v) => v && v.trim())) {
        throw new InvalidInputError("Provide at least one of query, name, email, phone, organization.");
      }
      if (criteria.phone !== undefined && normalizePhone(criteria.phone).replace(/\D/g, "").length < 4) {
        throw new InvalidInputError("phone needs at least 4 digits.");
      }
      const r = await getBackend(ctx.appConfig).search(criteria, limit);
      const text = Array.isArray(r.contacts)
        ? `${r.count} of ${r.total} contact(s)${r.truncated ? " (truncated, raise limit or refine)" : ""}\n${r.contacts.map(line).join("\n")}`
        : undefined;
      return ok(asData(r), text);
    },
  }),

  defineTool({
    name: "contacts_get",
    title: "Get a contact",
    description:
      "Get one contact by id (from contacts_search or group listings): names, organization, job title, phones and emails with labels, " +
      "postal addresses, URLs, social profiles, birthday (YYYY-MM-DD, or --MM-DD without year), photo indicator (`hasPhoto`) and account. " +
      "The note field is not readable (Apple restricts it behind a special entitlement): `notesAvailable` is always false.",
    inputSchema: { id: z.string().min(1).max(200).describe("Contact identifier.") },
    annotations: { title: "Get a contact", ...READ },
    write: false,
    async handler(args, ctx) {
      const c = await getBackend(ctx.appConfig).get(args.id);
      return ok(asData(c));
    },
  }),

  defineTool({
    name: "contacts_list_groups",
    title: "List contact groups",
    description: "List contact groups (all accounts) with id, name, member count and account. Use the id with contacts_list_group_members or contacts_add_to_group.",
    inputSchema: {},
    annotations: { title: "List contact groups", ...READ },
    write: false,
    async handler(_args, ctx) {
      const r = await getBackend(ctx.appConfig).listGroups();
      return ok(asData(r), Array.isArray(r.groups) ? r.groups.map((g) => `- ${g.name} (${g.memberCount}) id=${g.id}${g.container ? ` [${g.container.name}]` : ""}`).join("\n") || "No groups." : undefined);
    },
  }),

  defineTool({
    name: "contacts_list_group_members",
    title: "List group members",
    description: "List the contacts in a group (names, phones, emails, account). Default limit 25, max 100; `total`/`truncated` say if more exist.",
    inputSchema: { groupId: z.string().min(1).max(200).describe("Group id from contacts_list_groups."), limit: limitSchema },
    annotations: { title: "List group members", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = await getBackend(ctx.appConfig).groupMembers(args.groupId, args.limit);
      return ok(asData(r), Array.isArray(r.contacts) ? `${r.group.name}: ${r.count} of ${r.total}\n${r.contacts.map(line).join("\n")}` : undefined);
    },
  }),

  defineTool({
    name: "contacts_create",
    title: "Create a contact",
    description:
      "Create a new contact in the default account (or `containerId`). Needs at least a given name, family name, nickname or org. " +
      "Does not check for duplicates: search first. Notes cannot be set. Returns the created contact with its id.",
    inputSchema: { ...writableFields, containerId: z.string().max(200).optional().describe("Account id (from a contact's `container.id`); default account when omitted.") },
    annotations: { title: "Create a contact", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const { containerId, ...rest } = args;
      const input = toInput(rest);
      if (containerId) input.containerId = containerId;
      const c = await getBackend(ctx.appConfig).create(input);
      return ok(asData(c), Array.isArray((c as Contact).phones) ? `Created ${line(c)}` : undefined);
    },
  }),

  defineTool({
    name: "contacts_update",
    title: "Update a contact",
    description:
      "Update an existing contact by id. Omitted fields are unchanged; an empty string clears a text field; a list (phones, emails, addresses, urls, socialProfiles) " +
      "REPLACES the stored list, so read the contact first and send the full list you want. Applying the same update twice gives the same result. " +
      "Notes cannot be set. Returns the updated contact.",
    inputSchema: { id: z.string().min(1).max(200).describe("Contact identifier."), ...writableFields },
    annotations: { title: "Update a contact", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const { id, ...rest } = args;
      const c = await getBackend(ctx.appConfig).update(id, toInput(rest));
      return ok(asData(c), Array.isArray((c as Contact).phones) ? `Updated ${line(c)}` : undefined);
    },
  }),

  defineTool({
    name: "contacts_add_to_group",
    title: "Add a contact to a group",
    description:
      "Add a contact to a group. The contact and the group must belong to the same account. Adding an existing member is a no-op (`alreadyMember: true`). " +
      "Contacts are never removed from groups or deleted by this server.",
    inputSchema: {
      contactId: z.string().min(1).max(200).describe("Contact identifier."),
      groupId: z.string().min(1).max(200).describe("Group id from contacts_list_groups."),
    },
    annotations: { title: "Add a contact to a group", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const r = await getBackend(ctx.appConfig).addToGroup(args.contactId, args.groupId);
      return ok(asData(r));
    },
  }),

  defineTool({
    name: "contacts_get_photo",
    title: "Get a contact photo",
    description:
      "Look at the photo of one contact (id from contacts_search or contacts_get, `hasPhoto` tells if there is one): returns it as a JPEG image block, " +
      "recompressed and resized (default 512 px on the longest side, max 1024). By default the contact's thumbnail is used; `full: true` asks for the full-size picture. " +
      "A contact without photo gives a not_found error. Read-only: the image is held in a private temporary folder that is deleted before returning, nothing is kept on disk.",
    inputSchema: {
      id: z.string().min(1).max(200).describe("Contact identifier."),
      maxDimension: z.number().int().min(16).max(PHOTO_MAX_DIMENSION).default(PHOTO_DEFAULT_DIMENSION).describe("Longest side in pixels (default 512, max 1024)."),
      quality: z.number().min(0.1).max(1).default(0.85).describe("JPEG quality (default 0.85)."),
      full: z.boolean().default(false).describe("Use the full-size picture instead of the thumbnail."),
    },
    annotations: { title: "Get a contact photo", ...READ },
    write: false,
    async handler(args, ctx) {
      const p = await getBackend(ctx.appConfig).getPhoto(args.id, { maxDimension: args.maxDimension, quality: args.quality, full: args.full });
      const { data, ...meta } = p;
      if (typeof data !== "string") return ok(asData(p));
      return {
        content: [
          { type: "text" as const, text: `Photo of contact ${p.id}: ${p.width}x${p.height} JPEG, ${p.bytes} bytes (${p.source}).` },
          { type: "image" as const, data, mimeType: "image/jpeg" },
        ],
        // Structured content carries no image bytes.
        structuredContent: meta as Record<string, unknown>,
      };
    },
  }),

  defineTool({
    name: "contacts_set_photo",
    title: "Set a contact photo",
    description:
      "Replace the photo of one contact with an existing image file (absolute path; jpg, jpeg, png, heic, heif, tif, tiff, gif, bmp or webp; at most 25 MiB). " +
      "The image is converted to a JPEG of at most 1024 px before it is stored; the source file is only read, never changed or deleted. " +
      "Applying the same file twice gives the same result. The previous photo is overwritten (there is no undo here).",
    inputSchema: {
      id: z.string().min(1).max(200).describe("Contact identifier."),
      path: z.string().min(1).max(1000).describe("Absolute path of an existing image file."),
    },
    annotations: { title: "Set a contact photo", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const r = await getBackend(ctx.appConfig).setPhoto(args.id, args.path);
      return ok(asData(r), "Photo updated.");
    },
  }),
);
