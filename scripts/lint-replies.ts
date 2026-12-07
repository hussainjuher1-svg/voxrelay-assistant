/**
 * R6.3 — the reply lint.
 *
 * Three classes of sentence must never reach a user, and none of them can be
 * caught by a transcript test because they depend on how two strings are joined:
 *
 *   1. a reply that ENDS in a dash or an ellipsis — "Let me put that differently
 *      —" was shipped exactly like this when the rephrase it promised was empty;
 *   2. a lead-in glued to nothing ("Still on this one: " with no question);
 *   3. a sentence with a broken join — doubled punctuation (".."), a comma left
 *      dangling after a colon, or two sentence-enders in a row.
 *
 * It scans three sources, because a bad reply can be born in any of them:
 *   - every string literal in src/ that a user could see (variants, leads, copy)
 *   - every assistant line in evals/golden/*.jsonl and *.snapshot.jsonl
 *   - the live replies of a fixed 40-turn dialogue (the "smoke transcript"),
 *     which is where a bad join between two good strings actually appears
 *
 *   npm run lint:replies          # report
 *   npm run lint:replies -- --ci  # exit 1 on any hit
 */
import "dotenv/config";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { freshState, runDialog } from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";
import { knowledgeReply } from "../src/server/assistant/knowledge/answer";

type Hit = { where: string; text: string; rule: string };

const RULES: Array<{ id: string; test: (s: string) => boolean }> = [
  {
    id: "ends-in-dash",
    // a reply that trails off: "Let me put that differently —", "Updated. Next: -"
    test: (s) => /(?:—|–|\s-\s*|\s-)$/.test(s.trim()),
  },
  {
    id: "empty-lead",
    // a lead-in followed by nothing at all
    test: (s) => /^[A-Z][^.!?]{0,40}[:—]\s*$/.test(s.trim()),
  },
  {
    id: "dangling-lead",
    // "Still on this one:" then a non-question is how the empty rephrase looked
    test: (s) => /^(?:Still on this one|Same question|Let me put that differently)\s*:\s*(?![^\n]*\?)/i.test(s.trim()) &&
      !/\?/.test(s),
  },
  { id: "double-ender", test: (s) => /[.!?]\s*[.!?](?:\s|$)/.test(s) },
  { id: "colon-then-nothing", test: (s) => /:\s*[.,;]/.test(s) },
];

/** User-visible string literals in src: variants, leads, reply copy. */
function scanLiterals(root: string): Hit[] {
  const hits: Hit[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(name)) continue;
      const raw = readFileSync(full, "utf8");
      /* comments are prose, not shipped copy — and the comment that explains
       * this lint quotes the bad sentence on purpose */
      const src = raw
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      /* string literals that look like sentences, not code or css */
      for (const m of src.matchAll(/"((?:[^"\\\n]|\\.){12,200})"/g)) {
        const text = m[1]!
          .replace(/\\n/g, "\n")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
        if (!/[a-z]{3,}/i.test(text)) continue;
        if (/^[a-z-]+$/.test(text)) continue; // ids, class names, keys
        if (/^(?:use|next|react|node|https?|\/|[A-Z_]+$)/.test(text)) continue;
        // code fragments that happen to sit between quotes
        if (/[(){}\[\];=<>`|]|\?\?|=>|&&|\|\||\.\.\./.test(text)) continue;
        // a literal is only half a reply; only the rules that can be judged
        // without its other half apply here
        for (const rule of RULES.filter((r) => r.id === "ends-in-dash" || r.id === "double-ender")) {
          if (rule.test(text)) hits.push({ where: `${path.relative(root, full)}`, text, rule: rule.id });
        }
      }
    }
  };
  walk(path.join(root, "src"));
  return hits;
}

/** Assistant lines in the golden files. */
function scanGoldens(root: string): Hit[] {
  const hits: Hit[] = [];
  const dir = path.join(root, "evals", "golden");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
    const lines = readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const reply = typeof row.reply === "string" ? row.reply : typeof row.assistant === "string" ? row.assistant : "";
      for (const rule of RULES) {
        if (rule.test(reply)) hits.push({ where: `evals/golden/${file}`, text: reply, rule: rule.id });
      }
    }
  }
  return hits;
}

/**
 * The live smoke transcript: the shapes that produced garbage joins.
 * Kept short on purpose — it is a lint pass, not the eval.
 */
const SMOKE: string[] = [
  "hi",
  "how do i book an interpreter",
  "yes bro",
  "i mean yes i want",
  "book a video interpreter",
  "repeat",
  "English and Bengali",
  "20 dec 2pm",
  "probe@example.com",
  "30 minutes",
  "yes",
  "skip",
  "skip",
  "yes",
  "yes",
  "yes",
  "yeah",
  "what about phone?",
  "no i meant translation",
  "this is useless",
  "i need help",
  "ahhhhhh",
  "my booking",
  "cancel",
  "no",
  "what is interpretation",
  "repeat",
  "in short",
  "how much does it cost",
  "thanks",
  "no thanks",
  "ok",
  "video",
  "tomorrow",
  "3pm",
  "1 hour",
  "nope@",
  "yes please",
  "start over",
  "bye",
];

async function scanTranscript(): Promise<Hit[]> {
  const hits: Hit[] = [];
  const deps = {
    store: new MemoryBookingStore(),
    rateLimiter: { allow: () => true },
    knowledge: (q: string, prev?: string) => {
      const a = knowledgeReply(q, prev);
      return a ? { text: a.text, debug: a.debug } : null;
    },
    handoff: async () => ({ ticket: "lint" }),
  } as never;
  let state = freshState();
  let last = "";
  for (const [i, turn] of SMOKE.entries()) {
    const out = await runDialog(
      {
        text: turn,
        historyUser: [turn],
        lastAssistant: last,
        state,
        conversationId: "11111111-1111-4111-8111-111111111111",
      },
      deps,
    );
    state = out.state;
    const text = (out as { text?: string }).text ?? "";
    last = text;
    for (const rule of RULES) {
      if (rule.test(text)) hits.push({ where: `transcript turn ${i + 1} ("${turn}")`, text, rule: rule.id });
    }
  }
  return hits;
}

async function main(): Promise<void> {
  const root = process.cwd();
  const hits = [...scanLiterals(root), ...scanGoldens(root), ...(await scanTranscript())];
  const ci = process.argv.includes("--ci");

  if (hits.length === 0) {
    console.log(`reply lint: clean — ${RULES.length} rules, ${SMOKE.length} transcript turns, literals + goldens`);
    return;
  }
  for (const h of hits) {
    console.log(`✗ ${h.rule} in ${h.where}\n    ${JSON.stringify(h.text.slice(0, 160))}`);
  }
  console.log(`\nreply lint: ${hits.length} problem(s)`);
  if (ci) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
