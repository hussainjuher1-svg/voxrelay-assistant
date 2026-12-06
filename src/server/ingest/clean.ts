/**
 * Text cleaning for ingestion (§9):
 * - Unicode NFC normalization
 * - strip repeated headers/footers (lines that repeat across the document)
 * - drop markdown table separator rows
 * - collapse whitespace, keep one blank line between blocks
 * - preserve headings, lists and tables as readable text
 */

const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

/** Lines repeated here many times are treated as page furniture. */
const HEADER_FOOTER_MIN_REPEATS = 3;
const HEADER_FOOTER_MAX_LEN = 100;

function normalizeLine(line: string): string {
  return line.replace(/\s+/g, " ").trim().toLowerCase();
}

function isPlainContentLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  // furniture candidates are plain text lines: not headings, lists, tables
  if (/^#{1,6}\s/.test(t)) return false;
  if (/^\s*[-*•]\s+/.test(t)) return false;
  if (/^\s*\d+[.)]\s+/.test(t)) return false;
  if (t.startsWith("|")) return false;
  return true;
}

export function cleanText(raw: string): string {
  // 1. Unicode NFC
  let text = raw.normalize("NFC");

  // 2. normalize newlines
  text = text.replace(/\r\n?/g, "\n");

  const lines = text.split("\n");

  // 3. repeated header/footer detection
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (!isPlainContentLine(line)) continue;
    const n = normalizeLine(line);
    if (!n || n.length > HEADER_FOOTER_MAX_LEN) continue;
    counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const furniture = new Set(
    [...counts.entries()]
      .filter(
        ([, c]) =>
          c >= HEADER_FOOTER_MIN_REPEATS &&
          // must appear on many distinct "pages" — with no page info post-merge
          // we rely on frequency alone (ASSUMPTION)
          true,
      )
      .map(([n]) => n),
  );

  const kept: string[] = [];
  for (const line of lines) {
    if (TABLE_SEP_RE.test(line)) continue;
    if (isPlainContentLine(line)) {
      const n = normalizeLine(line);
      if (furniture.has(n)) continue;
    }
    // trailing whitespace per line
    kept.push(line.replace(/[ \t]+$/, ""));
  }

  // 4. collapse runs of blank lines to one; trim edges
  const out: string[] = [];
  let blank = false;
  for (const line of kept) {
    if (line.trim() === "") {
      if (blank) continue;
      blank = true;
      out.push("");
    } else {
      blank = false;
      out.push(line);
    }
  }
  while (out.length > 0 && out[0] === "") out.shift();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();

  return out.join("\n");
}
