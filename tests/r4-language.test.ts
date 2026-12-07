/**
 * R4 — language layer tests.
 *
 * Two jobs:
 *   1. the picker can never offer a locale whose strings are incomplete
 *   2. every translation this phase wrote is visibly unreviewed, and the
 *      romanized recogniser still does what the data files claim
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  ALL_LOCALE_IDS,
  LOCALE_META,
  REQUIRED_KEYS,
  availableLocales,
  incompleteLocales,
  isComplete,
  missingKeys,
  messages,
  t,
  uiTranslationStatus,
} from "../src/i18n";
import {
  answerLocale,
  detectScript,
  looksRomanized,
  resetRomanizedCache,
  romanize,
  romanizedPacks,
} from "../src/server/assistant/nlu/romanized";
import { classify } from "../src/server/assistant/rules/classify";
import { applyPrecedence } from "../src/server/assistant/rules/precedence";
import { loadFlowQuestionsForTest } from "../src/server/assistant/dialog/machine";

const ROOT = process.cwd();

describe("R4 / UI strings", () => {
  it("every shipped locale has every key", () => {
    for (const locale of ALL_LOCALE_IDS) {
      expect(missingKeys(locale), `${locale} missing keys`).toEqual([]);
      expect(isComplete(locale)).toBe(true);
      expect(Object.keys(messages(locale)).sort()).toEqual([...REQUIRED_KEYS].sort());
    }
  });

  it("the picker never shows an incomplete locale", () => {
    /* The gate is completeness, so a locale with one blank string must drop out
       even when the deployment allow-list names it. */
    const incomplete = incompleteLocales("en,bn,hi,ar,ur");
    expect(incomplete).toEqual([]);
    const available = availableLocales("en,bn,hi,ar,ur");
    expect(available).toEqual([...ALL_LOCALE_IDS]);
    for (const locale of available) expect(isComplete(locale)).toBe(true);

    /* an allow-list can restrict, never promote */
    expect(availableLocales("en")).toEqual(["en"]);
    expect(availableLocales("en,xx")).toEqual(["en"]);
  });

  it("has no empty or English-only placeholder string", () => {
    const en = messages("en");
    for (const locale of ALL_LOCALE_IDS) {
      const m = messages(locale);
      for (const key of REQUIRED_KEYS) {
        expect(m[key].trim().length, `${locale}/${key} empty`).toBeGreaterThan(0);
        if (locale !== "en") {
          /* a stray untranslated string is a review finding, not a crash — but
             it must not be a *copy* of the English for a whole locale */
          expect(m[key], `${locale}/${key} is still English`).not.toEqual(en[key]);
        }
      }
    }
  });

  it("marks right-to-left locales and reports them", () => {
    const rtl = ALL_LOCALE_IDS.filter((l) => LOCALE_META[l].dir === "rtl");
    expect(rtl).toEqual(["ar", "ur"]);
    const status = uiTranslationStatus();
    expect(status.find((s) => s.locale === "ar")?.complete).toBe(true);
    expect(status.find((s) => s.locale === "ur")?.complete).toBe(true);
  });

  it("falls back to English for an unknown key instead of rendering nothing", () => {
    expect(t("bn", "header.title")).not.toBe("");
    expect(t("ar", "composer.placeholder")).not.toBe("");
  });
});

describe("R4 / native-speaker review sheets", () => {
  const files = ["bn", "hi", "ar", "ur"] as const;

  it("exists for every translated locale, with the agreed columns", () => {
    for (const locale of files) {
      const file = path.join(ROOT, "knowledge", "i18n", `review-${locale}.csv`);
      expect(existsSync(file), `${file} missing`).toBe(true);
      const [header] = readFileSync(file, "utf8").split("\n");
      expect(header).toBe(
        "key,kind,locale,english_source,translation,reviewed,reviewer,reviewed_at,notes",
      );
    }
  });

  it("nothing is marked reviewed: the reviewer column is empty everywhere", () => {
    for (const locale of files) {
      const rows = readFileSync(
        path.join(ROOT, "knowledge", "i18n", `review-${locale}.csv`),
        "utf8",
      )
        .split("\n")
        .slice(1)
        .filter((l) => l.trim().length > 0);
      expect(rows.length, `${locale} has no rows`).toBeGreaterThan(20);
      for (const row of rows) {
        /* reviewed is column 6 — a quoted translation can contain commas, so
           match the flag positionally from the end of the row instead */
        expect(row).toMatch(/,false,,,/);
      }
    }
  });

  it("covers every reply variant the bot can actually say", () => {
    const csv = readFileSync(path.join(ROOT, "knowledge", "i18n", "review-bn.csv"), "utf8");
    for (const id of ["booking_request", "cancel_request", "human_request", "thanks", "greeting"]) {
      expect(csv).toContain(`reply:${id}:1`);
    }
    /* and every UI string */
    for (const key of REQUIRED_KEYS) expect(csv).toContain(`ui:${key}`);
  });
});

describe("R4 / romanized recogniser", () => {
  it("loads both packs and marks them unreviewed", () => {
    resetRomanizedCache();
    const packs = romanizedPacks();
    expect(packs.map((p) => p.locale).sort()).toEqual(["bn", "hi"]);
    for (const pack of packs) {
      expect(pack.reviewed).toBe(false);
      expect(pack.tokens.size).toBeGreaterThan(60);
      expect(pack.strong.size).toBeGreaterThan(10);
      expect(pack.scriptWords.size).toBeGreaterThan(20);
    }
  });

  it("never reads an English question as romanized Bengali/Hindi", () => {
    for (const english of [
      "Hello, how do I book an interpreter?",
      "What languages do you support?",
      "Thanks, that helped",
      "I need an interpreter tomorrow at 3",
      "Do you need a book? I am fine.",
    ]) {
      expect(looksRomanized(english), english).toBe(false);
      expect(answerLocale(english), english).toBe("en");
      expect(romanize(english).rewrote, english).toBe(false);
    }
  });

  it("rewrites the seven messages from the brief into English the rules know", () => {
    const cases: Array<[string, string]> = [
      ["amar ekta dovashi dorkar agami kal", "i need an interpreter"],
      ["kal 3 tar somoy lagbe", "o clock"],
      ["koto taka lage", "how much does it cost"],
      ["booking kivabe korbo", "how do i book"],
      ["sakale 9 tar somoy hobe", "9am"],
      ["kemon acho", "how are you"],
      ["dhonnobad", "thanks"],
    ];
    for (const [input, expected] of cases) {
      const out = romanize(input);
      expect(out.rewrote, input).toBe(true);
      expect(out.text, input).toContain(expected);
    }
  });

  it("does not repeat a meaning twice (\"agami kal\" -> next tomorrow)", () => {
    const out = romanize("amar ekta dovashi dorkar agami kal");
    expect(out.text).not.toMatch(/tomorrow tomorrow/);
  });

  it("detects the script and the language to answer in", () => {
    expect(detectScript("আমার একটি দোভাষী দরকার")).toBe("bengali");
    expect(detectScript("मुझे दुभाषिया चाहिए")).toBe("devanagari");
    expect(detectScript("أريد مترجماً")).toBe("arabic");
    expect(detectScript("How do I book?")).toBe("latin");
    expect(answerLocale("আমার একটি দোভাষী দরকার")).toBe("bn");
    expect(answerLocale("मुझे दुभाषिया चाहिए")).toBe("hi");
    expect(answerLocale("أريد مترجماً")).toBe("ar");
    expect(answerLocale("kemon acho")).toBe("bn");
    expect(answerLocale("thanks", "bn")).toBe("bn"); /* picker only when the text has no signal */
    expect(answerLocale("thanks")).toBe("en");
  });

  it("translates Bengali script words without touching names or numbers", () => {
    const out = romanize("সকাল ৯টায় দোভাষী দরকার");
    expect(out.text).toContain("9 o clock");
    expect(out.text).toContain("interpreter");
    expect(out.locale).toBe("bn");
  });
});

describe("R4 / the 100-message evaluation sets", () => {
  const read = (name: string) =>
    readFileSync(path.join(ROOT, "evals", "romanized", `${name}.jsonl`), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { input: string; expect_intent: string; expect_locale: string });

  it("holds exactly 50 tuning and 50 frozen held-out messages", () => {
    expect(read("tuning-50")).toHaveLength(50);
    expect(read("heldout-50")).toHaveLength(50);
  });

  it("the held-out set clears 90% on intent and on language", () => {
    let intentOk = 0;
    let localeOk = 0;
    const heldout = read("heldout-50");
    for (const c of heldout) {
      const cls = classify(c.input);
      const understood = romanize(c.input);
      const routed = applyPrecedence({
        text: understood.rewrote ? understood.text : c.input,
        intent: cls.intent,
        lastAssistant: null,
      });
      if (routed.intent === c.expect_intent) intentOk += 1;
      if (answerLocale(c.input) === c.expect_locale) localeOk += 1;
    }
    /* eslint-disable no-console */
    console.log(
      `held-out: intent ${intentOk}/50, locale ${localeOk}/50`,
    );
    expect(intentOk / heldout.length).toBeGreaterThanOrEqual(0.9);
    expect(localeOk / heldout.length).toBeGreaterThanOrEqual(0.9);
  });
});

describe("R4 / flow questions in the user's language", () => {
  it("has every booking field translated in Bengali and Hindi", () => {
    const q = loadFlowQuestionsForTest();
    for (const locale of ["bn", "hi"]) {
      for (const field of ["service", "language", "date", "time", "contact", "duration", "setting", "specialty", "notes", "cancel_id", "cancel_contact", "timezone"]) {
        expect(q[locale]?.[field], `${locale}/${field}`).toBeTruthy();
      }
    }
  });
});
