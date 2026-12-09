/**
 * Live notes — the deterministic extractor.
 *
 * Takes a transcript (typed, pasted, or streamed in from the browser's
 * `SpeechRecognition`) and pulls out the four lists a booking desk actually
 * needs while the session is still running:
 *
 *   medications  drug names with their dose, route, frequency and duration
 *   numbers      numbers, dates and appointments, normalised enough to copy
 *   allergies    allergies, symptoms and NEGATIONS (the "no"/"denies" list)
 *   verify       terms it is not sure about, with the reason it is unsure
 *
 * Two hard rules, both of them the point of the feature:
 *
 *   1. It is a MARKER, not a translator and not a clinical decision. It never
 *      invents a drug name, never completes a dose, and never writes a sentence
 *      of its own — every value it returns is a substring of the transcript
 *      (or a normalised date built from one). "Terms to verify" exists so the
 *      missing cases are visible instead of guessed.
 *   2. It is deterministic and fast: pure regexes and Maps over the new text
 *      only, so a 50-line transcript is extracted in well under a millisecond
 *      and the incremental path (one new line) costs even less. The route and
 *      the tests assert a p95 well inside the 20 ms budget.
 */

export type MedEntry = {
  /** the drug exactly as it was said, capitalised for display only */
  name: string;
  dose?: string;
  route?: string;
  frequency?: string;
  duration?: string;
  /** the words this entry was read from */
  evidence: string;
};

export type NumberEntry = {
  raw: string;
  kind: "number" | "date" | "time" | "appointment" | "duration";
  /** a copy-ready normalisation; never a new fact */
  normalized?: string;
};

export type AllergyEntry = {
  kind: "allergy" | "symptom" | "negation";
  text: string;
};

export type VerifyEntry = {
  text: string;
  /** why a human should look at it */
  reason: string;
};

export type LiveNotes = {
  medications: MedEntry[];
  numbers: NumberEntry[];
  allergies: AllergyEntry[];
  verify: VerifyEntry[];
};

export const EMPTY_NOTES: LiveNotes = {
  medications: [],
  numbers: [],
  allergies: [],
  verify: [],
};

/* ------------------------------------------------------------------ */
/* vocabularies                                                        */
/* ------------------------------------------------------------------ */

/**
 * Drug names. A small, explicit list, not a guess: the repo already ships one
 * (`data/drug_names.yaml`, used by the safety layer) and this module accepts it
 * as data. When a name is not in the list the extractor says so in
 * `verify` — it never labels an unknown word "medication".
 */
export const DEFAULT_DRUG_NAMES = [
  "paracetamol", "acetaminophen", "ibuprofen", "aspirin", "amoxicillin",
  "amoxiclav", "azithromycin", "ceftriaxone", "ciprofloxacin", "metronidazole",
  "doxycycline", "penicillin", "insulin", "metformin", "glibenclamide",
  "atorvastatin", "simvastatin", "amlodipine", "losartan", "ramipril",
  "bisoprolol", "atenolol", "furosemide", "spironolactone", "warfarin",
  "heparin", "clopidogrel", "salbutamol", "prednisolone", "dexamethasone",
  "omeprazole", "ranitidine", "ondansetron", "morphine", "tramadol",
  "codeine", "diazepam", "midazolam", "levothyroxine", "sertraline",
  "fluoxetine", "amitriptyline", "gabapentin", "sodium valproate", "phenytoin",
];

const ALLERGY_CUES =
  /\b(?:allerg(?:y|ies|ic)\s+to|allergic\s+to|anaphyla\w*|intoleran\w*\s+to)\b/i;
/** A sentence about a reaction is about what to avoid, not what is being given. */
const REACTION_CUES =
  /\b(?:allerg\w*|rash|reaction|anaphyla\w*|intoleran\w*|side[ -]?effects?|sensitivity)\b/i;
const SYMPTOM_WORDS = [
  "pain", "fever", "cough", "nausea", "vomiting", "vomited", "dizziness",
  "dizzy", "headache", "rash", "swelling", "swollen", "bleeding", "diarrhoea",
  "diarrhea", "shortness of breath", "breathless", "chest pain", "weakness",
  "fatigue", "sore throat", "infection", "seizure", "palpitations",
  "constipation", "insomnia", "confusion", "numbness", "tingling",
];
const NEGATION_CUES =
  /\b(?:no|not|never|none|denies|denied|without|refuses?|declines?|cannot|can't|do not|does not|did not|isn't|aren't|don't|doesn't|won't|nor|negative for)\b/i;

const ROUTES =
  /\b(?:by mouth|orally|oral|i\.v\.|iv|intravenous|i\.m\.|im|intramuscular|subcut\w*|s\.c\.|topical\w*|inhaled|nebulised|nebulized|rectal\w*|sublingual|eye drops?|ear drops?)\b/i;

const FREQUENCIES =
  /\b(?:(?:once|twice|three times|four times)(?:\s+(?:a|per)\s+day)?|every\s+\d+\s+(?:hours?|hrs?)|(?:o\.d\.|b\.d\.|t\.d\.s\.|q\.d\.s\.|q\.h\.s\.|p\.r\.n\.|stat|daily|nightly|weekly|mane|nocte|bd|tds|qid|od|prn))\b/i;

const DURATIONS =
  /\b(?:for\s+)?(\d+|one|two|three|four|five|six|seven|ten|fourteen)\s+(days?|weeks?|months?)\b/i;

const DOSE =
  /\b(\d+(?:\.\d+)?)\s?(mg|mcg|g|ml|units?|iu|tablets?|capsules?|drops?|puffs?|mg\/kg|ml\/kg)\b/i;

const DATE_SHAPES = [
  /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g,
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?\b/gi,
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi,
  /\btomorrow\b|\bnext week\b|\bthis afternoon\b|\btonight\b/gi,
];
const TIME_SHAPE = /\b\d{1,2}(?::\d{2})?\s?(?:am|pm|a\.m\.|p\.m\.)\b|\b\d{1,2}:\d{2}\b/gi;
const APPOINTMENT_CUE = /\b(?:appointment|follow[- ]?up|review|visit|booked|scheduled)\b/i;

/* ------------------------------------------------------------------ */
/* extraction                                                          */
/* ------------------------------------------------------------------ */

function sentences(text: string): string[] {
  return String(text ?? "")
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** `panadol` is paracetamol's trade name and the only alias we claim. */
const ALIASES: Record<string, string> = {
  panadol: "paracetamol",
  calpol: "paracetamol",
  brufen: "ibuprofen",
  nurofen: "ibuprofen",
};

/**
 * The medications mentioned in one piece of text.
 *
 * A drug is reported only when its NAME is in the vocabulary; the dose, route,
 * frequency and duration are attached when they appear in the same sentence as
 * the name. Anything else about medicines — "the white tablet", "his usual
 * medicine" — is not guessed at, it is not reported.
 */
export function extractMedications(sentence: string, names: string[] = DEFAULT_DRUG_NAMES): MedEntry[] {
  const lower = String(sentence ?? "").toLowerCase();
  const out: MedEntry[] = [];
  const vocab = new Map<string, string>();
  for (const n of names) vocab.set(n.toLowerCase(), n);
  for (const [alias, canonical] of Object.entries(ALIASES)) vocab.set(alias, canonical);

  for (const [word, canonical] of vocab) {
    const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    if (!re.test(lower)) continue;
    if (out.some((m) => m.name.toLowerCase() === canonical.toLowerCase())) continue;
    const dose = sentence.match(DOSE)?.[0]?.trim();
    /* "I had a rash with penicillin" is an ALLERGY, not something being taken.
     * A bare name in a reaction sentence is only reported as a medication when
     * a dose is there to prove it is being given. */
    if (!dose && REACTION_CUES.test(sentence)) continue;
    const route = sentence.match(ROUTES)?.[0]?.trim();
    const freq = sentence.match(FREQUENCIES)?.[0]?.trim();
    const dur = sentence.match(DURATIONS)?.[0]?.replace(/^for\s+/i, "").trim();
    out.push({
      name: canonical.charAt(0).toUpperCase() + canonical.slice(1),
      ...(dose ? { dose } : {}),
      ...(route ? { route } : {}),
      ...(freq ? { frequency: freq } : {}),
      ...(dur ? { duration: dur } : {}),
      evidence: sentence.trim(),
    });
  }
  return out;
}

/** Numbers, dates, times and appointments — de-duplicated, in order. */
export function extractNumbers(text: string): NumberEntry[] {
  const out: NumberEntry[] = [];
  const seen = new Set<string>();
  const add = (entry: NumberEntry) => {
    const key = `${entry.kind}:${entry.raw.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  const source = String(text ?? "");

  for (const re of DATE_SHAPES) {
    const rx = new RegExp(re.source, re.flags);
    let m: RegExpExecArray | null;
    while ((m = rx.exec(source)) !== null) {
      const raw = m[0].trim();
      if (!raw) continue;
      add({
        raw,
        kind: APPOINTMENT_CUE.test(source) ? "appointment" : "date",
        normalized: normalizeDate(raw),
      });
    }
  }
  {
    const rx = new RegExp(TIME_SHAPE.source, TIME_SHAPE.flags);
    let m: RegExpExecArray | null;
    while ((m = rx.exec(source)) !== null) {
      const raw = m[0].trim();
      if (!raw) continue;
      add({ raw, kind: APPOINTMENT_CUE.test(source) ? "appointment" : "time", normalized: normalizeTime(raw) });
    }
  }
  {
    /* plain numbers that are not part of a date/time already captured */
    const rx = /\b\d+(?:\.\d+)?\b/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(source)) !== null) {
      const raw = m[0];
      const around = source.slice(Math.max(0, m.index - 12), m.index + raw.length + 12);
      if (/\d\s?(?:mg|mcg|ml|g)\b/i.test(around)) continue; // a dose, kept with its drug
      if (/\d{1,2}:\d{2}/.test(around)) continue; // part of a time
      /* a part of a numeric date ("12" and "2026" in 12/03/2026) is not a
       * number anybody needs on its own */
      if (/\d[/-]\d/.test(around) && /\d{1,4}[/-]\d{1,4}/.test(raw + source.slice(m.index + raw.length, m.index + raw.length + 2))) continue;
      if (/^\s*(?:days?|weeks?|months?|years?)\b/i.test(source.slice(m.index + raw.length))) {
        add({ raw: `${raw}${source.slice(m.index + raw.length).match(/^\s*(?:days?|weeks?|months?|years?)/i)?.[0] ?? ""}`, kind: "duration" });
        continue;
      }
      add({ raw, kind: "number" });
    }
  }
  return out;
}

/** "500 mg" is a dose; a bare number is not normalised into anything. */
function normalizeDate(raw: string): string | undefined {
  const numeric = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (numeric) {
    const [, day, month, y] = numeric;
    const year = y!.length === 2 ? `20${y}` : y!;
    /* the order is an assumption and the string says so — it is never used as
     * a date by this tool, only copied with its own caveat attached */
    return `${year}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")} (assumes DD/MM/YYYY)`;
  }
  const month = raw.match(/^([a-z]+)\s+(\d{1,2})/i);
  if (month) {
    const names = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const idx = names.indexOf(month[1]!.slice(0, 3).toLowerCase());
    if (idx >= 0) return `${String(idx + 1).padStart(2, "0")}-${month[2]!.padStart(2, "0")}`;
  }
  return undefined;
}

function normalizeTime(raw: string): string | undefined {
  const m = raw.match(/^(\d{1,2})(?::(\d{2}))?\s?(am|pm|a\.m\.|p\.m\.)?$/i);
  if (!m) return undefined;
  let hour = Number(m[1]);
  const minute = m[2] ?? "00";
  const marker = m[3]?.toLowerCase().replace(/\./g, "");
  if (marker === "pm" && hour < 12) hour += 12;
  if (marker === "am" && hour === 12) hour = 0;
  if (hour > 23) return undefined;
  return `${String(hour).padStart(2, "0")}:${minute}`;
}

/** Allergies, symptoms and negations — the three things a reader must not miss. */
export function extractAllergies(text: string): AllergyEntry[] {
  const out: AllergyEntry[] = [];
  const seen = new Set<string>();
  const add = (entry: AllergyEntry) => {
    const key = `${entry.kind}:${entry.text.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  for (const sentence of sentences(text)) {
    const allergy = sentence.match(ALLERGY_CUES);
    if (allergy) {
      add({ kind: "allergy", text: sentence.trim() });
    }
    const lower = sentence.toLowerCase();
    for (const symptom of SYMPTOM_WORDS) {
      if (new RegExp(`\\b${symptom}\\b`, "i").test(lower)) {
        add({ kind: "symptom", text: symptom });
      }
    }
    const negation = sentence.match(NEGATION_CUES);
    if (negation) {
      add({ kind: "negation", text: sentence.trim() });
    }
  }
  return out;
}

/**
 * Terms the extractor will not vouch for.
 *
 * Three real cases, and each one is a thing a person must check before acting:
 *   - a drug word the vocabulary does not know (a brand name, a local name);
 *   - a dose without a frequency, or a frequency without a dose;
 *   - a number that could be read two ways (an ambiguous date).
 */
export function extractVerify(sentence: string, names: string[] = DEFAULT_DRUG_NAMES): VerifyEntry[] {
  const out: VerifyEntry[] = [];
  const text = sentence.trim();
  if (!text) return out;
  const lower = text.toLowerCase();
  const known = new Set(names.map((n) => n.toLowerCase()));
  for (const alias of Object.keys(ALIASES)) known.add(alias);

  /* A word DIRECTLY in front of a dose, that looks like a drug and is not one
   * we know. Deliberately narrow: the first version reported "anything",
   * "except", "will" and "start" because they happened to sit within thirty
   * characters of "mg", and a review list full of ordinary verbs is noise a
   * person learns to ignore — which is how a real one gets missed. */
  const DRUG_SUFFIX = /(?:mycin|cillin|cycline|zole|prazole|olol|pril|sartan|statin|dipine|pam|zepam|profen|profen|formin|parin|done|tidine|setron|thiazide|vir|mab|tide)$/i;
  const NOT_A_DRUG = /^(?:take|takes|taking|took|given|give|gives|dose|doses|dosage|tablet|tablets|capsule|capsules|every|daily|twice|three|four|times|once|hours?|days?|weeks?|months?|with|without|food|after|before|water|morning|evening|night|start|stop|continue|will|should|must|also|then|than|that|this|there|their|about|around|only|just|more|less|some|each|per|and|the|for|from|into|over|under|again|still|next|last|first|second|third)$/i;
  const medish = /\b([A-Za-z][A-Za-z-]{3,})\s+(?=(?:\d+(?:\.\d+)?\s?(?:mg|mcg|ml|g|iu|units?))\b)/g;
  let m: RegExpExecArray | null;
  while ((m = medish.exec(text)) !== null) {
    const word = m[1]!;
    const lower = word.toLowerCase();
    if (known.has(lower)) continue;
    if (NOT_A_DRUG.test(lower)) continue;
    /* a capitalised word is a plausible brand name; a suffix is a plausible
     * generic. Anything else is an ordinary word and is not reported. */
    const capitalised = /^[A-Z]/.test(word) && m.index > 0;
    if (!capitalised && !DRUG_SUFFIX.test(word)) continue;
    out.push({
      text: word,
      reason: "Looks like it is used with a dose, but it is not a drug name the tool knows.",
    });
  }

  if (DOSE.test(text) && !FREQUENCIES.test(text)) {
    out.push({ text: text.slice(0, 120), reason: "A dose without how often to take it." });
  }
  if (FREQUENCIES.test(text) && !DOSE.test(text)) {
    out.push({ text: text.slice(0, 120), reason: "How often, but no dose." });
  }
  if (/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/.test(text)) {
    out.push({ text: text.slice(0, 120), reason: "A numeric date: the day/month order may be ambiguous." });
  }
  if (ALLERGY_CUES.test(lower) && !DOSE.test(text) && !/\b(?:penicillin|amoxicillin|sulfa|latex|nuts?|shellfish|iodine|contrast)\b/i.test(text)) {
    out.push({
      text: text.slice(0, 120),
      reason: "An allergy with no named substance — ask which one.",
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* the incremental engine                                              */
/* ------------------------------------------------------------------ */

function merge<T>(prev: T[], next: T[], key: (v: T) => string): T[] {
  const seen = new Set(prev.map(key));
  const out = [...prev];
  for (const item of next) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/**
 * Fold new text into the notes already on screen.
 *
 * Idempotent by construction: adding the same line twice changes nothing, which
 * is what makes the streamed path safe (a recogniser repeats its interim text,
 * and a reconnect replays the last line).
 */
export function mergeNotes(prev: LiveNotes, text: string, opts: { drugNames?: string[] } = {}): LiveNotes {
  const names = opts.drugNames;
  const sentencesOf = sentences(text);
  return {
    medications: merge(
      prev.medications,
      sentencesOf.flatMap((s) => extractMedications(s, names)),
      (m) => `${m.name}:${m.dose ?? ""}:${m.evidence}`,
    ),
    numbers: merge(prev.numbers, extractNumbers(text), (n) => `${n.kind}:${n.raw.toLowerCase()}`),
    allergies: merge(prev.allergies, extractAllergies(text), (a) => `${a.kind}:${a.text.toLowerCase()}`),
    verify: merge(prev.verify, sentencesOf.flatMap((s) => extractVerify(s, names)), (v) => `${v.reason}:${v.text}`),
  };
}

/** Convenience for the pasted/uploaded case: one call, whole document. */
export function extractNotes(text: string, opts: { drugNames?: string[] } = {}): LiveNotes {
  return mergeNotes(EMPTY_NOTES, text, opts);
}

/** Copy-ready plain text for the export button. */
export function notesToText(notes: LiveNotes): string {
  const line = (v: string) => `- ${v}`;
  const sections: string[] = [];
  sections.push("Medications & dosages");
  sections.push(
    notes.medications.length === 0
      ? "- none noted"
      : notes.medications
          .map((m) =>
            line(
              [m.name, m.dose, m.route, m.frequency, m.duration].filter(Boolean).join(" • "),
            ),
          )
          .join("\n"),
  );
  sections.push("");
  sections.push("Numbers, dates & appointments");
  sections.push(
    notes.numbers.length === 0
      ? "- none noted"
      : notes.numbers
          .map((n) => line(`${n.raw}${n.normalized ? ` (${n.normalized})` : ""} — ${n.kind}`))
          .join("\n"),
  );
  sections.push("");
  sections.push("Allergies, symptoms & negations");
  sections.push(
    notes.allergies.length === 0
      ? "- none noted"
      : notes.allergies.map((a) => line(`${a.kind}: ${a.text}`)).join("\n"),
  );
  sections.push("");
  sections.push("Terms to verify");
  sections.push(
    notes.verify.length === 0
      ? "- none noted"
      : notes.verify.map((v) => line(`${v.text} — ${v.reason}`)).join("\n"),
  );
  return sections.join("\n");
}
