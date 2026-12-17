// Acquires the Swift helper (Calendar, Reminders, Contacts, Photos) for the native macOS backend.
// Order: use a valid helper that is already there; else download the signed universal binary from the GitHub Release of
// this version (SHA-256 checked), store it in the user cache and sign it ad hoc if needed; else build it locally when
// the Swift toolchain exists; else explain what to install. Nothing here opens a macOS prompt, and nothing is piped to a shell.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, copyFileSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_BINARY, PACKAGE_ROOT, helperBuildable, helperCacheDir, helperCandidates } from "./lib/helper.js";
import { UserError } from "../types.js";
import type { ModuleStatus } from "./modules/types.js";

export const RELEASE_REPO = "https://github.com/tao-clstr/icloud-mcp-server";
export const ARCHIVE_NAME = "apple-mcp-helper-universal.tar.gz";
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;

/** Same content as helper/entitlements.plist, embedded so that signing works without the helper sources. */
export const ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.personal-information.calendars</key>
    <true/>
    <key>com.apple.security.personal-information.addressbook</key>
    <true/>
    <key>com.apple.security.personal-information.photos-library</key>
    <true/>
</dict>
</plist>
`;

export interface RunResult { code: number; stdout: string; stderr: string }
/** Runs an executable with arguments (no shell). Injectable for tests. */
export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;
export type Downloader = (url: string) => Promise<Buffer>;

export interface EnsureHelperDeps {
  io: { out(s: string): void };
  /** Fetches a URL and returns the body. Defaults to the native `fetch` (follows redirects, 60 s timeout, 50 MB cap). Must throw on a non-2xx answer. */
  download?: Downloader;
  /** Builds the helper locally and returns the path of the binary. Defaults to scripts/build-helper.sh. */
  build?: () => Promise<string>;
  /** True when the Swift toolchain is installed. Defaults to `helperBuildable()`. */
  buildable?: () => boolean;
  /** Runs codesign and tar. Defaults to execFile. */
  run?: Runner;
  /** Files to look at, in order. Defaults to `$APPLE_MCP_HELPER`, helper/.build/release, bin/, then the cache. */
  candidates?: string[];
  cacheDir?: string;
  version?: string;
  platform?: NodeJS.Platform;
}

export type EnsureHelperResult =
  | { status: "present" | "downloaded" | "built"; path: string }
  | { status: "unavailable"; reason: string };

export function packageVersion(): string {
  const p = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return p.version;
}

export const defaultRun: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((err as unknown as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });

export const defaultDownload: Downloader = async (url) => {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_ARCHIVE_BYTES) throw new Error(`Download too large (${len} bytes)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_ARCHIVE_BYTES) throw new Error(`Download too large (${buf.length} bytes)`);
  return buf;
};

/** The default local build: `sh scripts/build-helper.sh` from the package root. Writes <package>/bin/apple-mcp-helper. */
export function defaultBuild(): Promise<string> {
  return new Promise((resolve, reject) => {
    const script = join(PACKAGE_ROOT, "scripts", "build-helper.sh");
    if (!existsSync(script)) return reject(new Error("scripts/build-helper.sh is not shipped with this install"));
    const child = spawn("/bin/sh", [script], { cwd: PACKAGE_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (d: Buffer) => { tail = (tail + d.toString("utf8")).slice(-2000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), 15 * 60_000);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = join(PACKAGE_ROOT, "bin", HELPER_BINARY);
      if (code === 0 && existsSync(out)) resolve(out);
      else reject(new Error(`build exited with code ${code}: ${tail.split("\n").slice(-4).join(" | ")}`));
    });
  });
}

/** First 64-hex token of a `.sha256` file (`<hash>` or `<hash>  <name>`). */
export function parseSha256(text: string): string | null {
  const m = /^\s*([0-9a-fA-F]{64})(?:\s|$)/.exec(text);
  return m ? m[1]!.toLowerCase() : null;
}

async function signatureValid(run: Runner, path: string): Promise<boolean> {
  return (await run("/usr/bin/codesign", ["-v", path])).code === 0;
}

async function signAdHoc(run: Runner, path: string, tmp: string): Promise<boolean> {
  const plist = join(tmp, "entitlements.plist");
  writeFileSync(plist, ENTITLEMENTS_PLIST);
  const r = await run("/usr/bin/codesign", ["--force", "-s", "-", "--entitlements", plist, path]);
  return r.code === 0 && (await signatureValid(run, path));
}

function manualSteps(): string {
  return [
    "The Swift helper (Calendar, Reminders, Contacts, Photos) is not available and could not be downloaded or built.",
    "To fix it:",
    "  1. Install the Command Line Tools: xcode-select --install",
    "  2. Run: icloud-mcp-server setup   (it builds the helper), or in a clone of the repository: npm run build:helper",
    "Or download apple-mcp-helper-universal.tar.gz from the Releases page, check its .sha256 file, and put the extracted apple-mcp-helper in the folder named by $APPLE_MCP_HELPER.",
    "Mail, Notes, Messages and Music work without the helper.",
  ].join("\n");
}

async function tryDownload(d: Required<Pick<EnsureHelperDeps, "download" | "run">> & { cacheDir: string; version: string; io: EnsureHelperDeps["io"] }): Promise<string> {
  const base = `${RELEASE_REPO}/releases/download/v${d.version}`;
  d.io.out(`Downloading the helper from ${base}/${ARCHIVE_NAME} ...`);
  const archive = await d.download(`${base}/${ARCHIVE_NAME}`);
  const expected = parseSha256((await d.download(`${base}/${ARCHIVE_NAME}.sha256`)).toString("utf8"));
  if (!expected) throw new Error("the .sha256 file is not a SHA-256 hash");
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error("SHA-256 mismatch: the downloaded archive was refused");

  // Untrusted data: a fresh private directory, then only the one expected regular file is taken from it.
  const work = mkdtempSync(join(tmpdir(), `icloud-mcp-helper-${randomBytes(4).toString("hex")}-`));
  try {
    const tgz = join(work, ARCHIVE_NAME);
    const extracted = join(work, "x");
    mkdirSync(extracted);
    writeFileSync(tgz, archive);
    const t = await d.run("/usr/bin/tar", ["-xzf", tgz, "-C", extracted]);
    if (t.code !== 0) throw new Error(`tar failed: ${t.stderr.trim().split("\n")[0] ?? ""}`);
    const src = join(extracted, HELPER_BINARY);
    if (!existsSync(src) || !lstatSync(src).isFile()) throw new Error(`the archive does not contain ${HELPER_BINARY}`);
    mkdirSync(d.cacheDir, { recursive: true });
    const dest = join(d.cacheDir, HELPER_BINARY);
    const part = `${dest}.part-${randomBytes(4).toString("hex")}`;
    copyFileSync(src, part);
    chmodSync(part, 0o755);
    renameSync(part, dest);
    if (!(await signatureValid(d.run, dest))) {
      d.io.out("Signing the helper ad hoc ...");
      if (!(await signAdHoc(d.run, dest, work))) throw new Error("codesign could not sign the helper");
    }
    return dest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Makes sure a usable helper exists. Never throws for an expected failure: it returns `{ status: "unavailable", reason }`
 * after printing what to do.
 */
export async function ensureHelper(deps: EnsureHelperDeps): Promise<EnsureHelperResult> {
  const { io } = deps;
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") return { status: "unavailable", reason: "The Swift helper only exists on macOS." };
  const run = deps.run ?? defaultRun;
  const cacheDir = deps.cacheDir ?? helperCacheDir();
  const candidates = deps.candidates ?? helperCandidates();
  const tmp = mkdtempSync(join(tmpdir(), "icloud-mcp-sign-"));

  try {
    // (i) already there and validly signed
    for (const c of candidates) {
      if (!existsSync(c)) continue;
      if (await signatureValid(run, c)) return { status: "present", path: c };
      if (c.startsWith(cacheDir) && (await signAdHoc(run, c, tmp))) return { status: "present", path: c };
    }

    // (ii) download from the GitHub Release of this version
    const version = deps.version ?? packageVersion();
    let failure = "";
    try {
      const path = await tryDownload({ download: deps.download ?? defaultDownload, run, cacheDir, version, io });
      io.out(`Helper installed: ${path}`);
      return { status: "downloaded", path };
    } catch (e) {
      failure = e instanceof Error ? e.message : "unknown error";
      io.out(`Could not download the helper (${failure}).`);
    }

    // (iii) build locally, else explain
    const buildable = (deps.buildable ?? helperBuildable)();
    if (buildable) {
      io.out("Building the helper locally with Swift (this can take a few minutes) ...");
      try {
        const path = await (deps.build ?? defaultBuild)();
        io.out(`Helper built: ${path}`);
        return { status: "built", path };
      } catch (e) {
        failure = `${failure}; local build failed: ${e instanceof Error ? e.message : "unknown error"}`;
        io.out(`The local build failed (${e instanceof Error ? e.message : "unknown error"}).`);
      }
    }
    io.out(manualSteps());
    return { status: "unavailable", reason: failure };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Passive status of every native app (never prompts, never launches an app). Throws when the native backend cannot load. */
export async function loadNativeStatus(): Promise<ModuleStatus[]> {
  const mod = await import("./index.js");
  const backend = mod.createAppleNativeBackend(mod.buildNativeConfig(), { UserError });
  return backend.status();
}
