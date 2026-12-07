/**
 * Topic registry (R9) — the menu, and the honesty behind it.
 *
 * Every menu the assistant shows is built from `data/topics.yaml`. There is no
 * hard-coded option list anywhere: if the registry says a topic has no content,
 * the bot says so and offers the nearest topics that do.
 *
 * Two rules this module exists to enforce:
 *
 *   1. A button is only offered for a topic the bot can actually answer, except
 *      inside a group where the user is browsing — there the empty topics are
 *      honest ("the team is still adding it") and are how we learn demand.
 *   2. A menu never repeats the same set twice in a row, and never offers a
 *      topic that already dead-ended in this session.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

export type TopicStatus = "has_content" | "draft_only" | "none";

export type Topic = {
  id: string;
  label: string;
  group: string;
  groupLabel: string;
  keywords: string[];
  synonyms: string[];
  status: TopicStatus;
  entryIds: string[];
  draftRows: string[];
};

export type TopicGroup = {
  id: string;
  label: string;
  blurb: string;
  topics: Topic[];
};

type RawTopic = {
  id: string;
  label: string;
  keywords?: string[];
  synonyms?: string[];
  status?: string;
  entry_ids?: string[];
  draft_rows?: string[];
};

type RawGroup = { id: string; label: string; blurb?: string; topics?: RawTopic[] };

const FILE = () => path.join(process.cwd(), "data", "topics.yaml");

let cache: { key: string; groups: TopicGroup[]; topics: Topic[] } | null = null;

function normaliseStatus(value: string | undefined): TopicStatus {
  if (value === "has_content" || value === "draft_only" || value === "none") return value;
  /* an unmarked topic is not content: never claim it */
  return "none";
}

export function loadTopics(): { groups: TopicGroup[]; topics: Topic[] } {
  const file = FILE();
  let key = "missing";
  try {
    const s = statSync(file);
    key = `${s.size}:${s.mtimeMs}`;
  } catch {
    /* no registry: the menus degrade to nothing rather than to invented copy */
  }
  if (cache && cache.key === key) return { groups: cache.groups, topics: cache.topics };

  const groups: TopicGroup[] = [];
  if (key !== "missing") {
    const raw = parse(readFileSync(file, "utf8")) as { groups?: RawGroup[] };
    for (const g of raw.groups ?? []) {
      const group: TopicGroup = {
        id: String(g.id),
        label: String(g.label),
        blurb: String(g.blurb ?? ""),
        topics: [],
      };
      for (const t of g.topics ?? []) {
        group.topics.push({
          id: String(t.id),
          label: String(t.label),
          group: group.id,
          groupLabel: group.label,
          keywords: (t.keywords ?? []).map(String),
          synonyms: (t.synonyms ?? []).map(String),
          status: normaliseStatus(t.status),
          entryIds: (t.entry_ids ?? []).map(String),
          draftRows: (t.draft_rows ?? []).map(String),
        });
      }
      groups.push(group);
    }
  }
  const topics = groups.flatMap((g) => g.topics);
  cache = { key, groups, topics };
  return { groups, topics };
}

export function allTopics(): Topic[] {
  return loadTopics().topics;
}

export function topicById(id: string): Topic | null {
  return allTopics().find((t) => t.id === id) ?? null;
}

export function groupById(id: string): TopicGroup | null {
  return loadTopics().groups.find((g) => g.id === id) ?? null;
}

export function contentTopics(): Topic[] {
  return allTopics().filter((t) => t.status === "has_content" && t.entryIds.length > 0);
}

export function statusCounts(): {
  total: number;
  has_content: number;
  draft_only: number;
  none: number;
  byGroup: Array<{
    group: string;
    has_content: number;
    draft_only: number;
    none: number;
  }>;
} {
  const topics = allTopics();
  const groups = loadTopics().groups;
  const count = (s: TopicStatus) => topics.filter((t) => t.status === s).length;
  return {
    total: topics.length,
    has_content: count("has_content"),
    draft_only: count("draft_only"),
    none: count("none"),
    byGroup: groups.map((g) => ({
      group: g.label,
      has_content: g.topics.filter((t) => t.status === "has_content").length,
      draft_only: g.topics.filter((t) => t.status === "draft_only").length,
      none: g.topics.filter((t) => t.status === "none").length,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* matching                                                            */
/* ------------------------------------------------------------------ */

function norm(text: string): string {
  return text
    .toLowerCase()
    /* hyphens are spaces: "note-taking" and "note taking" are the same words */
    .replace(/[-']/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(text: string): string[] {
  return norm(text).split(" ").filter(Boolean);
}

/** A plural is the same word: "take notes" must reach "Note-taking". */
function stem(word: string): string {
  return word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word;
}

/** Whole-word, plural-insensitive containment: "note" must not match "notebook". */
function hasPhrase(haystack: string, needle: string): boolean {
  const h = tokens(haystack).map(stem);
  const n = tokens(needle).map(stem);
  if (n.length === 0) return false;
  for (let i = 0; i + n.length <= h.length; i++) {
    if (n.every((w, j) => h[i + j] === w)) return true;
  }
  return false;
}

/**
 * Which topic is this message about?
 *
 * Two tiers, because the cost of a wrong answer differs:
 *   - `exact` — the message IS the label or a synonym ("note taking",
 *     "Memory and listening"). Safe to answer from the mapped entries.
 *   - `mention` — a keyword appears ("how do I handle a long speaker"). Only
 *     used to recognise a request for a topic the bot does NOT have content on,
 *     so it can say so and offer neighbours. Never used to answer from a
 *     neighbouring entry, which would be inventing.
 */
export function matchTopic(text: string): { topic: Topic; strength: "exact" | "mention" } | null {
  const q = norm(text);
  if (!q) return null;
  const topics = allTopics();

  /* EXACT means the message is the topic's name, give or take the words people
   * put in front of a name ("what is", "tell me about"). Anything looser turned
   * "my booking" into the booking FAQ and broke the booking lookup flow. */
  const bare = q
    .replace(/^(?:whats|what is|what are|what does|what do|what about|how about)\s+/, "")
    .replace(/^(?:tell me about|explain|about|the|a|an)\s+/, "")
    .trim();
  for (const t of topics) {
    for (const alias of [t.label, ...t.synonyms]) {
      const a = norm(alias);
      if (a && bare === a) return { topic: t, strength: "exact" };
    }
  }

  /* A MENTION has to be more than one shared word: "informed consent for a
   * procedure" is a consent question, not a request for the procedures topic.
   * A word from the topic's own NAME scores 2, a keyword scores 1, and a
   * mention needs 2 — so "what about memory" still lands, "a CT scan" does not. */
  /* Words that appear in half the labels are not evidence of a topic: "term"
   * in "How would you explain nausea to someone who has never heard the term"
   * must not make it a request for the Unknown-term topic. */
  const GENERIC = new Set([
    "and",
    "for",
    "the",
    "with",
    "term",
    "terms",
    "question",
    "questions",
    "topic",
    "topics",
    "word",
    "words",
    "thing",
    "things",
    "part",
    "parts",
    "time",
    "times",
  ]);
  const lengths = q.split(" ").length;
  let best: { topic: Topic; score: number; len: number; nameHit: boolean } | null = null;
  for (const t of topics) {
    let score = 0;
    let nameHit = false;
    const nameWords = norm(t.label)
      .split(" ")
      .filter((w) => w.length > 3 && !GENERIC.has(w));
    for (const w of nameWords) {
      if (hasPhrase(q, w)) {
        score += 2;
        nameHit = true;
      }
    }
    for (const k of t.keywords) {
      if (hasPhrase(q, k)) score += 1;
    }
    /* two of the topic's own words, or three keywords; OR one word of the name
     * in a short message, which is how a person taps a topic ("what about
     * memory", "long speaker?") */
    const accepted = score >= 3 || (score >= 2 && nameHit && lengths <= 5);
    if (!accepted) continue;
    const len = norm(t.label).length;
    if (!best || score > best.score || (score === best.score && len > best.len)) {
      best = { topic: t, score, len, nameHit };
    }
  }
  return best ? { topic: best.topic, strength: "mention" } : null;
}

/** "Core skills" / "the modes group" → the group. */
export function matchGroup(text: string): TopicGroup | null {
  const q = norm(text).replace(/^(?:the|a|an|show|open|see|tell me about|what about)\s+/, "");
  if (!q) return null;
  const groups = loadTopics().groups;
  const direct = groups.find((g) => norm(g.label) === q);
  if (direct) return direct;
  return (
    groups.find((g) => norm(g.label).split(" ")[0] === q.split(" ")[0] && q.split(" ").length <= 2) ??
    null
  );
}

/* ------------------------------------------------------------------ */
/* menus                                                               */
/* ------------------------------------------------------------------ */

export const SOMETHING_ELSE = "Something else";

/**
 * Deterministic rotation: the same conversation always sees the same order, and
 * two consecutive menus never show the same five in the same slots.
 */
function seededOrder<T>(items: T[], seed: number): T[] {
  const n = items.length;
  if (n === 0) return [];
  const out: T[] = [];
  const seen = new Set<number>();
  for (let k = 0; k < n; k++) {
    let i = (seed + k * 7) % n;
    let guard = 0;
    while (seen.has(i) && guard < n) {
      i = (i + 1) % n;
      guard++;
    }
    seen.add(i);
    out.push(items[i]!);
  }
  return out;
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 100000;
  return h;
}

export type MenuArgs = {
  /** stable per conversation so the rotation is reproducible in a test */
  seedText: string;
  turn: number;
  /** how many topic buttons, 4-6 */
  size?: number;
  /** entry ids answered in the last turn — related topics come first */
  lastEntryIds?: string[];
  /** topics already offered for content the bot could not answer */
  exclude?: string[];
};

/**
 * The fallback menu: 4-6 topics that have content, rotated, related-first,
 * plus "Something else". Never two buttons — if the registry is empty this
 * returns an empty list and the caller must fall back to the group menu or
 * say nothing at all rather than invent an option.
 */
export function topicMenu(args: MenuArgs): string[] {
  const size = Math.max(4, Math.min(6, args.size ?? 5));
  const exclude = new Set(args.exclude ?? []);
  const pool = contentTopics().filter((t) => !exclude.has(t.id));
  if (pool.length === 0) return [];

  const related = new Set<string>();
  for (const t of pool) {
    if (args.lastEntryIds?.some((id) => t.entryIds.includes(id))) related.add(t.id);
  }
  const head = pool.filter((t) => related.has(t.id));
  const tail = seededOrder(
    pool.filter((t) => !related.has(t.id)),
    hash(args.seedText) + args.turn,
  );
  const ordered = [...head, ...tail].slice(0, size - (head.length >= size ? 0 : 0));

  /* a menu of five identical labels is a bug, not a menu */
  const labels = [...new Set(ordered.map((t) => t.label))].slice(0, size);
  return [...labels, SOMETHING_ELSE];
}

/** The group list, shown first when someone asks what the bot can do. */
export function groupMenu(): string[] {
  const groups = loadTopics().groups;
  const usable = groups.filter((g) => g.topics.some((t) => t.status === "has_content"));
  const shown = usable.length >= 4 ? usable : groups;
  return [...shown.map((g) => g.label), SOMETHING_ELSE];
}

/** The topics inside one group, with the empty ones included and honest. */
export function groupTopicMenu(groupId: string): string[] {
  const g = groupById(groupId);
  if (!g) return [];
  return [...g.topics.slice(0, 6).map((t) => t.label), SOMETHING_ELSE];
}

/**
 * Nearest topics that DO have content, for §3 — offered instead of a dead end.
 * Ranking: same group first, then shared keywords, then registry order.
 */
export function closestWithContent(topic: Topic, k = 3): Topic[] {
  const all = allTopics();
  const pool = contentTopics().filter((t) => t.id !== topic.id);
  const here = all.findIndex((t) => t.id === topic.id);
  const groupIndex = (id: string) => loadTopics().groups.findIndex((g) => g.id === id);
  const words = new Set(
    [...topic.keywords, ...topic.synonyms]
      .flatMap((x) => norm(x).split(" "))
      .filter((w) => w.length > 3),
  );
  const scored = pool.map((t) => {
    let score = 0;
    if (t.group === topic.group) score += 4;
    for (const w of [...t.keywords, ...t.synonyms].flatMap((x) => norm(x).split(" "))) {
      if (words.has(w)) score += 2;
    }
    /* a neighbour in the same or the next group is a better guess than a
     * distant one when nothing else distinguishes them: "note-taking" sits next
     * to the modes, not next to privacy */
    const distance = Math.abs(groupIndex(t.group) - groupIndex(topic.group));
    score -= Math.min(3, distance);
    return { t, score, at: all.findIndex((x) => x.id === t.id), distance };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.distance - b.distance ||
      Math.abs(a.at - here) - Math.abs(b.at - here),
  );
  return scored.slice(0, Math.max(0, k)).map((s) => s.t);
}

/** Group ids that own at least one topic with content — for the first menu. */
export function contentGroups(): Array<{ id: string; label: string; count: number }> {
  return loadTopics()
    .groups.map((g) => ({
      id: g.id,
      label: g.label,
      count: g.topics.filter((t) => t.status === "has_content").length,
    }))
    .filter((g) => g.count > 0);
}

/** For the review sheets: every topic that cannot be served yet. */
export function topicsWithoutContent(): Topic[] {
  return allTopics().filter((t) => t.status !== "has_content");
}
