/**
 * Answer-shaping helpers for repeats, ellipsis follow-ups and term lookup.
 *
 * Extracted from `dialog/machine.ts` (Phase 2, §16.9). The machine had grown
 * four thousand lines of `runDialog` plus a tail of pure helpers underneath it.
 * These four are pure functions over strings and the knowledge base — no state,
 * no deps, no side effects — so they are the safest possible first seam: moving
 * them cannot change behaviour, and every caller keeps the same name.
 *
 * Why bother, if they are only helpers? Because `runDialog` is a 4,000-line
 * async generator and the only way to make it readable is to stop it being the
 * place where unrelated things live. A helper that answers "what does 'that'
 * refer to" has nothing to do with booking slots, and keeping it inside the
 * generator is what makes the generator unreadable.
 */
import { getKnowledge } from "../../knowledge/loader";
import { loadIntents, loadVocab } from "../../rules/load";
import { normalize } from "../../rules/normalize";


/** Knowledge-term tokens of the last query ("what is interpretation" -> "interpretation"). */
export function contextTokens(query: string): string {
  const vocab = loadVocab();
  const STOP = new Set([
    "what", "is", "are", "was", "the", "a", "an", "of", "for", "to", "in",
    "on", "my", "your", "i", "you", "we", "it", "that", "this", "do", "does",
    "did", "can", "how", "when", "who", "why", "and", "or", "with", "at", "be",
  ]);
  return query
    .split(/[^a-z0-9]+/)
    .filter((w) => w && vocab.has(w) && !STOP.has(w))
    .join(" ");
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Resolve short follow-ups against the last answer's context:
 *   "what about video?"      -> "video interpretation"   (modes entry)
 *   "and phone?"              -> "phone interpretation"
 *   "how much for that?"      -> "interpretation cost"    (pricing entry)
 *   "what does that mean?"    -> "meaning of interpretation"
 * Returns null when the message isn't an ellipsis follow-up.
 */
export function ellipsisQuery(raw: string, lastQuery: string | null): string | null {
  const n = normalize(raw);
  if (!n) return null;
  const ctx = lastQuery ? contextTokens(lastQuery) : "";
  let m: RegExpMatchArray | null;
  if ((m = n.match(/^what about (.+)$/))) {
    return ctx ? `${m[1]} ${ctx}` : m[1]!;
  }
  if ((m = n.match(/^and ([a-z0-9 ]{1,30})$/))) {
    return ctx ? `${m[1]} ${ctx}` : m[1]!;
  }
  if (/^how much for (that|this|it)$/.test(n)) {
    return ctx ? `${ctx} cost` : "pricing";
  }
  if (/^what does (that|it) mean$/.test(n)) {
    return ctx ? `meaning of ${ctx}` : null;
  }
  return null;
}

/**
 * R2.1 — the glossary entry that literally mentions a term.
 *
 * Word-boundary match on the entry body (and its title), shortest body wins so
 * a one-line definition is not buried inside a long FAQ answer. Returns null
 * when the approved material never uses the term — the caller then answers
 * "I don't have that term yet" instead of serving an unrelated entry.
 */
export function termEntry(
  term: string,
): { id: string; title: string; answer: string; fileTitle: string } | null {
  /* R6: the term arrives with its determiner — definitionQuery is "a
   * no-show" — and the first word was then "a", so the heading rule matched
   * any title containing the word "a" and anchored on the wrong entry. */
  const needle = String(term ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:a|an|the)\s+/, "");
  if (needle.length < 3) return null;
  const escaped = escapeRegex(needle);
  const re = new RegExp(`\\b${escaped}s?\\b`, "i");
  const data = getKnowledge();
  /* R6: the heading decides first. "cancellation" is not printed in the
   * heading "Cancelling and rescheduling", so the old literal title test fell
   * through to the body and the shortest entry that mentions the word won —
   * the new Refunds entry — so "what is the cancellation policy" was anchored
   * on "Refunds". A heading that starts with the same six letters names it. */
  const head = (needle.split(/\s+/)[0] ?? needle).replace(/s$/, "");
  const stem = head.slice(0, 6);
  const headedBy = (title: string): boolean =>
    (title.toLowerCase().match(/[a-z]+/g) ?? []).some(
      (w) => w === head || w === needle || (stem.length >= 4 && w.startsWith(stem)),
    );
  const data0 = data.entries;
  /* An exact word in the heading beats a stem match: "interpretation" is
   * printed in "What interpretation is" and only stemmed into "Consecutive
   * interpreting", so the exact match is the entry that defines the term. */
  const exactInTitle = (title: string): boolean =>
    (title.toLowerCase().match(/[a-z]+/g) ?? []).some((w) => w === head || w === needle);
  const headed =
    head.length >= 3
      ? data0
          .filter((e) => headedBy(e.title))
          .sort(
            (a, b) =>
              Number(exactInTitle(b.title)) - Number(exactInTitle(a.title)) ||
              a.answer.length - b.answer.length,
          )
      : [];
  if (headed.length > 0) {
    const bestHeaded = headed[0]!;
    return {
      id: bestHeaded.id,
      title: bestHeaded.title,
      answer: bestHeaded.answer.trim(),
      fileTitle: bestHeaded.fileTitle,
    };
  }
  const hits = data.entries.filter((e) => re.test(e.answer) || re.test(e.title));
  if (hits.length === 0) return null;
  const withTitle = hits.filter((e) => re.test(e.title));
  const pool = withTitle.length > 0 ? withTitle : hits;
  pool.sort((a, b) => a.answer.length - b.answer.length);
  const best = pool[0]!;
  return { id: best.id, title: best.title, answer: best.answer.trim(), fileTitle: best.fileTitle };
}

/** Phase 4: human-readable intent label for "Did you mean X or Y?" replies. */
export function intentLabel(id: string): string {
  const def = loadIntents().find((i) => i.id === id);
  return def?.label ?? id.replace(/_/g, " ");
}

/** Phase 4 (task 6): "repeat" resends the last answer, shorter. */
export const REPEAT_REQUEST =
  /\b(repeat|say (that|it) again|what did you say|come again|once more|again please)\b/;

export function shortenForRepeat(text: string): string {
  const srcMatch = text.match(/\n\nSource: [^\n]+/);
  const source = srcMatch ? srcMatch[0] : "";
  const body = source ? text.slice(0, text.length - source.length) : text;
  const sentences = body.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length >= 2) {
    const short = sentences.slice(0, 2).join(" ");
    if (short.length < body.length) return short + source;
  }
  const paras = body.split(/\n\n+/).filter(Boolean);
  if (paras.length >= 2 && paras[0]!.length < body.length) {
    return paras[0]! + source;
  }
  return body; // already short — resend as-is
}

/**
 * First sentence of an answer, for a mid-flow interruption.
 *
 * Phase 3E: when the opening sentence is a statement and a later one asks the
 * question, the question is what the user needs — "I don't have an entry for
 * that term yet." alone leaves them nowhere to go, while "Which term do you
 * mean?" is the whole point of the reply.
 */
export function firstSentence(text: string): string {
  const sentences = String(text ?? "").match(/[^.!?\n]*[.!?]+/g) ?? [];
  if (sentences.length === 0) return String(text ?? "").trim();
  const head = sentences[0]!.trim();
  if (head.includes("?")) return head;
  const question = sentences.find((x) => x.includes("?"));
  return question ? question.trim() : head;
}

/** One sentence + the `Source:` line, for knowledge answers mid-flow. */
export function firstSentenceWithSource(text: string): string {
  const t = String(text ?? "");
  const srcIdx = t.indexOf("\n\nSource: ");
  const body = srcIdx >= 0 ? t.slice(0, srcIdx) : t;
  const source = srcIdx >= 0 ? t.slice(srcIdx) : "";
  return firstSentence(body) + source;
}
