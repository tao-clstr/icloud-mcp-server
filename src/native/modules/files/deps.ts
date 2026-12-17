// External commands used by the files module, behind an injectable interface so tests never call Spotlight or iCloud.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface ExecResult { stdout: string; stderr: string; code: number; timedOut: boolean }

export interface FilesDeps {
  /** Run an executable (no shell). Never rejects for a non-zero exit: inspect `code`. Rejects only if it cannot be spawned. */
  exec(file: string, args: string[], opts?: { timeoutMs?: number; maxBuffer?: number }): Promise<ExecResult>;
  /** Absolute path of an optional tool (pdftotext) or null. */
  findBinary(name: string): string | null;
  sleep(ms: number): Promise<void>;
  home(): string;
}

export const MDFIND = "/usr/bin/mdfind";
export const MDLS = "/usr/bin/mdls";
export const BRCTL = "/usr/bin/brctl";
export const TEXTUTIL = "/usr/bin/textutil";
export const STAT = "/usr/bin/stat";

export const realDeps: FilesDeps = {
  exec(file, args, opts = {}) {
    return new Promise((resolve, reject) => {
      const child = execFile(file, args, { timeout: opts.timeoutMs ?? 30000, maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
          if (e.code === "ENOENT") return reject(err);
          return resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: typeof e.code === "number" ? e.code : 1, timedOut: Boolean(e.killed) });
        }
        resolve({ stdout, stderr, code: 0, timedOut: false });
      });
      child.stdin?.end();
    });
  },
  findBinary(name) {
    const dirs = [...(process.env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin"];
    for (const d of dirs) { if (d && existsSync(join(d, name))) return join(d, name); }
    return null;
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  home: () => homedir(),
};

/** Parse `mdls` text output into a plain object (strings, numbers, ISO dates, arrays, null). */
export function parseMdls(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = text.split("\n");
  const scalar = (v: string): unknown => {
    const t = v.trim().replace(/,$/, "");
    if (t === "(null)") return null;
    if (/^"[\s\S]*"$/.test(t)) return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    const d = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)$/.exec(t);
    if (d) return `${d[1]}T${d[2]}${d[3]}:${d[4]}`;
    return t;
  };
  for (let i = 0; i < lines.length; i++) {
    const m = /^(kMDItem\w+)\s+=\s?(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const key = m[1]!;
    let val = m[2]!;
    if (val.trim() === "(") {
      const arr: unknown[] = [];
      for (i++; i < lines.length && lines[i]!.trim() !== ")"; i++) arr.push(scalar(lines[i]!));
      out[key] = arr;
    } else if (val.startsWith('"') && !/[^\\]"$/.test(val) && val !== '"') {
      while (i + 1 < lines.length && !lines[i + 1]!.match(/^kMDItem\w+\s+=/)) { val += `\n${lines[++i]}`; if (/[^\\]"$/.test(lines[i]!)) break; }
      out[key] = scalar(val);
    } else out[key] = scalar(val);
  }
  return out;
}
