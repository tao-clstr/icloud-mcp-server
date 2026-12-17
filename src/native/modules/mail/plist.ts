// Read-only plist support for Mail's settings files (rules, VIPs). Binary plists are converted with the system
// `plutil` (stdin to stdout, nothing is written); XML plists are parsed directly. `plutil -convert json` is not used
// because it refuses plists that hold dates or data blobs, which Mail's files often do.
import { readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { PermissionNeededError } from "../../lib/errors.js";
import { FDA_INSTRUCTION } from "./envelope.js";

export type PlistValue = string | number | boolean | null | PlistValue[] | { [key: string]: PlistValue };

const MAX_PLIST_BYTES = 8 * 1024 * 1024;

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, g: string) => {
    if (g === "lt") return "<";
    if (g === "gt") return ">";
    if (g === "amp") return "&";
    if (g === "quot") return '"';
    if (g === "apos") return "'";
    const code = g.startsWith("#x") ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** Parse an XML property list (the `plutil -convert xml1` output). Dates become ISO strings, data becomes "<data N bytes>". */
export function parseXmlPlist(xml: string): PlistValue {
  const tokens: { tag: string; close: boolean; self: boolean; text: string }[] = [];
  const re = /<(\/?)([a-zA-Z]+)\s*(\/?)>([^<]*)/g;
  const start = xml.indexOf("<plist");
  const body = start >= 0 ? xml.slice(start) : xml;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) tokens.push({ close: m[1] === "/", tag: m[2]!, self: m[3] === "/", text: m[4]! });
  let pos = 0;
  const readValue = (depth: number): PlistValue => {
    if (depth > 40) throw new Error("plist nesting too deep");
    const t = tokens[pos++];
    if (!t || t.close) throw new Error("unexpected end of plist");
    switch (t.tag) {
      case "true": return true;
      case "false": return false;
      case "string": case "date": case "data": case "integer": case "real": {
        let text = t.text;
        if (!t.self) {
          // Text may be followed by the closing tag (already tokenised as the next token).
          if (tokens[pos]?.close && tokens[pos]!.tag === t.tag) pos++;
        } else {
          text = "";
        }
        if (t.tag === "integer" || t.tag === "real") return Number(text.trim());
        if (t.tag === "data") return `<data ${Math.floor((text.replace(/\s+/g, "").length * 3) / 4)} bytes>`;
        return unescapeXml(text);
      }
      case "array": {
        const out: PlistValue[] = [];
        if (t.self) return out;
        while (tokens[pos] && !(tokens[pos]!.close && tokens[pos]!.tag === "array")) out.push(readValue(depth + 1));
        pos++;
        return out;
      }
      case "dict": {
        const out: { [key: string]: PlistValue } = {};
        if (t.self) return out;
        while (tokens[pos] && !(tokens[pos]!.close && tokens[pos]!.tag === "dict")) {
          const k = tokens[pos++]!;
          if (k.tag !== "key" || k.close) throw new Error("malformed dict");
          const key = unescapeXml(k.text);
          if (tokens[pos]?.close && tokens[pos]!.tag === "key") pos++;
          out[key] = readValue(depth + 1);
        }
        pos++;
        return out;
      }
      case "plist": return readValue(depth + 1);
      default: throw new Error(`unsupported plist element <${t.tag}>`);
    }
  };
  return readValue(0);
}

/** Read and decode one plist file. Throws PermissionNeededError on EPERM/EACCES, Error("...") when it cannot be decoded. */
export function readPlist(path: string): PlistValue {
  let data: Buffer;
  try {
    if (statSync(path).size > MAX_PLIST_BYTES) throw new Error(`${path} is larger than ${MAX_PLIST_BYTES} bytes; not read.`);
    data = readFileSync(path);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EPERM" || code === "EACCES") throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read ${path}. ${FDA_INSTRUCTION}`);
    throw err;
  }
  let xml: string;
  if (data.subarray(0, 8).toString("latin1") === "bplist00" || !/^\s*<\?xml|^\s*<plist/.test(data.subarray(0, 200).toString("latin1"))) {
    const r = spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: data, maxBuffer: 64 * 1024 * 1024, timeout: 15_000 });
    if (r.error || r.status !== 0) throw new Error("This property list could not be decoded (plutil failed). The file may be corrupt or in a format this version of macOS changed.");
    xml = r.stdout.toString("utf8");
  } else {
    xml = data.toString("utf8");
  }
  return parseXmlPlist(xml);
}
