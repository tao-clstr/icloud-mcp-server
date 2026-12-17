// Reminders module. Backend chosen by apps.reminders.backend (default "native" = EventKit through the Swift helper).
import { InvalidInputError } from "../../lib/errors.js";
import { resolveHelperPath } from "../../lib/helper.js";
import type { AppConfig } from "../../config.js";
import type { AppModule, ModuleStatus } from "../types.js";
import { statusTool } from "../status-tool.js";
import { isDryRun, type RemindersBackend } from "./backend.js";
import { buildExtrasTools } from "./extras-tools.js";
import { grantInstruction } from "./grant.js";
import { createNativeBackend } from "./native.js";
import { buildTools } from "./tools.js";

let native: RemindersBackend | undefined;

export function backendFor(appConfig: Record<string, unknown> | undefined): RemindersBackend {
  const name = (appConfig?.backend as string | undefined) ?? "native";
  if (name === "native") return (native ??= createNativeBackend());
  throw new InvalidInputError(`Unknown reminders backend "${name}". Supported: native.`);
}

export const module: AppModule = {
  id: "reminders",
  title: "Reminders",
  tools: buildTools((ctx) => backendFor(ctx.appConfig)),
  async status(config: AppConfig): Promise<ModuleStatus> {
    const appConfig = config.apps.reminders as unknown as Record<string, unknown>;
    let backend: RemindersBackend;
    try {
      backend = backendFor(appConfig);
    } catch (e) {
      return { app: "reminders", available: false, permission: "unknown", detail: (e as Error).message, fix: 'Set apps.reminders.backend to "native".' };
    }
    if (process.env.APPLE_MCP_DRY_RUN !== "1" && !resolveHelperPath()) {
      return { app: "reminders", available: false, permission: "unknown", detail: "The Swift helper binary was not found.", fix: "run npm run build:helper" };
    }
    try {
      const s = await backend.authStatus();
      if (isDryRun(s)) return { app: "reminders", available: true, permission: "unknown", detail: "Dry run: helper not executed." };
      if (s.status === "fullAccess") return { app: "reminders", available: true, permission: "granted", detail: "Reminders full access granted (EventKit)." };
      const denied = s.status === "denied" || s.status === "restricted" || s.status === "writeOnly";
      return {
        app: "reminders",
        available: true,
        permission: denied ? "denied" : "unknown",
        detail: `Reminders access status: ${s.status}.`,
        fix: grantInstruction(),
      };
    } catch (e) {
      return { app: "reminders", available: false, permission: "unknown", detail: `Helper error: ${(e as Error).message}`, fix: "run npm run build:helper" };
    }
  },
};
module.tools.push(...buildExtrasTools());
module.tools.push(statusTool("reminders", () => module));
