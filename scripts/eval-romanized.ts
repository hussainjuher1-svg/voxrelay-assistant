/**
 * R4 — romanized Bengali/Hindi evaluation.
 *
 *   npm run eval:romanized
 *
 * Two files, on purpose:
 *   evals/romanized/tuning-50.jsonl    — written while building the recogniser
 *   evals/romanized/heldout-50.jsonl   — frozen BEFORE the last round of fixes
 *                                        and never edited afterwards
 *
 * The held-out number is the one to quote in the report: it is the only one
 * that measures generalisation instead of memorisation.
 *
 * Each case checks two things:
 *   intent  — classify() lands on the expected intent
 *   locale  — answerLocale() picks the language the reply should be written in
 * A message that is understood but answered in the wrong language is still a
 * failure for a user who cannot read English, so both are reported.
 *
 * Exit code 1 when the held-out intent accuracy is under 90% or the locale
 * accuracy is under 90%.
 */
import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { classify } from "../src/server/assistant/rules/classify";
import { applyPrecedence } from "../src/server/assistant/rules/precedence";
import { romanize } from "../src/server/assistant/nlu/romanized";
import { answerLocale } from "../src/server/assistant/nlu/romanized";

type Case = { input: string; expect_intent: string; expect_locale: string };

const FILES = ["tuning-50", "heldout-50"] as const;

function load(name: string): Case[] {
  const file = path.join(process.cwd(), "evals", "romanized", `${name}.jsonl`);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Case);
}

type Result = {
  input: string;
  expect_intent: string;
  got_intent: string;
  expect_locale: string;
  got_locale: string;
  intent_ok: boolean;
  locale_ok: boolean;
};

function run(label: string, cases: Case[]): { results: Result[]; summary: Record<string, number> } {
  const results: Result[] = cases.map((c) => {
    /* Measure what the dialog actually routes on: classify() gives the rules
     * intent, applyPrecedence() turns "unknown but clearly a question" into
     * knowledge_question — which is what a price question becomes. */
    const cls = classify(c.input);
    const understood = romanize(c.input);
    const routed = applyPrecedence({
      text: understood.rewrote ? understood.text : c.input,
      intent: cls.intent,
      lastAssistant: null,
    });
    const locale = answerLocale(c.input);
    return {
      input: c.input,
      expect_intent: c.expect_intent,
      got_intent: routed.intent,
      expect_locale: c.expect_locale,
      got_locale: locale,
      intent_ok: routed.intent === c.expect_intent,
      locale_ok: locale === c.expect_locale,
    };
  });
  const n = results.length;
  const intentOk = results.filter((r) => r.intent_ok).length;
  const localeOk = results.filter((r) => r.locale_ok).length;
  const both = results.filter((r) => r.intent_ok && r.locale_ok).length;
  const summary = {
    cases: n,
    intent_correct: intentOk,
    intent_accuracy: Math.round((intentOk / n) * 1000) / 10,
    locale_correct: localeOk,
    locale_accuracy: Math.round((localeOk / n) * 1000) / 10,
    both_correct: both,
    both_accuracy: Math.round((both / n) * 1000) / 10,
  };

  console.log(`\n${label}: ${n} cases`);
  console.log(
    `  intent ${intentOk}/${n} (${summary.intent_accuracy}%) · locale ${localeOk}/${n} (${summary.locale_accuracy}%) · both ${both}/${n} (${summary.both_accuracy}%)`,
  );
  const misses = results.filter((r) => !r.intent_ok || !r.locale_ok);
  for (const m of misses) {
    const parts = [];
    if (!m.intent_ok) parts.push(`intent ${m.expect_intent} -> ${m.got_intent}`);
    if (!m.locale_ok) parts.push(`locale ${m.expect_locale} -> ${m.got_locale}`);
    console.log(`  ✗ "${m.input}"  (${parts.join("; ")})`);
  }
  return { results, summary };
}

function main(): void {
  console.log("R4 romanized evaluation (deterministic rules, no LLM)");
  const report: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    files: {},
  };
  let heldout: Record<string, number> = {};
  for (const name of FILES) {
    const { results, summary } = run(name, load(name));
    (report.files as Record<string, unknown>)[name] = { summary, results };
    if (name === "heldout-50") heldout = summary;
  }
  const dir = path.join(process.cwd(), "evals", "reports");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const file = path.join(dir, `romanized-${stamp}.json`);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\nreport: evals/reports/romanized-${stamp}.json`);

  const intentOk = (heldout.intent_accuracy ?? 0) >= 90;
  const localeOk = (heldout.locale_accuracy ?? 0) >= 90;
  if (!intentOk || !localeOk) {
    console.error(
      `\nFAIL — held-out under threshold (intent ${heldout.intent_accuracy}%, locale ${heldout.locale_accuracy}%; both must be >= 90%)`,
    );
    process.exit(1);
  }
}

main();
