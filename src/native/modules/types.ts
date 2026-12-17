// THE CONTRACT every app module implements. See CONTRACT.md for the contributor guide.
import type { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "../config.js";

export type AppId = "messages" | "notes" | "reminders" | "calendar" | "contacts" | "photos" | "music" | "mail" | "files" | "safari" | "voicememos" | "shortcuts" | "books" | "podcasts" | "iwork" | "maps";

/** All four hints must always be set explicitly. */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolContext {
  config: AppConfig;
  /** The sub-config of the app that owns the tool (config.apps[id]). */
  appConfig: Record<string, unknown>;
  log(msg: string): void;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  /** snake_case, prefixed by the app id, e.g. messages_search */
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  outputSchema?: z.ZodRawShape;
  annotations: ToolAnnotations;
  /** true => not registered when config.readOnly is true */
  write: boolean;
  /** Optional extra gate (e.g. messages_send requires apps.messages.allowSend). Tool is not registered when it returns false. */
  enabledWhen?(config: AppConfig): boolean;
  handler(args: z.infer<z.ZodObject<S>>, ctx: ToolContext): Promise<CallToolResult>;
}

export interface ModuleStatus {
  app: AppId;
  available: boolean;
  permission: "granted" | "denied" | "unknown" | "not_required";
  detail: string;
  /** Human instruction (macOS setting or command) to fix a problem. */
  fix?: string;
}

export interface AppModule {
  id: AppId;
  title: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: ToolDef<any>[];
  /** Must NEVER launch the app nor trigger a permission prompt. Use file checks / passive probes only. */
  status(config: AppConfig): Promise<ModuleStatus>;
}

/** Helper to define a tool with inferred argument types. */
export function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> {
  return def;
}
