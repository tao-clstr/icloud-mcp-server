// Rendering helpers: decoded note -> plain text / simple markdown, and plain text -> minimal HTML for AppleScript.
import type { AttributeRun, DecodedNote } from "./protobuf.js";

const OBJECT_REPLACEMENT = "\uFFFC";

/** Plain text of a note: the stored text without attachment placeholder characters. */
export function toPlainText(note: DecodedNote): string {
  return note.text.split(OBJECT_REPLACEMENT).join("");
}

interface Segment { text: string; run: AttributeRun }

function wrapInline(text: string, run: AttributeRun): string {
  if (text.trim() === "") return text;
  const lead = text.match(/^\s*/)![0];
  const trail = text.match(/\s*$/)![0];
  let core = text.slice(lead.length, text.length - trail.length);
  if (run.strike) core = `~~${core}~~`;
  if (run.bold && run.italic) core = `***${core}***`;
  else if (run.bold) core = `**${core}**`;
  else if (run.italic) core = `*${core}*`;
  if (run.link) core = `[${core}](${run.link})`;
  return `${lead}${core}${trail}`;
}

/** Simple markdown: headings, bold/italic/strike, links, bullet/numbered/checkbox lists, code blocks. Attachments become `[attachment]`. */
export function toMarkdown(note: DecodedNote): string {
  const { text, runs } = note;
  // Build per-run segments covering the text; if the runs do not cover it, fall back to a default run.
  const segments: Segment[] = [];
  let offset = 0;
  for (const run of runs) {
    if (offset >= text.length) break;
    const end = Math.min(text.length, offset + Math.max(run.length, 0));
    if (end > offset) segments.push({ text: text.slice(offset, end), run });
    offset = end;
  }
  if (offset < text.length) {
    segments.push({ text: text.slice(offset), run: { length: text.length - offset, indent: 0, bold: false, italic: false, strike: false } });
  }

  return renderLines(rebuildLines(segments)).trimEnd();
}

interface Line { pieces: string[]; style?: number; indent: number; checked?: boolean }

function rebuildLines(segments: Segment[]): Line[] {
  const lines: Line[] = [];
  let line: Line | null = null;
  const open = (run: AttributeRun): Line => ({ pieces: [], style: run.style, indent: run.indent, checked: run.checked });
  for (const seg of segments) {
    const parts = seg.text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        lines.push(line ?? open(seg.run));
        line = null;
      }
      const part = parts[i]!;
      if (part === "") continue;
      if (!line) line = open(seg.run);
      line.pieces.push(part.includes(OBJECT_REPLACEMENT) ? part.split(OBJECT_REPLACEMENT).join("[attachment]") : wrapInline(part, seg.run));
    }
  }
  if (line) lines.push(line);
  return lines;
}

function renderLines(lines: Line[]): string {
  const out: string[] = [];
  const counters = new Map<number, number>();
  let inCode = false;
  for (const l of lines) {
    const content = l.pieces.join("");
    const isCode = l.style === 4;
    if (isCode && !inCode) out.push("```");
    if (!isCode && inCode) out.push("```");
    inCode = isCode;
    if (isCode) {
      out.push(content);
      continue;
    }
    const pad = "  ".repeat(l.indent);
    let prefix = "";
    if (l.style === 0) prefix = "# ";
    else if (l.style === 1) prefix = "## ";
    else if (l.style === 2) prefix = "### ";
    else if (l.style === 100 || l.style === 101) prefix = `${pad}- `;
    else if (l.style === 103) prefix = `${pad}- [${l.checked ? "x" : " "}] `;
    else if (l.style === 102) {
      const n = (counters.get(l.indent) ?? 0) + 1;
      counters.set(l.indent, n);
      prefix = `${pad}${n}. `;
    }
    if (l.style !== 102) counters.clear();
    out.push(`${prefix}${content}`);
  }
  if (inCode) out.push("```");
  return out.join("\n");
}

/**
 * Escape text for an HTML text node. Only `&`, `<` and `>` need escaping there. Quotes and semicolons are left as they are:
 * Notes would otherwise show entities such as `&quot;` literally in some code paths.
 */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Keep runs of spaces visible (HTML collapses them) by turning all but the first into non-breaking spaces. */
function preserveSpaces(s: string): string {
  return s.replace(/ {2,}/g, (m) => ` ${"&nbsp;".repeat(m.length - 1)}`).replace(/^ /, "&nbsp;");
}

/** Plain text -> minimal HTML for the Notes `body` property: one `<div>` per line, `<div><br></div>` for blank lines. */
export function textToHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines.map((l) => (l === "" ? "<div><br></div>" : `<div>${preserveSpaces(escapeHtml(l))}</div>`)).join("");
}

/** Title + body as one HTML document body: the first block becomes the note title (`<h1>`). */
export function titleAndBodyToHtml(title: string, body: string): string {
  const head = `<div><h1>${escapeHtml(title.replace(/\s*\n\s*/g, " "))}</h1></div>`;
  return body === "" ? head : head + textToHtml(body);
}
