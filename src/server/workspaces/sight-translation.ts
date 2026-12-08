/**
 * Sight translation — the deterministic half.
 *
 * The UI uploads (or pastes) a consent, intake or discharge form and gets back
 * the same document, split into clauses, with three things attached to every
 * clause:
 *
 *   glossary    the approved terms this clause contains, in the approved
 *               rendering — **locked**, i.e. not editable in the review table.
 *               The list comes from `knowledge/glossary.md`; this module never
 *               writes a term of its own.
 *   risk        the rules that make a clause require a human sign-off: a dose
 *               or a number, an allergy, a negation, a legal consent line.
 *   text        the clause exactly as it appeared. No rewriting, no translating,
 *               no paraphrasing — the tool marks up what is there.
 *
 * That last sentence is the product's whole safety story. A machine that
 * invented a dose or dropped a "not" in a consent form would be dangerous, so
 * this one does not write medical or legal prose at all: it segments, it looks
 * terms up in an approved list, and it flags. A human signs every risky clause
 * off, by name, before the export is printable.
 *
 * Pure functions only — the route is a thin wrapper, and the tests can call this
 * directly with no server.
 */

export type RiskKind =
  | "dosage"
  | "number"
  | "allergy"
  | "negation"
  | "consent"
  | "date_time";

export type Risk = {
  kind: RiskKind;
  /** the exact substring that triggered the rule */
  match: string;
  /** why a human has to look at this clause */
  why: string;
  /** how bad it is if it slips: "high" blocks the export until signed */
  severity: "high";
};

export type GlossaryHit = {
  term: string;
  /** the approved rendering (as written in knowledge/glossary.md) */
  approved: string;
  source: string;
};

export type Clause = {
  id: string;
  /** the clause as it appears in the document; never rewritten */
  text: string;
  /** paragraph/section the clause came from, when the file has headings */
  heading?: string;
  glossary: GlossaryHit[];
  risks: Risk[];
  /** needs a named human before the export is printable */
  signOffRequired: boolean;
};

export type SightTranslation = {
  clauses: Clause[];
  /** distinct approved terms found, in document order */
  glossary: GlossaryHit[];
  /** the locked glossary: an approved term is never editable here */
  lockedTerms: string[];
  stats: {
    clauses: number;
    riskClauses: number;
    highRisk: number;
    glossaryHits: number;
  };
  /** what the tool refuses to do, stated in the document itself */
  disclaimer: string;
};

/* ------------------------------------------------------------------ */
/* segmentation                                                        */
/* ------------------------------------------------------------------ */

/** A heading looks like `CONSENT`, `SECTION A`, or `3. Consent`. */
const HEADING = /^\s*(?:(?:section|part|article)\s+[A-Z0-9]+\b.*|[A-Z][A-Z \-/]{3,})/;
/**
 * A numbered section title — `1. Medication`, `2) Allergies`.
 *
 * This exists because a form's sections are almost never shouted in capitals,
 * and an unrecognised `1. Medication` does not just lose its heading: the
 * sentence splitter then cuts the title off the next line and the reviewer is
 * shown the fragment "Discharge summary 1." as if it were a clause. It is
 * deliberately narrow — one or two digits, a short title of capitalised words,
 * no terminal punctuation — so a numbered list item stays a clause.
 */
const NUMBERED_HEADING = /^\s*\d{1,2}[.)]\s+[A-Z][A-Za-z][A-Za-z \-/&,']{0,58}$/;

/** Never split inside these — a decimal, a time, an abbreviation. */
const PROTECT = [
  /\b\d+\.\d+\b/g, // 2.5 mg
  /\b\d{1,2}:\d{2}\b/g, // 14:30
  /\b(?:mr|mrs|ms|dr|st|e\.g|i\.e|etc|vs|no)\./gi,
];

function protect(text: string): { masked: string; restore: (s: string) => string } {
  const store: string[] = [];
  let masked = text;
  for (const re of PROTECT) {
    masked = masked.replace(re, (m) => {
      store.push(m);
      return `\u0000${store.length - 1}\u0000`;
    });
  }
  return {
    masked,
    restore: (s: string) =>
      s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => store[Number(i)] ?? ""),
  };
}

/**
 * Split a document into clauses.
 *
 * A clause is a sentence, plus the clause it hangs off when a sentence is too
 * short to stand alone ("He agreed." after a long conditional). Headings are
 * carried onto the clauses under them so a reviewer sees where a clause lives.
 * Nothing is dropped and nothing is merged across a paragraph boundary.
 */
export function segmentClauses(text: string): Array<{ text: string; heading?: string }> {
  const lines = String(text ?? "").split(/\r?\n/);
  const out: Array<{ text: string; heading?: string }> = [];
  let heading: string | undefined;

  const pushSentences = (paragraph: string) => {
    const { masked, restore } = protect(paragraph.replace(/\s+/g, " ").trim());
    if (!masked) return;
    /* split on sentence enders that are followed by a capital or end-of-line */
    const pieces = masked
      .split(/(?<=[.!?;])\s+(?=[A-Z0-9(“"'\u00c0-\u024f])/)
      .map((p) => restore(p).trim())
      .filter((p) => p.length > 0);
    for (const piece of pieces) {
      /* a fragment this short is not a clause on its own; keep it with the
       * previous one rather than showing the reviewer half a sentence */
      if (piece.length < 12 && out.length > 0 && out[out.length - 1]!.heading === heading) {
        const prev = out[out.length - 1]!;
        prev.text = `${prev.text} ${piece}`.trim();
        continue;
      }
      out.push({ text: piece, ...(heading ? { heading } : {}) });
    }
  };

  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length === 0) return;
    pushSentences(buffer.join(" "));
    buffer = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    /* markdown headings and numbered sections */
    if (/^#{1,6}\s+/.test(line)) {
      flush();
      heading = line.replace(/^#{1,6}\s+/, "").trim();
      continue;
    }
    if ((HEADING.test(line) || NUMBERED_HEADING.test(line)) && line.length <= 80 && !/[.!?;]$/.test(line)) {
      flush();
      heading = line;
      continue;
    }
    /* a bullet or a "Label: value" line is its own clause */
    if (/^[-*•]\s+/.test(line) || /^[A-Z][A-Za-z /]{2,30}:/.test(line)) {
      flush();
      pushSentences(line);
      continue;
    }
    buffer.push(line);
  }
  flush();
  return out;
}

/* ------------------------------------------------------------------ */
/* glossary                                                           */
/* ------------------------------------------------------------------ */

/**
 * Parse `knowledge/glossary.md` into approved terms.
 *
 * The glossary is the source of truth (headings + its `keywords:` lines). Only
 * entries whose `status` is `approved` are used; a draft or a `[NEEDS EXPERT]`
 * placeholder is never a locked term. Nothing here invents a rendering: the
 * "approved" text is the entry's own heading.
 */
export function loadApprovedGlossary(markdown: string): GlossaryHit[] {
  const sections = String(markdown ?? "").split(/\n(?=##\s+)/);
  const terms: GlossaryHit[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    const head = section.match(/^##\s+(.+)$/m)?.[1]?.trim();
    if (!head) continue;
    /* status must be approved; a missing status is not an approval */
    const status = section.match(/^[-*]\s*status:\s*(\w+)/im)?.[1]?.toLowerCase();
    if (status !== "approved") continue;
    const keywords = section
      .split("\n")
      .filter((l) => /^[-*]\s*keywords:/i.test(l))
      .flatMap((l) => l.replace(/^[-*]\s*keywords:\s*/i, "").split(","))
      .map((k) => k.trim())
      .filter(Boolean);
    /* the heading, its terms before a "compared with", and the keyword list */
    const headTerms = head
      .split(/\s+(?:compared with|vs\.?|versus)\s+/i)[0]!
      .split(/[,;]/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3 && t.length <= 40);
    for (const term of [...headTerms, ...keywords]) {
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      /* a keyword that is itself a placeholder is never approved */
      if (/needs expert|todo|tbd/i.test(term)) continue;
      seen.add(key);
      terms.push({ term, approved: head, source: "knowledge/glossary.md" });
    }
  }
  return terms.sort((a, b) => b.term.length - a.term.length);
}

/** Which approved terms appear in a clause. Longest-first, no overlaps. */
export function glossaryHits(clause: string, glossary: GlossaryHit[]): GlossaryHit[] {
  const lower = ` ${String(clause ?? "").toLowerCase()} `;
  const taken: Array<[number, number]> = [];
  const out: GlossaryHit[] = [];
  for (const entry of glossary) {
    const needle = entry.term.toLowerCase();
    let from = 0;
    for (;;) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      const end = at + needle.length;
      /* a word boundary on both sides — "consent" is not inside "consenting" */
      const before = lower[at - 1] ?? " ";
      const after = lower[end] ?? " ";
      const bounded = !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after);
      if (bounded && !taken.some(([s, e]) => at < e && end > s)) {
        taken.push([at, end]);
        /* one entry, once per clause: several keywords of the same approved
         * entry ("intake", "is intake") are still one term to lock */
        if (!out.some((o) => o.approved === entry.approved)) out.push(entry);
      }
      from = end;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* risk rules                                                          */
/* ------------------------------------------------------------------ */

const RULES: Array<{ kind: RiskKind; re: RegExp; why: string }> = [
  {
    kind: "dosage",
    /* a number with a unit, or "twice daily"/"every 8 hours" */
    re: /\b\d+(?:\.\d+)?\s?(?:mg|mcg|g|ml|l|units?|iu|tablets?|capsules?|drops?|puffs?|ml\/kg|mg\/kg)\b|\b(?:once|twice|three times|four times)\s+(?:a|per)\s+day\b|\bevery\s+\d+\s+(?:hours?|hrs?)\b/gi,
    why: "A dose is a number that must not be mistranslated.",
  },
  {
    kind: "allergy",
    re: /\b(?:allerg(?:y|ies|ic)|anaphyla\w*|intoleran\w*)\b/gi,
    why: "An allergy changes what may be given — a human reads this clause.",
  },
  {
    kind: "negation",
    re: /\b(?:not|no|never|none|without|denies|denied|refuses?|declines?|cannot|can't|do not|does not|did not|isn't|aren't|don't|doesn't|won't|nor|except)\b/gi,
    why: "A negation reverses the meaning of the clause; a dropped \"not\" is a safety event.",
  },
  {
    kind: "consent",
    re: /\b(?:consent|consents?|authori[sz](?:e|es|ed|ation)|agree(?:s|d)?|permission|refusal|declin(?:e|es|ed|ation)|signature|signed|legal guardian|next of kin|withdraw(?:s|al)?)\b/gi,
    why: "A legal consent line is binding text — the rendering must be signed off.",
  },
  {
    kind: "number",
    re: /\b\d+(?:[.,]\d+)?\b/g,
    why: "Numbers (doses, frequencies, scores) are the most dangerous thing to get wrong.",
  },
  {
    kind: "date_time",
    re: /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s*\d{4})?\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{1,2}:\d{2}\s?(?:am|pm)?\b/gi,
    why: "A date or appointment time has to be read exactly.",
  },
];

/** Every risk the rules find. A clause with any risk needs a sign-off. */
export function clauseRisks(clause: string): Risk[] {
  const text = String(clause ?? "");
  const out: Risk[] = [];
  const seen = new Set<string>();
  for (const rule of RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const match = m[0].trim();
      if (!match) continue;
      const key = `${rule.kind}:${match.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: rule.kind, match, why: rule.why, severity: "high" });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* the document                                                        */
/* ------------------------------------------------------------------ */

export const DISCLAIMER =
  "This tool marks up a document for a human reviewer. It does not translate, " +
  "summarise or advise, and every clause flagged below needs a named sign-off " +
  "before the export is used with a patient.";

export function analyzeSightTranslation(
  text: string,
  opts: { glossary?: GlossaryHit[] } = {},
): SightTranslation {
  const glossary = opts.glossary ?? [];
  const raw = segmentClauses(text);
  const clauses: Clause[] = raw.map((c, i) => {
    const hits = glossaryHits(c.text, glossary);
    const risks = clauseRisks(c.text);
    return {
      id: `c${i + 1}`,
      text: c.text,
      ...(c.heading ? { heading: c.heading } : {}),
      glossary: hits,
      risks,
      signOffRequired: risks.length > 0,
    };
  });
  const locked = [...new Set(clauses.flatMap((c) => c.glossary.map((g) => g.approved)))];
  const distinctGlossary: GlossaryHit[] = [];
  for (const c of clauses) {
    for (const g of c.glossary) {
      if (!distinctGlossary.some((d) => d.term.toLowerCase() === g.term.toLowerCase())) {
        distinctGlossary.push(g);
      }
    }
  }
  return {
    clauses,
    glossary: distinctGlossary,
    lockedTerms: locked,
    stats: {
      clauses: clauses.length,
      riskClauses: clauses.filter((c) => c.signOffRequired).length,
      highRisk: clauses.reduce((n, c) => n + c.risks.length, 0),
      glossaryHits: clauses.reduce((n, c) => n + c.glossary.length, 0),
    },
    disclaimer: DISCLAIMER,
  };
}

/** Can the document be exported? Every risky clause needs a name. */
export function exportReady(
  doc: SightTranslation,
  signOffs: Record<string, { name: string; at: string } | undefined>,
): { ready: boolean; missing: string[] } {
  const missing = doc.clauses
    .filter((c) => c.signOffRequired && !signOffs[c.id]?.name?.trim())
    .map((c) => c.id);
  return { ready: missing.length === 0, missing };
}
