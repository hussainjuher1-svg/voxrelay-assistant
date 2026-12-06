import { estimateTokens } from "@/server/lib/tokens";
import { assistantConfig } from "@/server/assistant/config";

/**
 * Structure-aware chunking (§9):
 * - split on headings first, then paragraphs
 * - target 500–800 tokens, overlap 10–15%
 * - never split inside a table row or a numbered list item
 * - store heading_path (e.g. "Cancellation > Late cancellation")
 */

export type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list_item"; text: string }
  | { kind: "table_row"; text: string };

export type ChunkDraft = {
  ordinal: number;
  headingPath: string;
  content: string;
  tokenCount: number;
};

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const LIST_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const SECTION_NUM_RE = /^(\d+(?:\.\d+)+|\d+)\.?\s+\S/;

/** Detect headings in plain text: markdown #, ALL-CAPS, or section numbers. */
function detectHeading(line: string): number | null {
  const md = line.match(HEADING_RE);
  if (md) return md[1]!.length;
  const t = line.trim();
  if (!t || t.length > 70) return null;
  if (TABLE_ROW_RE.test(t) || LIST_RE.test(t)) return null;
  if (t.endsWith(".") || t.endsWith(",")) return null;
  if (SECTION_NUM_RE.test(t) && t === t.toUpperCase() && /[A-Z]/.test(t)) return 2;
  if (SECTION_NUM_RE.test(t) && t.split(/\s+/).length <= 8) return 2;
  if (t === t.toUpperCase() && /[A-Z]/.test(t) && t.length <= 60) return 1;
  return null;
}

export function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];

  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ kind: "paragraph", text: para.join("\n").trim() });
      para = [];
    }
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (line.trim() === "") {
      flushPara();
      continue;
    }
    if (TABLE_ROW_RE.test(line)) {
      flushPara();
      blocks.push({ kind: "table_row", text: line.trim() });
      continue;
    }
    if (LIST_RE.test(line)) {
      flushPara();
      blocks.push({ kind: "list_item", text: line.trim() });
      continue;
    }
    const level = detectHeading(line);
    if (level !== null) {
      flushPara();
      const textOnly = line.replace(HEADING_RE, "$2").trim();
      blocks.push({ kind: "heading", level, text: textOnly });
      continue;
    }
    para.push(line.trim());
  }
  flushPara();
  return blocks;
}

function blockTokens(b: Block): number {
  // headings count their full line; table rows keep separators
  return estimateTokens(b.text);
}

function headingPathFor(
  stack: Array<{ level: number; text: string }>,
): string {
  return stack.map((s) => s.text).join(" > ");
}

export type ChunkOptions = {
  targetMin?: number;
  targetMax?: number;
  /** percent of overlap between consecutive chunks (10–15) */
  overlapPct?: number;
};

export function chunkText(text: string, opts: ChunkOptions = {}): ChunkDraft[] {
  const targetMin =
    opts.targetMin ?? assistantConfig.ingest.chunkTargetMinTokens;
  const targetMax =
    opts.targetMax ?? assistantConfig.ingest.chunkTargetMaxTokens;
  const overlapPct = Math.min(
    15,
    Math.max(10, opts.overlapPct ?? assistantConfig.ingest.chunkOverlapPct),
  );

  const blocks = parseBlocks(text);
  // Pack to a reduced ceiling so final content (blocks + ~overlapPct% tail
  // from the previous chunk) still lands in the 500–800 window.
  const packMax = Math.floor((targetMax * (100 - overlapPct)) / 100);
  const headingStack: Array<{ level: number; text: string }> = [];
  // heading path per block index
  const paths: string[] = [];
  {
    const tmp: Array<{ level: number; text: string }> = [];
    for (const b of blocks) {
      if (b.kind === "heading") {
        while (tmp.length > 0 && tmp[tmp.length - 1]!.level >= b.level) {
          tmp.pop();
        }
        tmp.push({ level: b.level, text: b.text });
      }
      paths.push(headingPathFor(tmp));
    }
    // reset for packing walk (reuse same logic)
    for (const h of tmp) void h;
  }

  type Packed = { blocks: Block[]; path: string; tokens: number };
  const packed: Packed[] = [];
  let cur: Packed = { blocks: [], path: "", tokens: 0 };

  const close = () => {
    if (cur.blocks.length > 0) {
      packed.push(cur);
      cur = { blocks: [], path: "", tokens: 0 };
    }
  };

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const bt = blockTokens(b);
    if (cur.blocks.length > 0 && cur.tokens + bt > packMax) {
      if (cur.tokens >= targetMin) {
        close();
      } else {
        // adding would overshoot but we're under targetMin: keep filling
        // (atomic blocks may exceed packMax alone — never split rows/items)
      }
    }
    if (cur.blocks.length === 0) {
      cur.path = paths[i] ?? "";
    }
    cur.blocks.push(b);
    cur.tokens += bt;
    if (cur.tokens >= packMax) {
      close();
    }
  }
  close();

  // Overlap (§9): tail of the previous chunk, ~overlapPct% of its length,
  // cut at a LINE boundary so table rows and list items are never split.
  const rendered: string[] = [];
  const withOverlap: ChunkDraft[] = [];
  for (let ci = 0; ci < packed.length; ci++) {
    const p = packed[ci]!;
    const base = p.blocks.map((b) => b.text).join("\n");
    let prefix = "";
    if (ci > 0) {
      prefix = tailOverlap(rendered[ci - 1]!, overlapPct);
    }
    const content = prefix ? `${prefix}\n${base}` : base;
    rendered.push(content);
    withOverlap.push({
      ordinal: ci,
      headingPath: p.path,
      content,
      tokenCount: estimateTokens(content),
    });
  }

  void headingStack;
  return withOverlap;
}

/**
 * Last ~pct% of `text` (spec: 10–15%), assembled from WHOLE lines so table
 * rows and list items are never split; the crossing paragraph is trimmed at
 * a word boundary to land inside the target window.
 */
export function tailOverlap(text: string, pct: number): string {
  const len = text.length;
  const target = Math.ceil((len * pct) / 100);
  const upper = Math.ceil((len * Math.min(15, pct + 3)) / 100);
  if (target < 20 || len <= target + 20) return "";

  const lines = text.split("\n");
  const tail: string[] = [];
  let acc = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const cost = line.length + 1;
    if (acc + cost <= target) {
      tail.unshift(line);
      acc += cost;
      continue;
    }
    const isAtomic =
      /^\s*\|.*\|\s*$/.test(line) ||
      /^\s*(?:[-*•]|\d+[.)])\s+/.test(line);
    if (isAtomic) {
      // rows/items stay whole — include only if we remain <= 15%
      if (acc + cost <= upper) {
        tail.unshift(line);
        acc += cost;
      }
      break;
    }
    // plain paragraph/heading: take its trailing part at a word boundary
    const remain = target - acc;
    if (remain >= 20) {
      const start = Math.max(0, line.length - remain);
      let cut = start;
      while (cut < line.length && line[cut] !== " ") cut++;
      const piece = line.slice(cut).trim();
      if (piece.length >= 10) {
        tail.unshift(piece);
        acc += piece.length + 1;
      }
    }
    break;
  }

  const out = tail.join("\n");
  if (acc < target * 0.5 || out.length === 0 || out.length > len / 2) return "";
  return out;
}

/** Contextual embedding text (§9): title + heading path + content. */
export function contentForEmbedding(
  title: string,
  headingPath: string,
  content: string,
): string {
  return [title, headingPath, content].filter(Boolean).join("\n");
}
