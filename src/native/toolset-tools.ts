// The three tools of the core that manage the rest: apple_status (one call for the state of every app), toolsets_list and
// toolsets_enable (load a toolset into the running server; the MCP SDK then sends notifications/tools/list_changed).
// Modelled on the dynamic tool discovery of github/github-mcp-server (https://github.com/github/github-mcp-server):
// list_available_toolsets, get_toolset_tools, enable_toolset.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "./config.js";
import { hiddenReason, registerNativeTools, registerToolDef, type NativeToolOptions } from "./adapter/tools.js";
import { fail, ok } from "./lib/result.js";
import { ALL_MODULES } from "./modules/index.js";
import { defineTool, type AppModule, type ToolDef } from "./modules/types.js";
import {
  TOOLSET_ALL, TOOLSET_DEFAULT, TOOLSET_IDS, TOOLSET_TOOLS, TOOL_SWITCH, describeToolset, toolsetOf,
} from "./toolsets.js";

/** Everything the three tools need. `loaded` is shared by every server a builder creates, so a toolset enabled during one request
 *  of a stateless HTTP server is still there for the next one (it lives as long as the process: it is never written to disk). */
export interface ToolsetRuntime {
  server: McpServer;
  config: AppConfig;
  /** The options the startup registration used (skip, transform, strictReadOnly): enabling a toolset registers its tools the same way. */
  options: NativeToolOptions;
  loaded: Set<string>;
}

/** Names the server serves under another name than the module's: `mail_mark_read` is the served `mail_set_seen`. */
const MODULE_NAME: Readonly<Record<string, string>> = { mail_mark_read: "mail_set_seen" };

const DEFS = new Map<string, { mod: AppModule; def: ToolDef }>();
for (const mod of ALL_MODULES) for (const def of mod.tools) DEFS.set(def.name, { mod, def });

export interface ToolFacts {
  name: string;
  toolset: string | undefined;
  /** True when the server can expose it under this config (app enabled, not hidden by read-only, switch on). */
  available: boolean;
  reason?: string;
}

/** Whether a tool can be exposed under `cfg`, and if not why. Says nothing about whether its toolset is loaded. */
export function toolFacts(name: string, cfg: AppConfig, options: Pick<NativeToolOptions, "strictReadOnly"> = {}): ToolFacts {
  const toolset = toolsetOf(name);
  const found = DEFS.get(MODULE_NAME[name] ?? name);
  if (!found) return { name, toolset, available: true }; // the tools of this file
  if (!cfg.apps[found.mod.id].enabled) return { name, toolset, available: false, reason: `app "${found.mod.id}" is switched off (--apps / --disable-apps / config)` };
  const why = hiddenReason(found.def, cfg, options);
  if (!why) return { name, toolset, available: true };
  const sw = TOOL_SWITCH[name];
  return { name, toolset, available: false, reason: cfg.readOnly && why.startsWith("write") ? why : sw ? `needs ${sw}` : why };
}

const TOOLSET_HINT = "Not persisted: after a restart only the startup selection (--toolsets, ICLOUD_MCP_TOOLSETS, config key toolsets) is loaded.";

function summary(rt: ToolsetRuntime) {
  return TOOLSET_IDS.map((id) => {
    const facts = (TOOLSET_TOOLS[id] ?? []).map((n) => toolFacts(n, rt.config, rt.options));
    return { name: id, description: describeToolset(id) ?? "", loaded: rt.loaded.has(id), tools: facts.filter((f) => f.available).length, defined: facts.length };
  });
}

export function toolsetToolDefs(rt: ToolsetRuntime): ToolDef[] {
  const status = defineTool({
    name: "apple_status",
    title: "Apple apps status",
    description:
      "One call for the state of every enabled Apple app on this Mac: available or not, which macOS permission it needs, and how to fix it. Read-only and passive: it never launches an app and never triggers a permission prompt. Use it first when a tool fails.",
    inputSchema: { apps: z.array(z.string()).max(16).optional().describe("Only these app ids, for example [\"notes\", \"photos\"]; default: every enabled app") },
    annotations: { title: "Apple apps status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const want = args.apps ? new Set(args.apps.map((a) => a.trim().toLowerCase())) : undefined;
      const mods = ALL_MODULES.filter((m) => ctx.config.apps[m.id].enabled && (!want || want.has(m.id)));
      const apps = await Promise.all(
        mods.map((m) =>
          m.status(ctx.config).catch((e: unknown) => ({ app: m.id, available: false, permission: "unknown" as const, detail: e instanceof Error ? e.message : "status failed" })),
        ),
      );
      const unknown = want ? [...want].filter((a) => !ALL_MODULES.some((m) => m.id === a)) : [];
      const lines = apps.map((s) => `${s.app}: ${s.available ? "available" : "unavailable"} (permission: ${s.permission}). ${s.detail}${"fix" in s && s.fix ? ` Fix: ${s.fix}` : ""}`);
      if (unknown.length) lines.push(`Unknown app id: ${unknown.join(", ")}`);
      return ok({ apps, ...(unknown.length ? { unknown_apps: unknown } : {}) }, lines.join("\n") || "No enabled app matches.");
    },
  });

  const list = defineTool({
    name: "toolsets_list",
    title: "List toolsets",
    description:
      "List the toolsets (groups of tools): name, one-line description, whether it is loaded, and how many tools it has under the current settings. Pass `toolset` to see the tools of one toolset, loaded or not, with the reason when a tool is unavailable (read-only mode, app switched off, opt-in switch missing). Load a toolset with toolsets_enable.",
    inputSchema: { toolset: z.string().max(40).optional().describe("A toolset name: list its tools") },
    annotations: { title: "List toolsets", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    async handler(args) {
      if (args.toolset !== undefined) {
        const id = args.toolset.trim().toLowerCase();
        if (!TOOLSET_IDS.includes(id)) return fail(`Unknown toolset "${args.toolset}". Valid toolsets: ${TOOLSET_IDS.join(", ")}`);
        const loaded = rt.loaded.has(id);
        const tools = (TOOLSET_TOOLS[id] ?? []).map((n) => {
          const f = toolFacts(n, rt.config, rt.options);
          return { name: n, available: f.available, ...(f.reason ? { reason: f.reason } : {}) };
        });
        const text = [`${id} (${loaded ? "loaded" : "not loaded"}): ${describeToolset(id)}`, ...tools.map((t) => `  ${t.name}${t.available ? "" : ` [unavailable: ${t.reason}]`}`)].join("\n");
        return ok({ name: id, description: describeToolset(id) ?? "", loaded, tools }, text);
      }
      const toolsets = summary(rt);
      const text = [
        `Loaded: ${[...rt.loaded].join(", ")}`,
        ...toolsets.map((t) => `${t.name}: ${t.loaded ? "loaded" : "not loaded"}, ${t.tools} tools. ${t.description}`),
        "Load one with toolsets_enable. A toolset starts loaded with --toolsets, ICLOUD_MCP_TOOLSETS or the config key toolsets.",
      ].join("\n");
      return ok({ loaded: [...rt.loaded], toolsets }, text);
    },
  });

  const enable = defineTool({
    name: "toolsets_enable",
    title: "Load a toolset",
    description:
      "Load one more toolset into this running server (see toolsets_list). Its tools are added to the tool list and the server sends notifications/tools/list_changed; if your client does not refresh its list, it must be restarted, or started with --toolsets. Loading never bypasses a switch: tools that stay absent (read-only mode, app switched off, --allow-* flag missing) are returned with the reason. It changes none of your data, and the loaded set is not persisted across restarts.",
    inputSchema: { toolset: z.string().min(1).max(40).describe("The toolset to load, for example \"photos-advanced\" or \"files\"") },
    annotations: { title: "Load a toolset", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    async handler(args) {
      const id = args.toolset.trim().toLowerCase();
      if (id === TOOLSET_ALL) return fail("`all` is a startup choice (--toolsets all): loading every toolset at once defeats the purpose. Name one toolset; see toolsets_list.");
      if (!TOOLSET_IDS.includes(id)) return fail(`Unknown toolset "${args.toolset}". Valid toolsets: ${TOOLSET_IDS.join(", ")}`);
      if (id === TOOLSET_DEFAULT) return ok({ toolset: id, already_loaded: true, added: [], absent: [], loaded: [...rt.loaded] }, "default is the core: it is always loaded.");
      const was = rt.loaded.has(id);
      let added: string[] = [];
      if (!was) {
        rt.loaded.add(id);
        try {
          added = registerNativeTools(rt.server, rt.config, { ...rt.options, toolsets: new Set([id]) });
        } catch (e) {
          rt.loaded.delete(id);
          return fail(`Could not load toolset ${id}: ${e instanceof Error ? e.message : "unknown error"}`);
        }
      }
      const absent = (TOOLSET_TOOLS[id] ?? []).map((n) => toolFacts(n, rt.config, rt.options)).filter((f) => !f.available).map((f) => ({ tool: f.name, reason: f.reason ?? "unavailable" }));
      const notified = !was && added.length > 0 && rt.server.isConnected();
      const text = [
        was ? `Toolset ${id} was already loaded.` : `Loaded toolset ${id}: ${added.length} tools added${added.length ? ` (${added.join(", ")})` : ""}.`,
        ...(absent.length ? [`Still absent: ${absent.map((a) => `${a.tool} (${a.reason})`).join("; ")}.`] : []),
        ...(notified ? ["The server sent notifications/tools/list_changed. If your tool list did not change, restart the client, or start the server with --toolsets " + id + "."] : []),
        TOOLSET_HINT,
      ].join("\n");
      return ok({ toolset: id, already_loaded: was, added, absent, list_changed_sent: notified, loaded: [...rt.loaded] }, text);
    },
  });

  return [status, list, enable] as ToolDef[];
}

/** Registers apple_status, toolsets_list and toolsets_enable on the runtime's server. Returns their names. */
export function registerToolsetTools(rt: ToolsetRuntime): string[] {
  const defs = toolsetToolDefs(rt);
  for (const d of defs) registerToolDef(rt.server, d, rt.config);
  return defs.map((d) => d.name);
}
