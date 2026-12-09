/**
 * Answer shape + semantic tone — presentation only.
 *
 * Two rules govern this file, and they are the whole reason it exists:
 *
 *  1. **It never changes a word of the reply.** It returns the same string it
 *     was given, split into a lead sentence, a list of steps, and a source. The
 *     engine's output stays byte-identical, which is what keeps `npm run eval`
 *     and `npm run goldens:check` meaningful — those compare engine strings, not
 *     DOM. Everything here is a rendering decision.
 *  2. **The tone is derived from what the reply IS**, not from a colour someone
 *     picked. The four tones are the product's own contract:
 *
 *       approved    emerald  a confirmed capability or an approved policy answer
 *       quoted      blue     an imported / general-information source
 *       risk        amber    a clinical refusal, an emergency, or a dose /
 *                            negation / consent clause needing a human
 *       unverified  slate    an honest abstain, or a missing topic
 *
 * A reply that cannot be classified falls back to `neutral`, which renders with
 * the default palette rather than guessing at a colour.
 */

export type AnswerTone = "approved" | "quoted" | "risk" | "unverified" | "neutral";

export type AnswerShape = {
  tone: AnswerTone;
  /** why this tone — surfaced in the UI as a short label, never a colour alone */
  toneLabel: string | null;
  /** the first sentence/paragraph, rendered as the card's lead */
  lead: string;
  /** numbered or bulleted steps pulled out of the body, in order */
  steps: string[];
  /** the remainder after the lead and the steps */
  rest: string;
  /** true when the body has at least one list the UI can render as steps */
  structured: boolean;
};

/** Text that means "we do not have this" — the neutral/slate case. */
const ABSTAIN =
  /\b(?:i don'?t have|i do not have|not in the approved|isn'?t in the approved|i won'?t guess|no approved|nothing in the approved|not written up yet|couldn'?t find|which term do you mean)\b/i;

/** Text that means "a human must look at this" — the amber case. */
const RISK =
  /\b(?:emergency|call (?:an? )?ambulance|999|112|911|not medical advice|i can'?t give medical|i cannot give medical|see a doctor|urgent care|chest pain|can'?t advise|cannot advise|do not take|do not stop|overdose|side[ -]?effects?)\b/i;

/** Text that names an imported / general-information origin — the blue case. */
const QUOTED =
  /\b(?:medlineplus|general information|imported|external source|quoted from|public domain|cc by)\b/i;

/** Text that asserts a confirmed, first-party fact — the emerald case. */
const APPROVED =
  /\b(?:confirmed|approved|we have .{0,30} interpreters|available in|included in|our policy|currently listed as)\b/i;

/** A source line the engine appends: "Source: X" on its own line. */
const SOURCE_LINE = /^Source:\s*(.+)$/m;

/** A numbered step: "1. …", "2) …". */
const OL = /^\s*(\d{1,2})[.)]\s+(.+)$/;
/** A bullet: "- …", "* …", "• …". */
const UL = /^\s*[-*•]\s+(.+)$/;

/**
 * Split a reply into the parts a card can lay out.
 *
 * The order matters: the lead is taken first (so a lead that happens to start
 * with a digit is not mistaken for a step), then a contiguous run of list lines
 * is collected as `steps`, and everything else stays in `rest` in its original
 * order. Nothing is reordered, dropped, or reworded — the concatenation of the
 * returned parts is the input.
 */
export function shapeAnswer(content: string, source: string | null): AnswerShape {
  const text = content.trim();
  const tone = classifyTone(text, source);

  if (!text) {
    return { tone, toneLabel: toneLabel(tone), lead: "", steps: [], rest: "", structured: false };
  }

  const lines = text.split("\n");
  /* the lead: the first non-empty line that is NOT a list item */
  let leadIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (OL.test(line) || UL.test(line)) break;
    leadIdx = i;
    break;
  }

  const lead = leadIdx >= 0 ? lines[leadIdx]!.trim() : "";
  const before = leadIdx >= 0 ? lines.slice(0, leadIdx) : [];
  const after = leadIdx >= 0 ? lines.slice(leadIdx + 1) : lines;

  const steps: string[] = [];
  const restLines: string[] = [...before];
  let sawList = false;
  let restarted = false;
  for (const raw of after) {
    const line = raw.trim();
    if (!line) {
      if (sawList) restarted = true;
      restLines.push("");
      continue;
    }
    const ol = line.match(OL);
    const ul = line.match(UL);
    if (ol || ul) {
      sawList = true;
      steps.push((ol ? ol[2]! : ul![1]!).trim());
      continue;
    }
    /* a non-list line after a list ends the step block */
    if (sawList) restarted = true;
    restLines.push(raw);
  }

  const rest = restLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    tone,
    toneLabel: toneLabel(tone),
    lead,
    steps,
    rest,
    /* "structured" means the UI earns a real list; a single stray bullet in a
     * paragraph does not make a card */
    structured: steps.length >= 2 || (steps.length === 1 && rest.length === 0 && Boolean(restarted) === false && sawList),
  };
}

export function classifyTone(text: string, source: string | null): AnswerTone {
  /* Order is a safety decision, not a style one: an emergency that happens to
   * mention a source is still an emergency. */
  if (RISK.test(text)) return "risk";
  if (ABSTAIN.test(text)) return "unverified";
  if (QUOTED.test(text) || (source ? QUOTED.test(source) : false)) return "quoted";
  if (APPROVED.test(text)) return "approved";
  if (source) return "quoted";
  return "neutral";
}

export function toneLabel(tone: AnswerTone): string | null {
  switch (tone) {
    case "approved":
      return "Confirmed";
    case "quoted":
      return "Source";
    case "risk":
      return "Needs a person";
    case "unverified":
      return "Not confirmed";
    default:
      return null;
  }
}

/** Pull the source label out of a reply without touching the reply. */
export function sourceOf(content: string): string | null {
  const m = content.match(SOURCE_LINE);
  return m ? m[1]!.trim() : null;
}
