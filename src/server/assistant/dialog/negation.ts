/**
 * Topic exclusion (Phase 3B, fix 2).
 *
 * "no booking", "i don't want booking", "not pricing", "don't need languages"
 * -> session.excluded_topics for the next 4 turns. While a topic is excluded
 * the assistant never retrieves or mentions it (knowledge answers are
 * filtered per topic and per sentence), unless the user asks for it again.
 */

export type TopicDef = {
  id: string;
  /** human label used in the acknowledgment reply */
  label: string;
  /** knowledge file this topic maps to (retrieval is filtered by file) */
  fileId?: string;
  /** sentences matching this are stripped from replies while excluded */
  mention: RegExp;
  /** user text matching this means they are asking for the topic again */
  cue: RegExp;
};

export const TOPICS: TopicDef[] = [
  {
    id: "booking",
    label: "booking",
    fileId: "how-to-book",
    mention: /\bbook/i,
    cue: /\b(bookings?|book)\b/i,
  },
  {
    id: "pricing",
    label: "pricing",
    fileId: "pricing-and-payment",
    mention: /\b(pric|rate|cost|usd|invoice|fee)\w*/i,
    cue: /\b(pricing|prices?|rates?|costs?|fees|invoice)\b/i,
  },
  {
    id: "languages",
    label: "languages",
    fileId: "languages",
    mention: /\b(languages?|bengali|arabic|bangla)\b/i,
    cue: /\b(languages?)\b/i,
  },
  {
    id: "glossary",
    label: "terminology",
    fileId: "glossary",
    mention: /\b(glossary|terminology)\b/i,
    cue: /\b(glossary|terminology)\b/i,
  },
  {
    id: "faq",
    label: "FAQs",
    fileId: "faq",
    mention: /\b(faq|faqs|no-show|cancellation fee)\b/i,
    cue: /\b(faqs?|frequently)\b/i,
  },
  {
    id: "support",
    label: "support",
    fileId: "support-and-contact",
    mention: /\b(support|ticket|invoice correction)\b/i,
    cue: /\b(support|contact)\b/i,
  },
  {
    id: "services",
    label: "services",
    fileId: "services",
    mention: /\b(interpreting is available|modes of interpreting|sight translation)\b/i,
    cue: /\b(services?|modes)\b/i,
  },
  {
    id: "about",
    label: "about VoxRelay",
    fileId: "about",
    mention: /\b(voxrelay is|what is voxrelay)\b/i,
    cue: /\b(about|voxrelay)\b/i,
  },
];

const NEGATION_BEFORE =
  /\b(no|not|never|stop|quit|drop|don'?t|dont|without|dont need|do not need)\b[^.!?]{0,40}$/i;

/**
 * Does this message negate a known topic?
 * "no booking" / "not pricing" / "i don't wanna book" / "don't need languages"
 */
export function detectNegation(
  text: string,
): { topic: TopicDef; matched: string } | null {
  const lower = text.toLowerCase().trim();
  for (const topic of TOPICS) {
    const cue = topic.cue.exec(lower);
    if (!cue) continue;
    const before = lower.slice(0, cue.index);
    const startsWithNo = /^(no|not|never)\b/.test(lower) && cue.index <= 12;
    if (startsWithNo || NEGATION_BEFORE.test(before)) {
      return { topic, matched: cue[0] };
    }
  }
  return null;
}

/** The user text explicitly asks for an excluded topic again -> lift it. */
export function asksForTopic(text: string, topic: TopicDef): boolean {
  return topic.cue.test(text);
}

/**
 * Strip sentences that mention an excluded topic. Returns null when
 * nothing usable remains (caller substitutes a generic reply).
 */
export function stripMentions(text: string, topics: TopicDef[]): string | null {
  if (topics.length === 0) return text;
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter(
    (s) => !topics.some((t) => t.mention.test(s)),
  );
  if (kept.length === 0) return null;
  return kept.join(" ");
}
