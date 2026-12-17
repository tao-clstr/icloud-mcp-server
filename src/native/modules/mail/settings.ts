// Mail rules and VIP senders, read from Mail's property lists (read-only; Mail owns and rewrites these files and
// iCloud syncs them, so this module never writes them).
// The rule format below follows Mail's SyncedRules.plist as documented by Apple and third-party tools; it could not
// be verified against a populated file on the development Mac (none existed), so unknown keys are reported by name
// and nothing is guessed.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { decodeURIComponentSafe } from "./util.js";
import { readPlist, type PlistValue } from "./plist.js";

type Obj = { [key: string]: PlistValue };
const isObj = (v: PlistValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Home directory implied by a `<home>/Library/Mail/V<n>/MailData/Envelope Index` path; the real home otherwise. */
export function homeFromDbPath(dbPath: string): string {
  const root = dirname(dirname(dbPath));
  const mail = dirname(root);
  return /^V\d+$/.test(basename(root)) && basename(mail) === "Mail" && basename(dirname(mail)) === "Library" ? dirname(dirname(mail)) : homedir();
}

/** Candidate folders that can hold the settings plists, newest `V*` first, local folder before the iCloud copy. */
export function settingsDirs(dbPath: string): string[] {
  const home = homeFromDbPath(dbPath);
  const out: string[] = [dirname(dbPath)];
  const versioned = (dir: string): string[] => {
    try {
      return readdirSync(dir).filter((n) => /^V\d+$/.test(n)).sort((a, b) => parseInt(b.slice(1), 10) - parseInt(a.slice(1), 10)).map((n) => join(dir, n));
    } catch {
      return [];
    }
  };
  for (const v of versioned(join(home, "Library", "Mail"))) out.push(join(v, "MailData"));
  for (const v of versioned(join(home, "Library", "Mobile Documents", "com~apple~mail", "Data"))) out.push(v, join(v, "MailData"));
  return [...new Set(out)];
}

function truthy(v: PlistValue | undefined): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return /^(yes|true|1)$/i.test(v.trim());
  return false;
}

/** A mailbox URL such as imap://UUID/Folder%20Name, shown as its decoded path. */
function mailboxLabel(v: PlistValue): string {
  const s = String(v);
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*\/(.*)$/.exec(s);
  return m ? m[1]!.split("/").map(decodeURIComponentSafe).join("/") : s;
}

export interface MailRule {
  name: string;
  /** false when the plist says the rule is switched off; true when it is on or the plist does not say. */
  enabled: boolean;
  /** "all" = every condition must match, "any" = one is enough. */
  match: "all" | "any";
  criteria: string[];
  actions: string[];
  /** Keys of the rule that this module does not know how to describe (names only). */
  unknownKeys?: string[];
  /** Plist file the rule came from. */
  source: string;
}

const CRITERION_QUALIFIER: Record<string, string> = {
  contains: "contains", doesnotcontain: "does not contain", beginswith: "begins with", endswith: "ends with",
  isequalto: "is", isnotequalto: "is not", isgreaterthan: "is greater than", islessthan: "is less than", isin: "is in", isnotin: "is not in",
};

function describeCriterion(c: PlistValue): string {
  if (!isObj(c)) return String(c);
  const header = typeof c.Header === "string" ? c.Header : "(unknown header)";
  const q = typeof c.Qualifier === "string" ? (CRITERION_QUALIFIER[c.Qualifier.toLowerCase()] ?? c.Qualifier) : "";
  const e = c.Expression;
  const expr = e === undefined || e === "" ? "" : typeof e === "string" ? ` "${e.slice(0, 200)}"` : ` ${JSON.stringify(e).slice(0, 200)}`;
  return `${header}${q ? ` ${q}` : ""}${expr}`.trim();
}

const KNOWN_RULE_KEYS = new Set([
  "RuleName", "Active", "Enabled", "AllCriteriaMustBeSatisfied", "Criteria", "RuleId", "Version", "TimeStamp", "uniqueId", "UniqueId", "StopEvaluatingRules",
  "Deletes", "MarkRead", "MarkFlagged", "MarkFlagColor", "FlagColor", "HighlightTextUsingColor", "Color", "ColorType", "MailboxURL", "MoveToMailboxURL", "CopyToMailboxURL",
  "ForwardMessage", "RedirectMessage", "ReplyMessage", "ReplyText", "AutoResponseType", "NotifyUser", "SendNotification", "PlaySound", "SoundName", "AppleScript", "ShouldTransferMessage", "ShouldCopyMessage",
]);

function describeActions(r: Obj): string[] {
  const a: string[] = [];
  if (truthy(r.Deletes)) a.push("move to Trash");
  if (typeof r.MailboxURL === "string" || typeof r.MoveToMailboxURL === "string") a.push(`move to "${mailboxLabel((r.MoveToMailboxURL ?? r.MailboxURL) as string)}"`);
  if (typeof r.CopyToMailboxURL === "string") a.push(`copy to "${mailboxLabel(r.CopyToMailboxURL)}"`);
  if (truthy(r.MarkRead)) a.push("mark as read");
  if (truthy(r.MarkFlagged) || r.MarkFlagColor !== undefined || r.FlagColor !== undefined) a.push("flag");
  if (truthy(r.HighlightTextUsingColor) || (r.Color !== undefined && r.Color !== "")) a.push("set colour");
  if (typeof r.ForwardMessage === "string" && r.ForwardMessage) a.push(`forward to ${r.ForwardMessage}`);
  if (typeof r.RedirectMessage === "string" && r.RedirectMessage) a.push(`redirect to ${r.RedirectMessage}`);
  if (typeof r.ReplyText === "string" && r.ReplyText) a.push("reply with a message");
  if (truthy(r.NotifyUser) || truthy(r.SendNotification)) a.push("send a notification");
  if (typeof r.PlaySound === "string" && r.PlaySound) a.push(`play sound ${r.PlaySound}`);
  else if (typeof r.SoundName === "string" && r.SoundName) a.push(`play sound ${r.SoundName}`);
  if (typeof r.AppleScript === "string" && r.AppleScript) a.push("run an AppleScript");
  if (truthy(r.StopEvaluatingRules)) a.push("stop evaluating later rules");
  return a;
}

function rulesIn(plist: PlistValue, source: string): MailRule[] {
  const list: PlistValue[] = Array.isArray(plist) ? plist : isObj(plist) && Array.isArray(plist.rules) ? plist.rules : isObj(plist) && Array.isArray(plist.Rules) ? plist.Rules : [];
  const out: MailRule[] = [];
  for (const raw of list) {
    if (!isObj(raw)) continue;
    const unknown = Object.keys(raw).filter((k) => !KNOWN_RULE_KEYS.has(k)).sort();
    const active = raw.Active ?? raw.Enabled;
    out.push({
      name: typeof raw.RuleName === "string" ? raw.RuleName : "(unnamed rule)",
      enabled: active === undefined ? true : truthy(active),
      match: raw.AllCriteriaMustBeSatisfied === undefined || truthy(raw.AllCriteriaMustBeSatisfied) ? "all" : "any",
      criteria: Array.isArray(raw.Criteria) ? raw.Criteria.map(describeCriterion) : [],
      actions: describeActions(raw),
      ...(unknown.length ? { unknownKeys: unknown } : {}),
      source,
    });
  }
  return out;
}

export interface SettingsFile { file: string; kind: "synced" | "unsynced" | "other"; found: boolean; entries: number; error?: string }

export interface RulesResult { rules: MailRule[]; files: SettingsFile[]; note?: string }

export function listRules(dbPath: string): RulesResult {
  const rules: MailRule[] = [];
  const files: SettingsFile[] = [];
  for (const dir of settingsDirs(dbPath)) {
    for (const [name, kind] of [["SyncedRules.plist", "synced"], ["UnsyncedRules.plist", "unsynced"]] as const) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      try {
        const found = rulesIn(readPlist(file), file);
        rules.push(...found);
        files.push({ file, kind, found: true, entries: found.length });
      } catch (err) {
        if (err instanceof Error && err.name === "PermissionNeededError") throw err;
        files.push({ file, kind, found: true, entries: 0, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return {
    rules,
    files,
    ...(files.length === 0 ? { note: "No SyncedRules.plist or UnsyncedRules.plist exists in Mail's folders: Mail has no rules on this Mac (Mail creates the files when the first rule is saved)." } : {}),
  };
}

export interface MailVip { name?: string; addresses: string[]; source: string }
export interface VipsResult { vips: MailVip[]; files: SettingsFile[]; note?: string }

const EMAIL = /^[^\s<>@,;"]+@[^\s<>@,;"]+\.[^\s<>@,;"]+$/;

/** Collect VIP entries from a plist of unverified layout: dicts with an address list, bare address strings. */
function vipsIn(plist: PlistValue, source: string): MailVip[] {
  const out: MailVip[] = [];
  const seen = new Set<string>();
  const add = (addresses: string[], name?: string): void => {
    const fresh = addresses.filter((a) => !seen.has(a.toLowerCase()));
    if (fresh.length === 0) return;
    for (const a of fresh) seen.add(a.toLowerCase());
    out.push({ ...(name ? { name } : {}), addresses: fresh, source });
  };
  const walk = (v: PlistValue, depth: number): void => {
    if (depth > 8) return;
    if (typeof v === "string") { if (EMAIL.test(v.trim())) add([v.trim()]); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (!isObj(v)) return;
    const addrs: string[] = [];
    for (const k of ["emailAddresses", "EmailAddresses", "addresses", "Addresses", "email", "Email", "emailAddress"]) {
      const x = v[k];
      if (typeof x === "string" && EMAIL.test(x.trim())) addrs.push(x.trim());
      else if (Array.isArray(x)) for (const y of x) { if (typeof y === "string" && EMAIL.test(y.trim())) addrs.push(y.trim()); else if (isObj(y) && typeof y.address === "string") addrs.push(y.address.trim()); }
    }
    if (addrs.length > 0) {
      const nm = ["name", "Name", "displayName", "DisplayName", "fullName"].map((k) => v[k]).find((x) => typeof x === "string" && x.trim() !== "");
      add(addrs, typeof nm === "string" ? nm.trim() : undefined);
      return;
    }
    for (const [k, x] of Object.entries(v)) {
      if (EMAIL.test(k)) add([k]);
      walk(x, depth + 1);
    }
  };
  walk(plist, 0);
  return out;
}

export function listVips(dbPath: string): VipsResult {
  const vips: MailVip[] = [];
  const files: SettingsFile[] = [];
  for (const dir of settingsDirs(dbPath)) {
    for (const name of ["VIPSenders.plist", "VIPMailboxes.plist"]) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      try {
        const found = vipsIn(readPlist(file), file);
        vips.push(...found);
        files.push({ file, kind: "other", found: true, entries: found.length });
      } catch (err) {
        if (err instanceof Error && err.name === "PermissionNeededError") throw err;
        files.push({ file, kind: "other", found: true, entries: 0, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return {
    vips,
    files,
    note: files.length === 0
      ? "No VIPSenders.plist or VIPMailboxes.plist exists in Mail's folders: no VIP list is stored on this Mac."
      : vips.length === 0
        ? "The VIP files exist but hold no addresses (no VIP senders are set, or this macOS version stores them elsewhere)."
        : "The VIP file layout is not documented by Apple; addresses are collected from any recognisable entry.",
  };
}
