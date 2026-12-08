/**
 * Which suggestion cards the hero shows today.
 *
 * The brief: "driven by data/topics.yaml and the most-asked topics (rotate
 * daily; never repeat the same 4 forever)".
 *
 * There is no analytics table in this repo, so "most-asked" cannot be measured
 * yet — inventing a ranking would be a lie dressed as data. What is real is the
 * topic registry: every topic has a status, and the ones with content are the
 * ones the bot can actually answer. So this module ranks by *answerability*
 * (has_content first), then rotates by day, which is the part of the brief that
 * can be honoured honestly today. When usage data exists, the `weight` input
 * goes in one place.
 *
 * PURE and deterministic: given (topics, now, count) it returns the same cards
 * every time. That is what makes it testable and what stops the hero from
 * shuffling on every keystroke.
 */

export type HeroTopic = {
  id: string;
  label: string;
  status: "has_content" | "draft_only" | "none";
  groupLabel?: string;
};

export type HeroCard = {
  /** the topic id — also the React key and the analytics hook */
  id: string;
  /** sentence sent as a message; the label is shown above it */
  ask: string;
  title: string;
  hint: string;
  /** drives the icon choice */
  group: string;
};

export type HeroCardOptions = {
  now?: Date;
  count?: number;
  /** topics the user has already seen — never repeat these if there are others */
  exclude?: string[];
};

const CARDS_PER_DAY = 6;

/** A stable integer for a calendar day, in UTC, so every client agrees. */
export function dayNumber(now: Date): number {
  return Math.floor(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 86_400_000,
  );
}

/**
 * Deterministic rotation: a day-indexed stride through the pool. Using a stride
 * that is coprime with the pool size means consecutive days walk the whole set
 * before repeating any card, instead of drifting within one neighbourhood.
 */
function rotate<T>(pool: T[], day: number, count: number): T[] {
  if (pool.length === 0) return [];
  const n = pool.length;
  let stride = Math.max(1, Math.floor(n / 3));
  while (gcd(stride, n) !== 1) stride++;
  const out: T[] = [];
  for (let i = 0; i < Math.min(count, n); i++) {
    out.push(pool[(day * stride + i) % n]);
  }
  return out;
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Group → the icon and the phrasing that match what the topic is about. */
function describe(topic: HeroTopic): { group: string; title: string; hint: string; ask: string } {
  const label = topic.label;
  const lower = label.toLowerCase();
  const group = (topic.groupLabel ?? "").toLowerCase();

  if (/language|interpreter/.test(lower) || /language/.test(group)) {
    return {
      group: "languages",
      title: label,
      hint: "Which languages, and how to ask for one",
      ask: `What languages do you support? Tell me about ${lower}.`,
    };
  }
  if (/book|appointment|schedul/.test(lower) || /booking/.test(group)) {
    return {
      group: "booking",
      title: label,
      hint: "Times, notice, and what happens next",
      ask: `How do I book? Tell me about ${lower}.`,
    };
  }
  if (/cancel|reschedul/.test(lower)) {
    return {
      group: "booking",
      title: label,
      hint: "What to do when plans change",
      ask: `What is your policy on ${lower}?`,
    };
  }
  if (/note|consecutive|simultaneous|skill|practice|ethic/.test(lower) || /skill/.test(group)) {
    return {
      group: "skills",
      title: label,
      hint: "How working interpreters handle it",
      ask: `Tell me about ${lower}.`,
    };
  }
  if (/medic|dose|term|drug|symptom|allerg/.test(lower) || /medical/.test(group)) {
    return {
      group: "medical",
      title: label,
      hint: "Plain-language meaning and how to say it",
      ask: `What does ${lower} mean, and how would I say it?`,
    };
  }
  return {
    group: "general",
    title: label,
    hint: topic.groupLabel ? `About ${topic.groupLabel.toLowerCase()}` : "Ask me about this",
    ask: `Tell me about ${lower}.`,
  };
}

/**
 * Build the day's cards. `has_content` topics come first because those are the
 * ones with an answer behind them; drafts are only shown when there is nothing
 * better, so the hero never advertises a dead end as a headline.
 */
export function heroCards(topics: HeroTopic[], options: HeroCardOptions = {}): HeroCard[] {
  const now = options.now ?? new Date();
  const count = options.count ?? CARDS_PER_DAY;
  const excluded = new Set(options.exclude ?? []);

  const usable = topics.filter((t) => t.status !== "none" && !excluded.has(t.id));
  const withContent = usable.filter((t) => t.status === "has_content");
  const drafts = usable.filter((t) => t.status === "draft_only");

  /* Answerable topics are the pool while there are enough of them; drafts top
   * the shelf up rather than being excluded, because a queue position is still
   * a real thing the product can honestly describe. */
  const day = dayNumber(now);
  const picked = withContent.length >= count ? rotate(withContent, day, count) : [
    ...rotate(withContent, day, withContent.length),
    ...rotate(drafts, day, count - withContent.length),
  ];

  return picked.map((t) => ({ id: t.id, ...describe(t) })).filter((c) => c.title.length > 0);
}

/** The four primary entry points, which are not topics and never rotate. */
export const ENTRY_POINTS = [
  { id: "book", icon: "calendar", label: "Book an interpreter", ask: "I'd like to book an interpreter." },
  { id: "terms", icon: "book-open", label: "Medical terms", ask: "What medical terms can you explain?" },
  { id: "skills", icon: "graduation-cap", label: "Interpreting skills", ask: "Tell me about interpreting skills." },
  { id: "human", icon: "user-round", label: "Talk to a human", ask: "__human__" },
] as const;

/** Greeting by the user's local clock — the one place the hero reads time. */
export function greetingKey(now: Date): "morning" | "afternoon" | "evening" | "night" {
  const h = now.getHours();
  if (h < 5) return "night";
  if (h < 12) return "morning";
  if (h < 18) return "afternoon";
  return "evening";
}
