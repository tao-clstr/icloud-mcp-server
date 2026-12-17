// Calendar module. Tools talk to a CalendarBackend chosen by `apps.calendar.backend` (default "native" = EventKit via the Swift helper).
import type { AppConfig } from "../../config.js";
import { InvalidInputError } from "../../lib/errors.js";
import { resolveHelperPath } from "../../lib/helper.js";
import { statusTool } from "../status-tool.js";
import type { AppModule, ModuleStatus, ToolContext } from "../types.js";
import type { AuthState, CalendarBackend } from "./backend.js";
import { createNativeBackend, PERMISSION_FIX } from "./native.js";
import { buildCalendarTools } from "./tools.js";

const factories: Record<string, () => CalendarBackend> = {
  native: () => createNativeBackend(),
};
const cache = new Map<string, CalendarBackend>();

export function selectBackend(appConfig: Record<string, unknown> | undefined): CalendarBackend {
  const name = typeof appConfig?.backend === "string" ? appConfig.backend : "native";
  const factory = factories[name];
  if (!factory) throw new InvalidInputError(`Unknown calendar backend "${name}". Available: ${Object.keys(factories).join(", ")}`);
  let b = cache.get(name);
  if (!b) cache.set(name, (b = factory()));
  return b;
}

const getBackend = (ctx: ToolContext): CalendarBackend => selectBackend(ctx.appConfig);

const PERMISSION_OF: Record<AuthState, ModuleStatus["permission"]> = {
  granted: "granted", denied: "denied", restricted: "denied", write_only: "denied", not_determined: "unknown", unknown: "unknown",
};

export const module: AppModule = {
  id: "calendar",
  title: "Calendar",
  tools: buildCalendarTools(getBackend),
  async status(config: AppConfig): Promise<ModuleStatus> {
    if (process.env.APPLE_MCP_DRY_RUN !== "1" && !resolveHelperPath()) {
      return { app: "calendar", available: false, permission: "unknown", detail: "The Swift helper binary was not found.", fix: "npm run build:helper" };
    }
    try {
      const appConfig = config.apps.calendar as unknown as Record<string, unknown>;
      const r = await selectBackend(appConfig).authStatus();
      if (!r || !("status" in r)) return { app: "calendar", available: true, permission: "unknown", detail: "Dry run: authorization not checked." };
      const permission = PERMISSION_OF[r.status] ?? "unknown";
      if (r.status === "granted") return { app: "calendar", available: true, permission, detail: `Calendar access granted (backend: ${r.backend}).` };
      const detail = r.status === "not_determined" ? "Calendar access has not been requested yet." : `Calendar access is ${r.status}.`;
      return { app: "calendar", available: false, permission, detail, fix: PERMISSION_FIX };
    } catch (err) {
      return { app: "calendar", available: false, permission: "unknown", detail: `Helper error: ${err instanceof Error ? err.message : String(err)}`, fix: "npm run build:helper" };
    }
  },
};
module.tools.push(statusTool("calendar", () => module));
