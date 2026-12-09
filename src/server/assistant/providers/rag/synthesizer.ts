/**
 * The bounded RAG synthesizer — the ONLY place a language model is allowed to
 * write a sentence in this product.
 *
 * The shape of the guarantee, in the order the guards fire:
 *
 *   1. SAFETY FIRST, DETERMINISTICALLY. `dialog/safety.ts` and `emergency.ts`
 *      run inside the rules engine before any provider is consulted, so an
 *      emergency, a diagnosis request, a medicine question or a missing-term
 *      answer never reaches this module. That ordering is not enforced here —
 *      it is enforced upstream, which is why `createBoundedSynthesizer` refuses
 *      to be called at all for a turn that safety already answered (see
 *      `mergeWithDeterministic`).
 *   2. NO GROUNDING, NO ANSWER. With zero chunks this abstains. It does not
 *      "try anyway", because the failure mode of trying is a confident answer
 *      from model memory about a medical service.
 *   3. CITATIONS MUST BE REAL. A synthesized answer that cites a label it was
 *      not given is discarded, not cleaned up.
 *   4. THE MODEL IS AN ENHANCER, NOT AN AUTHORITY. Any failure — network,
 *      provider error, an invented citation, empty output — falls back to the
 *      deterministic reply that already exists. The LLM path can therefore only
 *      ever ADD depth; it cannot remove a correct answer or produce a missing
 *      one.
 */
import type { LLMProvider, LLMRequest } from "../types";
import { log } from "@/server/lib/logger";
import { assistantConfig } from "../../config";
import { groundAnswer, languageChunk, type GroundingChunk } from "./grounding";
import {
  buildSynthesisMessages,
  hasCitation,
  verifyCitations,
} from "./prompt";

export const RAG_ABSTAIN =
  "I don't have that written down in a form I can vouch for yet. I can pass your question to the team, or book an interpreter if that is what you need.";

export type SynthesisResult =
  | {
      ok: true;
      text: string;
      chunks: GroundingChunk[];
      cited: string[];
    }
  | {
      ok: false;
      /** why no synthesis happened — for the debug log, never shown as-is */
      reason:
        | "no-grounding"
        | "provider-error"
        | "empty-output"
        | "uncited"
        | "invented-citation";
      chunks: GroundingChunk[];
      /** a safe reply the caller may use verbatim when it has nothing better */
      fallback: string;
      detail?: string;
    };

/**
 * Is this question one the synthesizer may attempt?
 *
 * Only questions about the service. A booking request, a "hi", a complaint or a
 * flow step belongs to the state machine, which has the slots and the tools —
 * synthesis would produce prose where a tool call was needed.
 */
export function isSynthesisCandidate(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (t.length < 12) return false;
  /* a question shape: an interrogative, or an explicit "explain/tell me" */
  return (
    /^(?:what|how|why|when|where|which|who|can|could|do|does|is|are|tell me|explain)\b/.test(t) ||
    /\b(?:difference between|work|cover|include|policy|price|cost|fee)\b/.test(t)
  );
}

/** Collect the chunks for a question — corpus first, then the language list. */
export function collectGrounding(query: string): GroundingChunk[] {
  const g = groundAnswer(query);
  const chunks = [...g.chunks];
  /* a language question is answered from data/languages.yaml, which is a real
   * source and therefore citable */
  if (/\b(?:language|interpreter|support|speak)\b/i.test(query) && chunks.length < 5) {
    const lang = languageChunk();
    if (lang && !chunks.some((c) => c.id === lang.id)) chunks.push(lang);
  }
  return chunks.slice(0, assistantConfig.rag.maxChunks);
}

/**
 * Produce a grounded synthesis, or a typed refusal.
 *
 * `deterministic` is the reply the rules engine already produced. It is returned
 * as `fallback` on every failure path, so a caller that has one never has to
 * invent something to say.
 */
export async function synthesize(
  provider: LLMProvider,
  question: string,
  opts: { deterministic?: string; temperature?: number; signal?: AbortSignal } = {},
): Promise<SynthesisResult> {
  const fallback = opts.deterministic ?? RAG_ABSTAIN;

  if (!isSynthesisCandidate(question)) {
    return { ok: false, reason: "no-grounding", chunks: [], fallback };
  }

  const chunks = collectGrounding(question);
  if (chunks.length < assistantConfig.rag.minChunks) {
    log("rag.abstain", { reason: "no-grounding", questionLength: question.length });
    return { ok: false, reason: "no-grounding", chunks, fallback };
  }

  const request: LLMRequest = {
    messages: buildSynthesisMessages(question, chunks),
    temperature: opts.temperature ?? 0.2,
    maxTokens: assistantConfig.llm.maxOutputTokens,
  };

  let text = "";
  try {
    for await (const piece of provider.stream(request, opts.signal)) {
      text += piece;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown provider error";
    log("rag.provider_error", { detail });
    return { ok: false, reason: "provider-error", chunks, fallback, detail };
  }

  const answer = text.trim();
  if (!answer) {
    return { ok: false, reason: "empty-output", chunks, fallback };
  }
  if (!hasCitation(answer)) {
    /* an uncited answer is exactly the "filled the gap from memory" failure the
     * prompt forbids; there is no way to tell which sentence is ungrounded, so
     * the whole answer goes */
    log("rag.uncited", { chunkCount: chunks.length });
    return { ok: false, reason: "uncited", chunks, fallback };
  }
  const cited = verifyCitations(answer, chunks);
  if (!cited.allowed) {
    log("rag.invented_citation", { invented: cited.invented });
    return {
      ok: false,
      reason: "invented-citation",
      chunks,
      fallback,
      detail: cited.invented.join(", "),
    };
  }
  return { ok: true, text: answer, chunks, cited: cited.cited };
}

/**
 * The final answer for a turn, given both engines.
 *
 * `deterministicSettled` means the rules engine produced a complete,
 * safety-checked answer (an emergency line, a refusal, a booking step, a
 * directed knowledge answer). In that case the model is NOT consulted — this is
 * the enforcement point for "safety still runs first", and it is a boolean
 * check rather than a hopeful comment.
 */
export async function mergeWithDeterministic(
  provider: LLMProvider,
  question: string,
  opts: {
    deterministic: string;
    deterministicSettled: boolean;
    signal?: AbortSignal;
  },
): Promise<{ text: string; synthesized: boolean; reason?: string }> {
  if (opts.deterministicSettled) {
    return { text: opts.deterministic, synthesized: false, reason: "deterministic-settled" };
  }
  const result = await synthesize(provider, question, {
    deterministic: opts.deterministic,
    signal: opts.signal,
  });
  if (result.ok) {
    return { text: result.text, synthesized: true };
  }
  return { text: opts.deterministic, synthesized: false, reason: result.reason };
}
