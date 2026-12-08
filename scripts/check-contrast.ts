/**
 * Contrast checker for every colour pair the UI actually uses.
 *
 * Run: npx tsx scripts/check-contrast.ts
 *
 * This is not a linter for "all 16M combos". It reads the tokens straight out of
 * src/styles/tokens.css (so it can never drift from the stylesheet), resolves
 * the alias chains (--accent → --clay-500), and checks the pairs that appear on
 * screen, once per theme, against WCAG AA:
 *
 *   body text        4.5 : 1
 *   large text (>=24px, or >=18.66px bold)   3 : 1
 *   UI component boundary / focus ring       3 : 1
 *
 * Exit 1 if any pair fails, so it can gate a build.
 */
import { readFileSync } from "node:fs";

type Rgb = [number, number, number];

const CSS = readFileSync("src/styles/tokens.css", "utf8");

/**
 * Pull `--name: value;` pairs out of the block that starts at `selector`.
 * Brace-aware rather than "find the next newline-brace": a naive search for
 * "\n}" matched nothing in this file (the closing brace follows an indented
 * line), so every theme silently parsed the SAME first block and reported
 * identical numbers for all three. A contrast report that is quietly measuring
 * one theme three times is worse than no report.
 */
function readBlock(selector: string): Record<string, string> {
  /* The selector ALSO appears in the file's doc comment, so find the line that
   * actually opens a rule: the selector followed only by whitespace and `{`. */
  const rule = new RegExp(`^${selector.replace(/[[\]"]/g, "\\$&")}\\s*\\{`, "m");
  const match = rule.exec(CSS);
  if (!match) throw new Error(`tokens.css has no ${selector} rule`);
  const start = match.index;
  const open = CSS.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < CSS.length; i++) {
    if (CSS[i] === "{") depth++;
    else if (CSS[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error(`unbalanced braces after ${selector}`);
  const body = CSS.slice(open + 1, end);
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  if (Object.keys(out).length === 0) throw new Error(`${selector} parsed to zero tokens`);
  return out;
}

function hex(v: string): Rgb | null {
  const m = /^#([0-9a-f]{6})$/i.exec(v.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Resolve a token (following var(--x) chains) to an RGB, or null if it is not a flat hex. */
function resolve(tokens: Record<string, string>, name: string, depth = 0): Rgb | null {
  if (depth > 12) return null;
  const raw = tokens[name];
  if (!raw) return null;
  const direct = hex(raw);
  if (direct) return direct;
  const ref = /^var\(--([\w-]+)\)$/.exec(raw.trim());
  if (ref) return resolve(tokens, ref[1], depth + 1);
  return null;
}

function component(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
function luminance([r, g, b]: Rgb): number {
  return 0.2126 * component(r) + 0.7152 * component(g) + 0.0722 * component(b);
}
function ratio(a: Rgb, b: Rgb): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

type Pair = { fg: string; bg: string; kind: "body" | "large" | "ui"; use: string };

/** Every foreground/background combination the interface puts on screen. */
const PAIRS: Pair[] = [
  { fg: "text", bg: "bg", kind: "body", use: "body text on the page" },
  { fg: "text", bg: "surface", kind: "body", use: "body text on a card" },
  { fg: "text-body", bg: "bg", kind: "body", use: "reply text on the page" },
  { fg: "text-body", bg: "surface", kind: "body", use: "reply text on a card" },
  { fg: "text-secondary", bg: "bg", kind: "body", use: "secondary labels" },
  { fg: "text-secondary", bg: "surface", kind: "body", use: "secondary on a card" },
  { fg: "text-muted", bg: "bg", kind: "body", use: "timestamps, placeholders" },
  /* A button label is NOT "large text": WCAG counts large as >=24px, or
   * >=18.66px BOLD. The Send button sets 14-16px semibold, so 4.5:1 applies.
   * Classifying these as "large" (3:1) is how a palette ships that fails AA on
   * its most important control — which is what the A/B comparison found:
   * #C4623E gives 3.92:1, #B5552F gives 4.71:1. */
  { fg: "text-on-accent", bg: "accent", kind: "body", use: "primary button label" },
  { fg: "text-on-accent", bg: "accent-hover", kind: "body", use: "button label, hover" },
  { fg: "link", bg: "bg", kind: "body", use: "inline links" },
  { fg: "link", bg: "surface", kind: "body", use: "links on a card" },
  { fg: "accent", bg: "bg", kind: "ui", use: "focus ring / accent border" },
  { fg: "accent", bg: "surface", kind: "ui", use: "accent rule on a card" },
  { fg: "accent-active", bg: "accent-tint", kind: "body", use: "selected chip label" },
  { fg: "source", bg: "source-bg", kind: "body", use: "source chip text" },
  { fg: "source", bg: "surface", kind: "body", use: "source label on a card" },
  { fg: "success", bg: "bg", kind: "body", use: "saved / confirmed" },
  { fg: "warning", bg: "bg", kind: "body", use: "warnings" },
  { fg: "warning", bg: "warning-bg", kind: "body", use: "warning banner" },
  { fg: "danger", bg: "bg", kind: "body", use: "medical refusal / error" },
  { fg: "danger", bg: "danger-bg", kind: "body", use: "error banner" },
  { fg: "text", bg: "surface-sunken", kind: "body", use: "hover row" },
  { fg: "text", bg: "surface-selected", kind: "body", use: "selected row" },
  { fg: "text-secondary", bg: "surface-sunken", kind: "body", use: "label on a sunken row" },
];

const THEMES = ["[data-theme=\"light\"]", "[data-theme=\"dark\"]", "[data-theme=\"high-contrast\"]"];
const THRESHOLDS = { body: 4.5, large: 3, ui: 3 } as const;

let failures = 0;
let checked = 0;

for (const theme of THEMES) {
  /* light shares the :root block */
  const tokens = theme.includes("light") && !theme.includes("contrast")
    ? { ...readBlock(":root"), ...readBlock(theme) }
    : readBlock(theme);
  const label = theme.replace(/\[data-theme="|"\]/g, "");
  console.log(`\n${label}`);
  for (const pair of PAIRS) {
    const fg = resolve(tokens, pair.fg);
    const bg = resolve(tokens, pair.bg);
    if (!fg || !bg) {
      console.log(`  ?  ${pair.fg} on ${pair.bg} — unresolved`);
      failures++;
      continue;
    }
    const r = ratio(fg, bg);
    const need = THRESHOLDS[pair.kind];
    const ok = r >= need;
    checked++;
    if (!ok) failures++;
    console.log(
      `  ${ok ? "PASS" : "FAIL"}  ${r.toFixed(2).padStart(5)} : 1  (need ${need})  ${pair.fg} on ${pair.bg} — ${pair.use}`,
    );
  }
}

console.log(`\n${checked} pairs checked, ${failures} problem(s).`);
if (failures > 0) process.exit(1);
