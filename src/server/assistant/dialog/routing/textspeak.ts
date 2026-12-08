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

/** Expand the closed list above. Whole words only, case-insensitive. */
export function expandTextspeak(text: string): string {
  const input = String(text ?? "");
  if (!input) return input;
  return input.replace(/[A-Za-z]+/g, (word) => {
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
}
