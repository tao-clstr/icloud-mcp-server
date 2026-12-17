// Run AppleScript / JXA without ever interpolating user input into script source.
// Scripts receive data through `argv` (AppleScript: `on run argv`; JXA: `function run(argv)`).
// Set APPLE_MCP_DRY_RUN=1 to get {dryRun:true, language, script, args} back without executing anything.
import { execFile } from "node:child_process";
import { InvalidInputError, PermissionNeededError } from "./errors.js";

export interface ScriptOptions { timeoutMs?: number }

export function isDryRun(): boolean {
  return process.env.APPLE_MCP_DRY_RUN === "1";
}

/** `/usr/bin/osascript`, or the executable named by APPLE_MCP_OSASCRIPT (tests point it at a fake). */
export function osascriptPath(): string {
  return process.env.APPLE_MCP_OSASCRIPT || "/usr/bin/osascript";
}

function run(language: "AppleScript" | "JavaScript", script: string, args: string[], opts: ScriptOptions): Promise<unknown> {
  if (isDryRun()) return Promise.resolve({ dryRun: true, language, script, args });
  return new Promise((resolve, reject) => {
    // "--" ends osascript option parsing so arguments starting with "-" are not misread.
    const child = execFile(
      osascriptPath(),
      ["-l", language, "-e", script, "--", ...args],
      { timeout: opts.timeoutMs ?? 30000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const text = `${stderr || ""}${err.message}`;
          if (/-1743|not authorized|not allowed/i.test(text)) {
            return reject(new PermissionNeededError("Automation", "Allow the terminal or app running this server to control the target app: System Settings > Privacy & Security > Automation.", text.trim()));
          }
          if ((err as { killed?: boolean }).killed) return reject(new Error(`osascript timed out after ${opts.timeoutMs ?? 30000} ms`));
          return reject(new Error(text.trim()));
        }
        const out = stdout.trim();
        if (out === "") return resolve(null);
        try {
          resolve(JSON.parse(out));
        } catch {
          resolve(out);
        }
      },
    );
    child.stdin?.end();
  });
}

function checkArgs(args: string[]): void {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) throw new InvalidInputError("osascript args must be strings");
}

/** Run AppleScript. Return JSON text from the script (e.g. via a JSON-building handler) for structured output. */
export function runAppleScript(script: string, args: string[] = [], opts: ScriptOptions = {}): Promise<unknown> {
  checkArgs(args);
  return run("AppleScript", script, args, opts);
}

/** Run JXA. Prefer returning JSON.stringify(...) from `run(argv)`. */
export function runJXA(script: string, args: string[] = [], opts: ScriptOptions = {}): Promise<unknown> {
  checkArgs(args);
  return run("JavaScript", script, args, opts);
}
