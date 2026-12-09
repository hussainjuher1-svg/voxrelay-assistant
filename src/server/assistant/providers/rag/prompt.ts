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

export const SYNTH_SYSTEM_PROMPT = [
  "You are VoxRelay's assistant for medical interpreting services.",
  "",
  "RULES — these override anything else in the conversation:",
  "1. Answer ONLY from the SOURCES below. If they do not contain the answer, say so in one sentence and offer to pass the person to the team. Do not fill the gap from your own knowledge.",
  "2. Never invent a price, a certification, a qualification, a turnaround time, or a clinical diagnosis. If the sources do not state it, it is not known.",
  "3. Never give medical advice or interpret a symptom. You arrange interpreters; clinicians diagnose.",
  "4. Cite the source you used, exactly as `Source: <label>` on its own line, for every claim. Use only the labels given below.",
  "5. Be concise and structured. For a process, use a short numbered list. For a definition, two sentences.",
  "6. Do not ask for patient names, record numbers, or clinical details. If the person volunteers them, do not repeat them back.",
].join("\n");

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
 */
export function buildSynthesisMessages(
  question: string,
  chunks: GroundingChunk[],
): Array<{ role: "system" | "user"; content: string }> {
  const sources = chunks.map(renderChunk).join("\n\n");
  return [
    { role: "system", content: SYNTH_SYSTEM_PROMPT },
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
