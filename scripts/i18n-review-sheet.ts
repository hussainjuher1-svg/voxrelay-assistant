/**
 * R4 — build the native-speaker review sheets.
 *
 * Everything the product says in Bengali, Hindi, Arabic or Urdu was written in
 * this phase and has NOT been checked by a native speaker. This script writes
 * one CSV per locale so a reviewer can read every string in context and sign
 * off row by row. It never marks anything reviewed: the `reviewed` column is
 * always `false` on generation, and the header of each file says who may change
 * that.
 *
 *   npm run i18n:review-sheet
 *
 * Output (committed): knowledge/i18n/review-<locale>.csv
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadIntents } from "../src/server/assistant/rules/load";
import { romanize, romanizedPacks } from "../src/server/assistant/nlu/romanized";
import { LOCALE_META, REQUIRED_KEYS, messages, type LocaleId } from "../src/i18n";

const OUT_DIR = path.join(process.cwd(), "knowledge", "i18n");
const LOCALES: LocaleId[] = ["bn", "hi", "ar", "ur"];

/** RFC 4180 quoting — the strings contain commas, quotes and newlines. */
function csvCell(value: string): string {
  const v = value.replace(/\r?\n/g, " / ");
  if (/[",]/.test(v)) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

type Row = {
  key: string;
  kind: "reply" | "ui" | "romanized-example";
  english: string;
  translation: string;
  note: string;
};

function rowsFor(locale: LocaleId): Row[] {
  const rows: Row[] = [];

  /* 1. Intent replies: what the bot says when it recognises the intent. */
  for (const intent of loadIntents()) {
    if (locale !== "bn" && locale !== "hi") break;
    const translated: string[] = intent.variants[locale] ?? [];
    if (translated.length === 0) continue;
    const source = [...(intent.variants.casual ?? []), ...(intent.variants.formal ?? [])];
    translated.forEach((text, i) => {
      rows.push({
        key: `reply:${intent.id}:${i + 1}`,
        kind: "reply",
        english: source[i] ?? source[0] ?? intent.examples[0] ?? intent.id,
        translation: text,
        note: "Same intent as the English variants. Check tone (casual) and that no promise is added.",
      });
    });
  }

  /* 2. UI strings. */
  const ui = messages(locale);
  for (const key of REQUIRED_KEYS) {
    rows.push({
      key: `ui:${key}`,
      kind: "ui",
      english: messages("en")[key],
      translation: ui[key],
      note: "Interface label. Keep it short — it sits in a button or a footer.",
    });
  }

  /* 3. Romanized recogniser: every example the data file teaches the
   *    classifier, with the English it normalises to. A native speaker is the
   *    only person who can say whether "kal 3 tar somoy lagbe" really means
   *    "tomorrow at 3". */
  for (const pack of romanizedPacks()) {
    if (pack.locale !== locale) continue;
    for (const [intentId, examples] of Object.entries(pack.examples)) {
      examples.forEach((example, i) => {
        rows.push({
          key: `example:${intentId}:${i + 1}`,
          kind: "romanized-example",
          english: romanize(example).text,
          translation: example,
          note: `Romanised spelling taught as "${intentId}". README: english column is the normalised form.`,
        });
      });
    }
  }
  return rows;
}

function main(): void {
  mkdirSync(OUT_DIR, { recursive: true });
  let total = 0;
  for (const locale of LOCALES) {
    const rows = rowsFor(locale);
    total += rows.length;
    const header = [
      "key",
      "kind",
      "locale",
      "english_source",
      "translation",
      "reviewed",
      "reviewer",
      "reviewed_at",
      "notes",
    ].join(",");
    const body = rows
      .map((r) =>
        [
          r.key,
          r.kind,
          locale,
          csvCell(r.english),
          csvCell(r.translation),
          "false",
          "",
          "",
          csvCell(r.note),
        ].join(","),
      )
      .join("\n");
    const file = path.join(OUT_DIR, `review-${locale}.csv`);
    writeFileSync(file, `${header}\n${body}\n`, "utf8");
    console.log(
      `review-${locale}.csv  ${String(rows.length).padStart(3)} rows  (${LOCALE_META[locale].english})`,
    );
  }
  console.log(`total ${total} rows, all reviewed:false`);
}

main();
