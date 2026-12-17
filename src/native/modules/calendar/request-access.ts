// Explicit authorization request. Only the human-run CLI (`<bin> grant calendar`) calls it; it is deliberately not
// an MCP tool. macOS 14+ uses requestFullAccessToEvents.
import { runHelper } from "../../lib/helper.js";

export async function requestCalendarAccess(): Promise<string> {
  const r = await runHelper<{ status: string }>("calendar.requestAccess", { timeoutSeconds: 110 }, { app: "calendar", timeoutMs: 120000 });
  return r.status;
}
