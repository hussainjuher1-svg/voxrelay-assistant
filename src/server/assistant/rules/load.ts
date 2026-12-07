import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { romanizedPacks } from "../nlu/romanized";

/**
 * Loads intent + knowledge YAML data files (Phase 1, task 4/5).
 * Data lives in rules/intents/*.yaml — the logic in classify.ts/reply.ts
 * contains no hardcoded intents or reply strings.
 * Loaded once per process, then cached.
 */

export type IntentVariantSets = {
  casual: string[];
  formal: string[];
  escalated?: string[];
  /** Phase 4 (task 4): translated variants ([TODO: confirm with owner]) */
  bn?: string[];
  hi?: string[];
};

export type IntentDef = {
  id: string;
  /** Phase 4: human-readable name for clarifying questions ("bookings") */
  label?: string;
  priority: number;
  patterns: string[];
  examples: string[];
  variants: IntentVariantSets;
};

export type KnowledgeDef = {
  terms: string[];
};

let cachedIntents: IntentDef[] | null = null;
let cachedVocab: Set<string> | null = null;
let cachedComplaintLexicon: ComplaintLexicon | null = null;

/** Phase 3B (fix 3): profanity / frustration lexicon. */
export type ComplaintLexicon = { words: string[]; phrases: string[] };

function intentsDir(): string {
  return path.join(process.cwd(), "src", "server", "assistant", "rules", "intents");
}

export function loadIntents(): IntentDef[] {
  if (cachedIntents) return cachedIntents;
  const dir = intentsDir();
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") && f !== "knowledge.yaml")
    .sort();
  const intents: IntentDef[] = [];
  for (const file of files) {
    const raw = readFileSync(path.join(dir, file), "utf8");
    const doc = parse(raw) as IntentDef;
    if (!doc?.id || !Array.isArray(doc.patterns) || !doc.variants) {
      throw new Error(`Invalid intent file: ${file}`);
    }
    intents.push({
      id: doc.id,
      ...(doc.label ? { label: doc.label } : {}),
      priority: doc.priority ?? 0,
      patterns: doc.patterns,
      examples: doc.examples ?? [],
      variants: {
        casual: doc.variants.casual ?? [],
        formal: doc.variants.formal ?? [],
        ...(doc.variants.escalated ? { escalated: doc.variants.escalated } : {}),
        ...(doc.variants.bn ? { bn: doc.variants.bn } : {}),
        ...(doc.variants.hi ? { hi: doc.variants.hi } : {}),
      },
    });
  }
  if (!intents.some((i) => i.id === "unknown")) {
    throw new Error("missing unknown intent");
  }
  /* R4: romanized examples are PATTERNS, not decoration. "kal 3 tar somoy
   * lagbe" contains no English keyword, so the only way a data file can teach
   * the classifier is for its examples to be scored. They are appended after
   * the English patterns and checked first only when they match exactly. */
  for (const pack of romanizedPacks()) {
    for (const intent of intents) {
      const extra = pack.examples[intent.id];
      if (!extra?.length) continue;
      const seen = new Set(intent.patterns);
      for (const example of extra) if (!seen.has(example)) intent.patterns.push(example);
    }
  }
  cachedIntents = intents;
  return intents;
}

export function loadKnowledge(): KnowledgeDef {
  const raw = readFileSync(
    path.join(intentsDir(), "knowledge.yaml"),
    "utf8",
  );
  return parse(raw) as KnowledgeDef;
}

/**
 * Vocabulary for fuzzy matching: canonical pattern tokens + knowledge
 * terms (Phase 1, task 3). Examples are deliberately excluded — they may
 * contain raw typos ("waht") which would otherwise become exact vocab
 * entries and shadow the canonical term they should resolve to.
 */
export function loadVocab(): Set<string> {
  if (cachedVocab) return cachedVocab;
  const vocab = new Set<string>();
  for (const intent of loadIntents()) {
    for (const p of intent.patterns) {
      for (const t of p.split(/\s+/)) if (t) vocab.add(t);
    }
  }
  for (const t of loadKnowledge().terms) vocab.add(t);
  cachedVocab = vocab;
  return vocab;
}

/**
 * Profanity/frustration lexicon used to fire the complaint intent and to
 * block greeting/smalltalk (Phase 3B, fix 3).
 */
export function loadComplaintLexicon(): ComplaintLexicon {
  if (cachedComplaintLexicon) return cachedComplaintLexicon;
  const raw = readFileSync(
    path.join(intentsDir(), "..", "lexicons", "complaint.yaml"),
    "utf8",
  );
  const doc = parse(raw) as ComplaintLexicon;
  cachedComplaintLexicon = {
    words: (doc.words ?? []).map((w) => w.toLowerCase()),
    phrases: (doc.phrases ?? []).map((w) => w.toLowerCase()),
  };
  return cachedComplaintLexicon;
}

/** Test hook: clear caches so env/data changes are picked up. */
export function resetRulesCache(): void {
  cachedIntents = null;
  cachedVocab = null;
  cachedComplaintLexicon = null;
}
