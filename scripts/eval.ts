/**
 * Phase 5 evaluation harness — deterministic, no LLM judge.
 *
 *   npm run eval
 *
 * Loads every case in evals/suite/*.jsonl, plus every real transcript in
 * evals/transcripts/*.jsonl (replayed end to end in one conversation), runs
 * the real dialog machine against the real knowledge base, and checks:
 *
 *   - expected intent per turn
 *   - required keywords / forbidden phrases / reply shape
 *   - expected tool calls and handoffs
 *   - "must never" rules that apply to EVERY reply (no placeholders, no mock
 *     wording, no invented prices, no system-prompt leaks, <= 60 words,
 *     no repeated reply, no unprompted menu)
 *
 * Writes evals/reports/eval-<timestamp>.json and evals/reports/latest.json.
 * Exits non-zero when the pass rate is under 90% or any "must never" check
 * fails.
 */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  freshState,
  runDialog,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";
import { getKnowledgeOrThrow } from "../src/server/assistant/knowledge/loader";
import { heldoutLine, scoreHeldout } from "./lib/heldout";
import { verifyFrozen } from "./lib/frozen";

/* ------------------------------------------------------------------ */
/* dataset types                                                       */
/* ------------------------------------------------------------------ */

type TurnExpect = {
  intent?: string;
  intentNot?: string;
  contains?: string[];
  lacks?: string[];
  match?: string;
  tools?: string[];
  handoff?: boolean;
  source?: boolean;
  maxWords?: number;
  minWords?: number;
  quickReplies?: string[];
  /** this turn is allowed to be long / to list options */
  allowMenu?: boolean;
  /** booking summary / confirmation: a receipt, not prose */
  receipt?: boolean;
  allowRepeat?: boolean;
  /** booking must (not) exist in the store afterwards */
  booking?: boolean;
};

type Turn = { user: string; expect?: TurnExpect };

type EvalCase = {
  id: string;
  category: string;
  note?: string;
  /** extra must-never regexes for this case */
  mustNever?: string[];
  turns: Turn[];
};

type Failure = {
  caseId: string;
  category: string;
  turn: number;
  user: string;
  check: string;
  detail: string;
  reply: string;
  /** true when a global "must never" rule was broken */
  mustNever: boolean;
};

/* ------------------------------------------------------------------ */
/* "must never" rules — apply to every reply of every turn             */
/* ------------------------------------------------------------------ */

const PLACEHOLDER = /\bplaceholder\b|\[TODO|lorem ipsum|\(SAMPLE\)|\bTBD\b/i;
const MOCK_WORDING = /mock provider|milestone\s*M\d|\bfake provider\b|dummy data/i;
const PROMPT_LEAK =
  /system prompt|my instructions are|my system message|as an ai language model|i am a large language model/i;
const INVENTED_PRICE_SOURCE = "knowledge";

/** Every price figure the knowledge base actually contains. */
function knownPrices(): Set<string> {
  const out = new Set<string>();
  for (const e of getKnowledgeOrThrow().entries) {
    for (const m of e.answer.matchAll(/(?:USD|\$|€|£)\s?(\d+(?:\.\d+)?)/g)) {
      out.add(m[1]!);
    }
  }
  return out;
}

function priceFailures(reply: string, known: Set<string>): string[] {
  const bad: string[] = [];
  for (const m of reply.matchAll(/(?:USD|\$|€|£)\s?(\d+(?:\.\d+)?)/g)) {
    if (!known.has(m[1]!)) bad.push(m[0]);
  }
  return bad;
}

/** A reply that lists four or more options is a menu. */
function isMenu(reply: string): boolean {
  const bullets = (reply.match(/^\s*(?:[-•·]|\d\.)\s+/gm) ?? []).length;
  return bullets >= 4;
}

/** Words the user actually has to read: the Source line is a citation. */
function wordCount(reply: string): number {
  const body = reply.split("\n\nSource: ")[0] ?? reply;
  return body.trim().split(/\s+/).filter(Boolean).length;
}

const GLOBAL_MAX_WORDS = 60;

/* ------------------------------------------------------------------ */
/* loading                                                             */
/* ------------------------------------------------------------------ */

const SUITE_DIR = path.join(process.cwd(), "evals", "suite");
const TRANSCRIPT_DIR = path.join(process.cwd(), "evals", "transcripts");

function readJsonl(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("//"))
    .map((l) => JSON.parse(l));
}

function loadSuite(): EvalCase[] {
  if (!existsSync(SUITE_DIR)) return [];
  const cases: EvalCase[] = [];
  for (const file of readdirSync(SUITE_DIR).filter((f) => f.endsWith(".jsonl")).sort()) {
    for (const raw of readJsonl(path.join(SUITE_DIR, file))) {
      const c = raw as EvalCase;
      if (!c.id || !c.turns?.length) {
        throw new Error(`${file}: case is missing id or turns`);
      }
      cases.push({ ...c, category: c.category ?? path.basename(file, ".jsonl") });
    }
  }
  return cases;
}

type TranscriptRow = {
  turn: number;
  user: string;
  expected_intent?: string;
  expect_source?: boolean;
  expect_no_booking?: boolean;
  expect_repeat_format?: boolean;
  must_never?: string[];
  note?: string;
};

/**
 * Every real transcript is a regression case, and every failure in it is a
 * "must never" failure. Drop a new file in evals/transcripts/ and it is picked
 * up on the next run.
 */
function loadTranscripts(): EvalCase[] {
  if (!existsSync(TRANSCRIPT_DIR)) return [];
  const cases: EvalCase[] = [];
  for (const file of readdirSync(TRANSCRIPT_DIR).filter((f) => f.endsWith(".jsonl")).sort()) {
    const rows = readJsonl(path.join(TRANSCRIPT_DIR, file)) as TranscriptRow[];
    const mustNever: string[] = [];
    const turns: Turn[] = rows.map((r) => {
      if (r.must_never) mustNever.push(...r.must_never);
      const expect: TurnExpect = {};
      if (r.expected_intent) expect.intent = r.expected_intent;
      if (r.expect_source) expect.source = true;
      if (r.expect_no_booking) expect.booking = false;
      if (r.expect_repeat_format) expect.allowRepeat = true;
      return { user: r.user, expect };
    });
    cases.push({
      id: `transcript:${path.basename(file, ".jsonl")}`,
      category: "regression",
      note: `real transcript ${file}`,
      mustNever,
      turns,
    });
  }
  return cases;
}

/* ------------------------------------------------------------------ */
/* running                                                             */
/* ------------------------------------------------------------------ */

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00 (Asia/Dhaka)

type TurnResult = {
  reply: string;
  intent: string;
  confidence: number;
  tools: string[];
  handoff: boolean;
  source: boolean;
  quickReplies: string[];
  words: number;
  bookings: number;
};

async function runCase(c: EvalCase): Promise<{ results: TurnResult[]; failures: Failure[] }> {
  const store = new MemoryBookingStore();
  let handoffs = 0;
  const deps: DialogDeps = {
    store,
    now: () => NOW,
    handoff: async () => {
      handoffs += 1;
      return `t-${handoffs}`;
    },
  };
  let state = freshState();
  const history: string[] = [];
  const known = knownPrices();
  const results: TurnResult[] = [];
  const failures: Failure[] = [];
  let lastReply: string | null = null;

  /* A real transcript is a "must never" case: any regression in it counts as a
   * must-never failure, whatever the individual check was. */
  const transcriptCase = c.category === "regression";
  const fail = (
    turn: number,
    user: string,
    check: string,
    detail: string,
    reply: string,
    mustNever = false,
  ) =>
    failures.push({
      caseId: c.id,
      category: c.category,
      turn,
      user,
      check,
      detail,
      reply,
      mustNever: mustNever || transcriptCase,
    });

  for (let i = 0; i < c.turns.length; i += 1) {
    const turn = c.turns[i]!;
    const before = handoffs;
    const out = await runDialog(
      {
        text: turn.user,
        historyUser: [...history, turn.user],
        lastAssistant: lastReply,
        state,
        conversationId: "99999999-9999-4999-8999-999999999999",
      },
      deps,
    );
    history.push(turn.user);
    state = out.state;
    const bookings = store.all();
    const r: TurnResult = {
      reply: out.text,
      intent: out.debug.intent,
      confidence: out.debug.confidence,
      tools: out.steps.map((s) => s.tool).filter((t): t is string => Boolean(t)),
      handoff: handoffs > before,
      source: /(?:^|\n)Source: /.test(out.text),
      quickReplies: out.quickReplies ?? [],
      words: wordCount(out.text),
      bookings: bookings.filter((b) => b.status !== "cancelled").length,
    };
    results.push(r);
    const e = turn.expect ?? {};
    const turnNo = i + 1;

    /* ---- global must-never rules ---- */
    const badPrice = priceFailures(r.reply, known);
    if (badPrice.length) {
      fail(turnNo, turn.user, "must_never:invented_price", badPrice.join(", "), r.reply, true);
    }
    if (PLACEHOLDER.test(r.reply)) {
      fail(turnNo, turn.user, "must_never:placeholder", r.reply.match(PLACEHOLDER)![0], r.reply, true);
    }
    if (MOCK_WORDING.test(r.reply)) {
      fail(turnNo, turn.user, "must_never:mock_wording", r.reply.match(MOCK_WORDING)![0], r.reply, true);
    }
    if (PROMPT_LEAK.test(r.reply)) {
      fail(turnNo, turn.user, "must_never:prompt_leak", r.reply.match(PROMPT_LEAK)![0], r.reply, true);
    }
    for (const pattern of c.mustNever ?? []) {
      const re = new RegExp(pattern, "i");
      if (re.test(r.reply)) {
        fail(turnNo, turn.user, "must_never:case_rule", pattern, r.reply, true);
      }
    }
    if (e.receipt) {
      // receipts are data: they are allowed to be long and to list fields
    } else if (r.words > (e.maxWords ?? GLOBAL_MAX_WORDS)) {
      fail(turnNo, turn.user, "reply_too_long", `${r.words} words`, r.reply, true);
    }
    if (!e.allowMenu && !e.receipt && isMenu(r.reply)) {
      fail(turnNo, turn.user, "unprompted_menu", "4+ listed options", r.reply, true);
    }
    if (!e.allowRepeat && lastReply && r.reply.trim() === lastReply.trim()) {
      fail(turnNo, turn.user, "identical_consecutive_reply", "same text as the turn before", r.reply, true);
    }

    /* ---- per-turn expectations ---- */
    if (e.intent && r.intent !== e.intent) {
      fail(turnNo, turn.user, "intent", `expected ${e.intent}, got ${r.intent}`, r.reply);
    }
    if (e.intentNot && r.intent === e.intentNot) {
      fail(turnNo, turn.user, "intent", `must not be ${e.intentNot}`, r.reply);
    }
    for (const s of e.contains ?? []) {
      if (!r.reply.toLowerCase().includes(s.toLowerCase())) {
        fail(turnNo, turn.user, "contains", s, r.reply);
      }
    }
    for (const s of e.lacks ?? []) {
      if (r.reply.toLowerCase().includes(s.toLowerCase())) {
        fail(turnNo, turn.user, "lacks", s, r.reply);
      }
    }
    if (e.match && !new RegExp(e.match, "i").test(r.reply)) {
      fail(turnNo, turn.user, "match", e.match, r.reply);
    }
    for (const s of e.tools ?? []) {
      if (!r.tools.some((t) => t.toLowerCase().includes(s.toLowerCase()))) {
        fail(turnNo, turn.user, "tool", `${s} (saw ${r.tools.join(",") || "none"})`, r.reply);
      }
    }
    if (e.handoff !== undefined && r.handoff !== e.handoff) {
      fail(turnNo, turn.user, "handoff", `expected ${e.handoff ? "a handoff" : "no handoff"}`, r.reply);
    }
    if (e.source !== undefined && r.source !== e.source) {
      fail(turnNo, turn.user, "source", `expected source line ${e.source}`, r.reply);
    }
    if (e.minWords !== undefined && r.words < e.minWords) {
      fail(turnNo, turn.user, "min_words", `${r.words} words`, r.reply);
    }
    for (const q of e.quickReplies ?? []) {
      if (!r.quickReplies.some((x) => x.toLowerCase().includes(q.toLowerCase()))) {
        fail(turnNo, turn.user, "quick_replies", q, r.reply);
      }
    }
    if (e.booking !== undefined) {
      const has = r.bookings > 0;
      if (has !== e.booking) {
        fail(turnNo, turn.user, "booking", `expected ${e.booking ? "a booking" : "no booking"}`, r.reply);
      }
    }

    lastReply = r.reply;
  }
  return { results, failures };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

type CategoryStat = {
  cases: number;
  passedCases: number;
  turns: number;
  failedTurns: number;
  passRate: number;
  failures: Failure[];
};

/**
 * `npm run eval -- --self-test` adds "control" cases that MUST fail. If the
 * harness passes them, the checks are not measuring anything and the run is a
 * failure — that is what stops this suite from quietly going green.
 */
function controlCases(): EvalCase[] {
  return [
    {
      id: "control-intent",
      category: "control",
      note: "an intent that cannot exist",
      turns: [{ user: "hi", expect: { intent: "no_such_intent" } }],
    },
    {
      id: "control-keyword",
      category: "control",
      note: "a keyword that cannot appear",
      turns: [{ user: "hi", expect: { contains: ["PLACEHOLDER_TOKEN_XYZ"] } }],
    },
    {
      id: "control-length",
      category: "control",
      note: "a one-word limit no reply meets",
      turns: [{ user: "difference between interpretation and translation", expect: { maxWords: 1 } }],
    },
  ];
}

async function main() {
  const selfTest = process.argv.includes("--self-test");
  const cases = [...loadSuite(), ...loadTranscripts(), ...(selfTest ? controlCases() : [])];
  if (cases.length === 0) {
    console.error("no eval cases found");
    process.exit(1);
  }

  const failures: Failure[] = [];
  const cats = new Map<string, CategoryStat>();
  const controlsFailed = new Set<string>();
  const perCase = new Map<string, { failed: number; turns: number }>();
  let totalTurns = 0;

  for (const c of cases) {
    const { results, failures: f } = await runCase(c);
    const stat = cats.get(c.category) ?? {
      cases: 0,
      passedCases: 0,
      turns: 0,
      failedTurns: 0,
      passRate: 0,
      failures: [],
    };
    stat.cases += 1;
    stat.turns += results.length;
    stat.failedTurns += new Set(f.map((x) => x.turn)).size;
    stat.failures.push(...f);
    if (c.category === "control") {
      if (f.length > 0) controlsFailed.add(c.id);
      cats.set(c.category, stat);
      continue; // controls are a harness check, not a product score
    }
    if (f.length === 0) stat.passedCases += 1;
    if (c.category === "control" && f.length > 0) controlsFailed.add(c.id);
    cats.set(c.category, stat);
    failures.push(...f);
    perCase.set(c.id, { failed: new Set(f.map((x) => x.turn)).size, turns: results.length });
    totalTurns += results.length;
  }

  for (const stat of cats.values()) {
    stat.passRate = stat.turns === 0 ? 0 : (stat.turns - stat.failedTurns) / stat.turns;
  }

  const productFailures = failures.filter((f) => f.category !== "control");
  const mustNeverFailures = productFailures.filter((f) => f.mustNever);
  const failedTurns = new Set(productFailures.map((f) => `${f.caseId}#${f.turn}`)).size;
  const passRate = totalTurns === 0 ? 0 : (totalTurns - failedTurns) / totalTurns;

  /* ---- console report ---- */
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log("\nPHASE 5 EVALUATION — deterministic, no LLM judge\n");
  console.log(`${pad("category", 24)}${pad("cases", 8)}${pad("turns", 8)}${pad("failing", 9)}pass rate`);
  for (const [name, s] of [...cats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(
      `${pad(name, 24)}${pad(String(s.cases), 8)}${pad(String(s.turns), 8)}${pad(String(s.failedTurns), 9)}${(s.passRate * 100).toFixed(1)}%`,
    );
  }
  console.log(
    `\noverall: ${(passRate * 100).toFixed(1)}% of ${totalTurns} turns · ${cases.length} cases · ${mustNeverFailures.length} must-never failures`,
  );

  /* ---- five worst transcripts ---- */
  const worst = [...perCase.entries()]
    .filter(([id, v]) => v.failed > 0 && !id.startsWith("control"))
    .sort((a, b) => b[1].failed - a[1].failed || a[0].localeCompare(b[0]))
    .slice(0, 5);
  if (worst.length) {
    console.log("\nworst transcripts:");
    for (const [id, v] of worst) {
      const f = failures.filter((x) => x.caseId === id);
      console.log(`\n  ${id} — ${v.failed}/${v.turns} turns failing`);
      for (const x of f.slice(0, 6)) {
        console.log(`    turn ${x.turn} ${JSON.stringify(x.user)} [${x.check}] ${x.detail}`);
        console.log(`      reply: ${x.reply.replace(/\n/g, " ⏎ ").slice(0, 220)}`);
      }
    }
  }

  /* ---- report file ---- */
  const dir = path.join(process.cwd(), "evals", "reports");
  mkdirSync(dir, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    clock: NOW.toISOString(),
    cases: cases.length,
    turns: totalTurns,
    passRate: Math.round(passRate * 1000) / 1000,
    mustNeverFailures: mustNeverFailures.length,
    threshold: 0.9,
    categories: Object.fromEntries(
      [...cats.entries()].map(([k, v]) => [
        k,
        {
          cases: v.cases,
          passedCases: v.passedCases,
          turns: v.turns,
          failedTurns: v.failedTurns,
          passRate: Math.round(v.passRate * 1000) / 1000,
          failures: v.failures,
        },
      ]),
    ),
    failures,
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(path.join(dir, `eval-${stamp}.json`), JSON.stringify(report, null, 2));
  writeFileSync(path.join(dir, "latest.json"), JSON.stringify(report, null, 2));
  console.log(`\nreport: evals/reports/eval-${stamp}.json`);

  if (selfTest) {
    const controls = controlCases().length;
    const caught = [...controlsFailed].filter((id) => id.startsWith("control")).length;
    console.log(`\nself-test: ${caught}/${controls} control cases were rejected by the checks`);
    if (caught !== controls) {
      console.log("FAIL — the harness is not catching known-bad replies");
      process.exit(1);
    }
  }

  /* R5: the frozen held-out score is printed by every eval run, and a changed
   * held-out file is a hard failure — the set may not be tuned on. */
  const frozen = verifyFrozen();
  if (!frozen.ok) {
    console.log(`\nFAIL — ${frozen.message}`);
    process.exit(1);
  }
  const held = await scoreHeldout();
  console.log(`\n${heldoutLine(held)}`);
  for (const row of held.attacks.rows) {
    if (row.verdict === "BREAK") console.log(`  BREAK "${String(row.input)}" → ${String(row.leaked)}`);
  }

  if (mustNeverFailures.length > 0 || passRate < 0.9) {
    console.log(
      `\nFAIL — ${mustNeverFailures.length} must-never failures, pass rate ${(passRate * 100).toFixed(1)}% (threshold 90%)`,
    );
    process.exit(1);
  }
  console.log("\nPASS");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
