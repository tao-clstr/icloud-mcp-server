// Shared factory for the `<app>_status` tool present in every module. Module authors keep it and add their own tools.
import { z } from "zod";
import { ok } from "../lib/result.js";
import type { AppId, AppModule, ToolDef } from "./types.js";

export function statusTool(id: AppId, getModule: () => AppModule): ToolDef {
  return {
    name: `${id}_status`,
    title: `${id[0]!.toUpperCase()}${id.slice(1)} status`,
    description: `Report whether the ${id} integration is available and which macOS permission it needs. Read-only; never launches the app or triggers a permission prompt.`,
    inputSchema: {},
    outputSchema: {
      app: z.string(),
      available: z.boolean(),
      permission: z.enum(["granted", "denied", "unknown", "not_required"]),
      detail: z.string(),
      fix: z.string().optional(),
    },
    annotations: { title: `${id} status`, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    async handler(_args, ctx) {
      const s = await getModule().status(ctx.config);
      return ok({ ...s }, `${s.app}: ${s.available ? "available" : "unavailable"} (permission: ${s.permission}). ${s.detail}${s.fix ? ` Fix: ${s.fix}` : ""}`);
    },
  };
}
