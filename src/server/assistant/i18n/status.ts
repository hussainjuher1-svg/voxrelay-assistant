/**
 * R4 — the reply-side translation ledger.
 *
 * Every Bengali/Hindi string the bot can say was written in this phase and has
 * NOT been checked by a native speaker. This module reports that count so
 * /api/health, the report and the review sheets all quote the same number
 * instead of three different ones.
 *
 * Adding a `reviewed: true` here without a name, a date and a row in
 * knowledge/i18n/review-<locale>.csv is a false claim — the test asserts the
 * column stays empty until somebody actually signs.
 */
import { loadIntents } from "../rules/load";

export type VariantReview = {
  locale: "bn" | "hi";
  intents: number;
  strings: number;
  reviewedIntents: number;
};

export function translationReviewStatus(): VariantReview[] {
  const intents = loadIntents();
  return (["bn", "hi"] as const).map((locale) => {
    const withVariants = intents.filter((i) => (i.variants[locale]?.length ?? 0) > 0);
    return {
      locale,
      intents: withVariants.length,
      strings: withVariants.reduce((n, i) => n + (i.variants[locale]?.length ?? 0), 0),
      /* nothing is reviewed yet — see the header comment */
      reviewedIntents: 0,
    };
  });
}
