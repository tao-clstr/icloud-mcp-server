// Spawn the Swift helper (EventKit / Contacts / Photos). Protocol: argv[1] = command, stdin = JSON payload,
// stdout = {"ok":true,"data":...} | {"ok":false,"error":{"code":"permission_denied"|"not_found"|"invalid"|"internal","message":"..."}}.
// Binary resolution: $APPLE_MCP_HELPER, then ./helper/.build/release, then ./bin (packaged), then the download cache.
// Set APPLE_MCP_DRY_RUN=1 to return {dryRun:true, command, payload} without spawning.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "./errors.js";

const BINARY = "apple-mcp-helper";
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Where `ensureHelper` stores the downloaded helper: ~/Library/Application Support/icloud-mcp-server/bin. */
export function helperCacheDir(): string {
  return join(homedir(), "Library", "Application Support", "icloud-mcp-server", "bin");
}

/** Every place the helper is looked up, in order. */
export function helperCandidates(): string[] {
  return [process.env.APPLE_MCP_HELPER, join(root, "helper", ".build", "release", BINARY), join(root, "bin", BINARY), join(helperCacheDir(), BINARY)].filter(
    (c): c is string => !!c,
  );
}

export function resolveHelperPath(candidates: string[] = helperCandidates()): string | null {
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

/** Root of the package (where helper/, scripts/ and bin/ live). */
export const PACKAGE_ROOT = root;
export const HELPER_BINARY = BINARY;

/**
 * True when the helper can be built here: its Swift package is shipped and the Swift toolchain is installed.
 * Nothing is run that could open a dialog: `xcode-select -p` only prints the developer directory (the `swift` shim in
 * /usr/bin would offer to install the command line tools), so the toolchain is looked up in that directory.
 */
export function helperBuildable(): boolean {
  if (process.platform !== "darwin" || !existsSync(join(root, "helper", "Package.swift"))) return false;
  const r = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 5000 });
  const dir = r.status === 0 ? r.stdout.trim() : "";
  // Command Line Tools: <dir>/usr/bin/swift. Xcode: <dir>/Toolchains/XcodeDefault.xctoolchain/usr/bin/swift.
  return dir !== "" && [join(dir, "usr", "bin", "swift"), join(dir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "swift")].some((p) => existsSync(p));
}

export interface HelperOptions { timeoutMs?: number; app?: string; permissionFix?: string }

export async function runHelper<T = unknown>(command: string, payload: unknown = {}, opts: HelperOptions = {}): Promise<T> {
  if (process.env.APPLE_MCP_DRY_RUN === "1") return { dryRun: true, command, payload } as T;
  const path = resolveHelperPath();
  if (!path) throw new Error(`Swift helper not found. Build it with "npm run build:helper" or set APPLE_MCP_HELPER.`);
  const timeoutMs = opts.timeoutMs ?? 30000;
  return new Promise<T>((resolve, reject) => {
    const child = spawn(path, [command], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Helper command "${command}" timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", () => {
      clearTimeout(timer);
      let env: { ok: boolean; data?: T; error?: { code: string; message: string } };
      try {
        env = JSON.parse(stdout);
      } catch {
        return reject(new Error(`Helper returned invalid output for "${command}": ${(stderr || stdout).slice(0, 500)}`));
      }
      if (env.ok) return resolve(env.data as T);
      const { code, message } = env.error ?? { code: "internal", message: "unknown helper error" };
      if (code === "permission_denied") return reject(new PermissionNeededError(opts.app ?? "helper", opts.permissionFix ?? "Allow access in System Settings > Privacy & Security.", message));
      if (code === "not_found") return reject(new NotFoundError(message));
      if (code === "invalid") return reject(new InvalidInputError(message));
      reject(new Error(message));
    });
    child.stdin.end(JSON.stringify(payload ?? {}));
  });
}
