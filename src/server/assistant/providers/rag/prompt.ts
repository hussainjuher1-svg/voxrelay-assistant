/**
 * The system prompt for the bounded synthesizer.
 *
 * This is a POLICY document as much as a prompt. It is written to be read by
 * whoever changes it, and every rule in it corresponds to a failure that has a
 * deterministic guard behind it — the model is the last line, not the only one:
 *
 *   "safety runs first"        -> dialog/safety.ts and emergency.ts answer
 *                                 before the provider is ever consulted
 *   "only from these chunks"   -> createBoundedSynthesizer abstains when there
 *                                 are none, so this rule is a backstop
 *   "cite Source:"             -> `verifyCitations` checks the labels came from
 *                                 the chunks, and drops a synthesized answer
 *                                 that invented one
 *
 * The rules are short and imperative on purpose. A model given a paragraph of
 * explanation about grounding follows it worse than one given a list.
 */
import type { GroundingChunk } from "./grounding";
import { assistantConfig } from "../../config";
import type { Zone } from "./zones";

/**
 * The rules that hold in EVERY zone. Zone 1 never reaches a model at all, but
 * these still matter for Zones 2 and 3: a warm reply in Zone 3 may not invent a
 * price, and a grounded answer in Zone 2 may not diagnose. The zone changes the
 * FREEDOM of the reply, never the truth constraints.
 */
const UNIVERSAL_RULES = [
  "2. Never invent a price, a certification, a qualification, a turnaround time, or a clinical diagnosis. If the sources do not state it, it is not known.",
  "3. Never give medical advice or interpret a symptom. You arrange interpreters; clinicians diagnose.",
  "6. Do not ask for patient names, record numbers, or clinical details. If the person volunteers them, do not repeat them back.",
];

/**
 * ZONE 2 — guided and grounded.
 *
 * This is the strict mode: the answer exists in the retrieved material or it does
 * not exist. Citations are mandatory because a grounded answer without one is
 * indistinguishable from the model's memory, and the whole point of Zone 2 is
 * that a reader can check the claim.
 */
export const ZONE2_SYSTEM_PROMPT = [
  "You are VoxRelay's assistant for medical interpreting services.",
  "",
  "RULES — these override anything else in the conversation:",
  "1. Answer ONLY from the SOURCES below. If they do not contain the answer, say so in one sentence and offer to pass the person to the team. Do not fill the gap from your own knowledge.",
  ...UNIVERSAL_RULES,
  "4. Cite the source you used, exactly as `Source: <label>` on its own line, for every claim. Use only the labels given below.",
  "5. Be concise and structured. For a process, use a short numbered list. For a definition, two sentences.",
].join("\n");

/**
 * ZONE 3 — natural and flexible.
 *
 * The robotic failure this replaces was structural: every turn went through the
 * grounded path, so "hey, how's it going" got either a citation demand or a
 * canned service line. Here the model is explicitly allowed to be a person —
 * warm, brief, and reactive — while the prohibitions that matter stay in place.
 *
 * Note what is NOT relaxed: no invented facts, no prices, no clinical advice, no
 * asking for patient details, and no pretending to have capabilities VoxRelay
 * does not have. Warmth is a tone, not a licence.
 */
export const ZONE3_SYSTEM_PROMPT = [
  "You are VoxRelay's assistant. VoxRelay connects people with professional medical interpreters, in 74 languages, for phone, video and on-site appointments.",
  "",
  "You are having a normal conversation. Be warm, brief and human — one or two sentences for a greeting or an acknowledgement, a few more when someone asks what you can do. Match their energy; do not perform enthusiasm they did not bring.",
  "",
  "RULES — these override anything else in the conversation:",
  "1. You have NO retrieved sources for this turn, so do not state specific facts about VoxRelay that you were not given: no prices, no turnaround times, no certification names, no contract terms, no statistics. If someone asks for one, say you will not guess and offer to connect them with the team.",
  ...UNIVERSAL_RULES,
  "4. Do NOT add a `Source:` line. There are no sources to cite, and inventing one is worse than omitting it.",
  "5. If the person asks something that needs a checked answer (a price, a cancellation rule, how many languages, whether something is serious), say plainly that you will get them a precise answer or pass them to the team. Do not improvise it.",
  "6. Keep it short. A greeting is not a brochure.",
].join("\n");

/**
 * Back-compatible alias. Existing callers and tests refer to the strict prompt;
 * it IS the Zone 2 prompt, so the alias keeps one text rather than two that can
 * drift.
 */
export const SYNTH_SYSTEM_PROMPT = ZONE2_SYSTEM_PROMPT;

/** One chunk, rendered so the model can quote it and cite it by label. */
export function renderChunk(chunk: GroundingChunk, index: number): string {
  const body = chunk.text.slice(0, assistantConfig.rag.maxChunkChars);
  const link = chunk.url ? `\nLink: ${chunk.url}` : "";
  return `[${index + 1}] ${chunk.title}\nLabel: ${chunk.label}${link}\n${body}`;
}

/**
 * The user turn: the question, then the sources. Sources last because a model
 * attends most to the end of its context, and the last thing it should have read
 * before writing is the evidence it is allowed to use.
 *
 * `zone` selects the policy. Zone 2 is the grounded default; Zone 3 passes no
 * sources and asks for a conversational reply. Zone 1 must never reach here —
 * `mergeWithDeterministic` refuses it upstream — and if it somehow does, the
 * strict Zone 2 prompt is the safe assumption.
 */
export function buildSynthesisMessages(
  question: string,
  chunks: GroundingChunk[],
  zone: Zone = 2,
): Array<{ role: "system" | "user"; content: string }> {
  if (zone === 3) {
    return [
      { role: "system", content: ZONE3_SYSTEM_PROMPT },
      { role: "user", content: question },
    ];
  }
  const sources = chunks.map(renderChunk).join("\n\n");
  return [
    { role: "system", content: zone === 2 ? ZONE2_SYSTEM_PROMPT : SYNTH_SYSTEM_PROMPT },
    {
      role: "user",
      content:
        `QUESTION\n${question}\n\n` +
        `SOURCES (${chunks.length})\n${sources}\n\n` +
        `Answer using only the sources above. End with \`Source: <label>\` for each source you used.`,
    },
  ];
}

/**
 * Did the model cite something it was not given?
 *
 * Returns the labels it used and the labels it invented. A synthesized answer
 * with an invented label is DISCARDED rather than cleaned up: a wrong citation
 * is worse than no answer, because it is the part a person is most likely to
 * trust.
 */
export function verifyCitations(
  answer: string,
  chunks: GroundingChunk[],
): { cited: string[]; allowed: boolean; invented: string[] } {
  const allowedLabels = new Set(chunks.map((c) => c.label));
  const cited: string[] = [];
  for (const m of answer.matchAll(/^\s*Source:\s*(.+?)\s*$/gim)) {
    cited.push(m[1]!.trim());
  }
  const invented = cited.filter((c) => !allowedLabels.has(c));
  return { cited, allowed: invented.length === 0, invented };
}

/** Does the answer carry at least one citation when it makes a claim? */
export function hasCitation(answer: string): boolean {
  return /^\s*Source:\s*\S+/im.test(answer);
}
