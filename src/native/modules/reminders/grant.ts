// Authorization wording and the explicit grant flow. MCP tools never request access: they report permission_denied
// with `grantInstruction()`. Only a human-run command (`<bin> grant reminders`, `<bin> doctor --request`) calls
// `requestRemindersAccess()`.
import { BIN } from "../../meta.js";
import { resolveHelperPath, runHelper } from "../../lib/helper.js";
import type { AuthStatus } from "./backend.js";

export function grantInstruction(): string {
  const helper = resolveHelperPath();
  const direct = helper ? ` Or run it directly: echo '{}' | ${helper} reminders.requestAccess` : "";
  return (
    `Reminders access is not granted. Run \`${BIN} grant reminders\` once from a terminal and click Allow in the macOS prompt, ` +
    `or enable it in System Settings > Privacy & Security > Reminders (Full Access). ` +
    `macOS attributes the prompt to the app that launches the server (Terminal, Claude Desktop, node...), so grant that app. ` +
    `The usage text shown in the prompt is embedded in the helper binary (Info.plist).${direct}`
  );
}

/** Explicit, human-triggered. Shows the macOS prompt when the status is notDetermined. */
export async function requestRemindersAccess(): Promise<AuthStatus> {
  return runHelper<AuthStatus>("reminders.requestAccess", {}, { timeoutMs: 180_000, app: "Reminders", permissionFix: grantInstruction() });
}
