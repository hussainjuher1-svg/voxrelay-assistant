import { assistantConfig } from "../config";
import { detectTone, normalize } from "./normalize";
import { classify } from "./classify";
import { analyzeSentiment } from "../nlu/sentiment";
import { loadIntents, type IntentDef } from "./load";
import { romanize } from "../nlu/romanized";

/**
 * Response system (Phase 1, tasks 5/6):
 *  - 3-5 variants per intent per tone, from YAML data
 *  - random pick that NEVER repeats the last reply in the conversation
 *  - escalation: 2 frustrations or 2 unknowns in a row -> human offer
 *  - one next step max, no menus, no invented facts
 */

export type ReplyDecision = {
  text: string;
  intent: string;
  tone: "casual" | "formal";
  escalated: boolean;
  trailingSame: number;
  /** Phase 4 (task 4): true when a translated (bn/hi) variant was used */
  usedLocale?: boolean;
};

/** Deterministic FNV-1a + LCG so reply variants never depend on Math.random. */
function seededRng(seedStr: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let s = h >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export function pickVariant(
  candidates: string[],
  lastAssistantReply: string | null,
  rng: () => number = seededRng(
    `${lastAssistantReply ?? ""}\u0001${candidates.join("\u0002")}`,
  ),
): string {
  if (candidates.length === 0) {
    throw new Error("no reply variants for intent/tone");
  }
  const nonRepeating = lastAssistantReply
    ? candidates.filter((c) => c !== lastAssistantReply)
    : candidates;
  const pool = nonRepeating.length > 0 ? nonRepeating : candidates;
  const idx = Math.floor(rng() * pool.length);
  return pool[Math.min(idx, pool.length - 1)]!;
}

/**
 * Count how many trailing USER messages (most recent first, current message
 * included) classify as the same intent. Stops at the first user message
 * with a different intent.
 */
export function trailingSameIntentCount(
  userTexts: string[],
  intentId: string,
): number {
  let count = 0;
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const c = classify(userTexts[i]!);
    if (c.intent !== intentId) break;
    count += 1;
    if (count >= assistantConfig.rules.escalateAfter + 2) break;
  }
  return count;
}

export function decideReply(opts: {
  currentMessage: string;
  /** all user messages in the conversation, oldest first (current last) */
  historyUserMessages: string[];
  lastAssistantReply: string | null;
  intents?: IntentDef[];
  rng?: () => number;
  /** Phase 3B: force a tone (e.g. lowercase casual messages) */
  tone?: "casual" | "formal";
  /** Phase 4 (task 4): prefer translated variants for this locale */
  locale?: "bn" | "hi";
}): ReplyDecision {
  const intents = opts.intents ?? loadIntents();
  const normalized = normalize(romanize(opts.currentMessage).text);
  const cls = classify(opts.currentMessage, { intents, normalized });
  const intentDef = intents.find((i) => i.id === cls.intent)!;

  const tone = opts.tone ?? detectTone(normalized);
  const trailing = trailingSameIntentCount(opts.historyUserMessages, cls.intent);
  const sent = analyzeSentiment(opts.currentMessage);
  const escalateable =
    cls.intent === "insult_frustration" || cls.intent === "unknown";
  const escalated =
    escalateable &&
    (trailing >= assistantConfig.rules.escalateAfter || sent.strong);

  let candidates: string[];
  let usedLocale = false;
  const localeSet =
    opts.locale === "bn"
      ? intentDef.variants.bn
      : opts.locale === "hi"
        ? intentDef.variants.hi
        : undefined;
  if (escalated && intentDef.variants.escalated?.length) {
    candidates = intentDef.variants.escalated;
  } else if (opts.locale && localeSet && localeSet.length > 0) {
    candidates = localeSet;
    usedLocale = true;
  } else {
    const toneSet =
      tone === "casual" ? intentDef.variants.casual : intentDef.variants.formal;
    const fallbackSet =
      tone === "casual" ? intentDef.variants.formal : intentDef.variants.casual;
    candidates = toneSet.length > 0 ? toneSet : fallbackSet;
  }

  return {
    text: pickVariant(candidates, opts.lastAssistantReply, opts.rng),
    intent: cls.intent,
    tone,
    escalated,
    trailingSame: trailing,
    ...(usedLocale ? { usedLocale: true } : {}),
  };
}
