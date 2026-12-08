/**
 * Text-speak, expanded.
 *
 * People type "do u support french", "r u open", "whats ur price". The rules,
 * the slot parsers and the language registry all read English, so "do u support
 * french" reached the classifier as a sentence containing no availability verb
 * and fell through to "I don't have that information — nothing in the approved
 * material answers “do u support french”". That reply is honest, but the person
 * had asked a question the bot can answer.
 *
 * This expands only the handful of abbreviations that are unambiguous as whole
 * words. It does not "fix" spelling (that is `repairQuery`'s job, and it is
 * allowed to say no), and it never rewrites a word that could be a language
 * name or a place name — the mapping is closed and small on purpose.
 */
const EXPANSIONS: Record<string, string> = {
  u: "you",
  r: "are",
  ur: "your",
  urs: "yours",
  pls: "please",
  plz: "please",
  thx: "thanks",
  thanx: "thanks",
  whats: "what is",
  dont: "do not",
  doesnt: "does not",
  cant: "cannot",
  wont: "will not",
  im: "i am",
  ive: "i have",
  id: "i would",
  wana: "want to",
  wanna: "want to",
  gonna: "going to",
  hav: "have",
  wnt: "want",
  nid: "need",
  abt: "about",
  b4: "before",
  msg: "message",
  info: "information",
};

/**
 * Spans that must never be rewritten.
 *
 * A booking reference is an opaque identifier, but it is made of letters that
 * are also chat abbreviations: `BK-MXF6FE8U-C` contains a letter run "U". The
 * whole-word match below reaches it because the hyphens delimit it, so the
 * expansion turned the user's reference into `BK-MXF6FE8YOU-C`, the lookup
 * missed, and the assistant told a person with a real booking that it
 * couldn't find one. That failed intermittently — only references containing
 * `u`, `r`, `id`, `b4`, `im`, `thx`, `info`, `msg` or `hav` were hit, and a
 * generated id is random — which is why it never reproduced in a single run.
 *
 * An identifier the user copied from a confirmation is data, not prose. The
 * same reasoning covers em dashes in email addresses and URLs.
 */
const OPAQUE: RegExp[] = [
  /\bBK-[A-Za-z0-9-]+/gi, // booking reference
  /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g, // email address
  /https?:\/\/\S+/gi, // URL
];

/** Expand the closed list above. Whole words only, case-insensitive. */
export function expandTextspeak(text: string): string {
  const input = String(text ?? "");
  if (!input) return input;

  /* Mask the opaque spans, expand, then put them back untouched. Masking rather
   * than skipping per-match keeps the replace callback simple and cannot
   * half-expand a span that partially matched. */
  const kept: string[] = [];
  let masked = input;
  for (const pattern of OPAQUE) {
    masked = masked.replace(pattern, (m) => {
      kept.push(m);
      return `\u0000${kept.length - 1}\u0000`;
    });
  }

  const expandedText = masked.replace(/[A-Za-z]+/g, (word) => {
    const lower = word.toLowerCase();
    const expanded = EXPANSIONS[lower];
    if (!expanded) return word;
    /* Keep a capitalised start of sentence capitalised, so the text still reads
     * as something a person wrote. */
    if (word[0] && word[0] === word[0].toUpperCase()) {
      return expanded[0]!.toUpperCase() + expanded.slice(1);
    }
    return expanded;
  });

  return expandedText.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => kept[Number(i)] ?? "");
}
