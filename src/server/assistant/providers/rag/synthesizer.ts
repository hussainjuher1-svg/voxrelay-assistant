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
import {
  classifyZone,
  isQuestionShaped,
  mayConsultModel,
  requiresCitations,
  type Zone,
} from "./zones";

export const RAG_ABSTAIN =
  "I don't have that written down in a form I can vouch for yet. I can pass your question to the team, or book an interpreter if that is what you need.";

export type SynthesisResult =
  | {
      ok: true;
      text: string;
      chunks: GroundingChunk[];
      cited: string[];
      /** which zone produced this answer — for the debug log and the tests */
      zone: Zone;
    }
  | {
      ok: false;
      /** why no synthesis happened — for the debug log, never shown as-is */
      reason:
        | "zone-locked"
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
  /* One definition, in one place. This used to be duplicated here and in the
   * zone classifier; the two drifted and a question could be "Zone 2" to one and
   * "not a candidate" to the other, which silently skipped the citation gate. */
  return isQuestionShaped(text);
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
 * Produce a zone-aware synthesis, or a typed refusal.
 *
 * `deterministic` is the reply the rules engine already produced. It is returned
 * as `fallback` on every failure path, so a caller that has one never has to
 * invent something to say.
 *
 * THE ZONE DECIDES EVERYTHING BELOW:
 *
 *   Zone 1 -> refused here, before any network call. `zone-locked`.
 *   Zone 2 -> must have chunks, and must cite them.
 *   Zone 3 -> no chunks needed and no citation required; the only checks are
 *             that the model actually produced something, and that it did not
 *             smuggle in a `Source:` line it was never given.
 */
export async function synthesize(
  provider: LLMProvider,
  question: string,
  opts: {
    deterministic?: string;
    temperature?: number;
    signal?: AbortSignal;
    /** force a zone (tests, and callers that already classified) */
    zone?: Zone;
    /** a booking/cancel flow is in progress — see classifyZone */
    inFlow?: boolean;
  } = {},
): Promise<SynthesisResult> {
  const fallback = opts.deterministic ?? RAG_ABSTAIN;

  const decision = opts.zone
    ? { zone: opts.zone, locked: opts.zone === 1 }
    : classifyZone(question, { inFlow: opts.inFlow });

  /* THE ENFORCEMENT POINT FOR ZONE 1. Not a prompt instruction: a return. */
  if (!mayConsultModel(decision.zone)) {
    return { ok: false, reason: "zone-locked", chunks: [], fallback };
  }

  const zone = decision.zone;
  const needsGrounding = requiresCitations(zone);

  /* Zone 2 keeps the original candidate gate — it is a topic-question shape and
   * a very short string is not one. Zone 3 is a conversational reply, where
   * "hi" and "thanks" are exactly the turns we must answer naturally. */
  if (needsGrounding && !isSynthesisCandidate(question)) {
    return { ok: false, reason: "no-grounding", chunks: [], fallback };
  }

  const chunks = needsGrounding ? collectGrounding(question) : [];
  if (needsGrounding && chunks.length < assistantConfig.rag.minChunks) {
    log("rag.abstain", { reason: "no-grounding", questionLength: question.length });
    return { ok: false, reason: "no-grounding", chunks, fallback };
  }

  const request: LLMRequest = {
    messages: buildSynthesisMessages(question, chunks, zone),
    temperature:
      opts.temperature ?? (zone === 3 ? 0.7 : 0.2),
    maxTokens: assistantConfig.llm.maxOutputTokens,
    /* The provider must not classify this request again — we are inside the
     * provider's own zone layer, and re-entering it is unbounded recursion. */
    meta: { rawCompletion: true },
  };

  let text = "";
  try {
    for await (const piece of provider.stream(request, opts.signal)) {
      text += piece;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown provider error";
    log("rag.provider_error", { detail, zone });
    return { ok: false, reason: "provider-error", chunks, fallback, detail };
  }

  const answer = text.trim();
  if (!answer) {
    return { ok: false, reason: "empty-output", chunks, fallback };
  }

  if (!needsGrounding) {
    /* Zone 3 only guard: a conversational reply has no sources, so any citation
     * it produced is invented by definition. This is the failure mode that makes
     * a "warm" answer look authoritative — a fabricated `Source:` line. */
    if (hasCitation(answer)) {
      log("rag.zone3_invented_source", {});
      return {
        ok: false,
        reason: "invented-citation",
        chunks,
        fallback,
        detail: "zone-3-cited-without-sources",
      };
    }
    return { ok: true, text: answer, chunks, cited: [], zone };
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
  return { ok: true, text: answer, chunks, cited: cited.cited, zone };
}

/**
 * The final answer for a turn, given both engines.
 *
 * `deterministicSettled` means the rules engine produced a complete,
 * safety-checked answer (an emergency line, a refusal, a booking step, a
 * directed knowledge answer). In that case the model is NOT consulted — this is
 * the enforcement point for "safety still runs first", and it is a boolean
 * check rather than a hopeful comment.
 *
 * ZONE 1 IS ALSO REFUSED HERE, as a second lock. `synthesize` already refuses it,
 * but this function is the one the provider calls, so a future caller that
 * bypasses `synthesize` still cannot reach a model with a locked turn.
 */
export async function mergeWithDeterministic(
  provider: LLMProvider,
  question: string,
  opts: {
    deterministic: string;
    deterministicSettled: boolean;
    signal?: AbortSignal;
    zone?: Zone;
    inFlow?: boolean;
  },
): Promise<{ text: string; synthesized: boolean; reason?: string; zone?: Zone }> {
  if (opts.deterministicSettled) {
    return { text: opts.deterministic, synthesized: false, reason: "deterministic-settled" };
  }

  const decision = opts.zone
    ? { zone: opts.zone, locked: opts.zone === 1 }
    : classifyZone(question, { inFlow: opts.inFlow });

  if (!mayConsultModel(decision.zone)) {
    return { text: opts.deterministic, synthesized: false, reason: "zone-locked", zone: 1 };
  }

  const result = await synthesize(provider, question, {
    deterministic: opts.deterministic,
    signal: opts.signal,
    zone: decision.zone,
    inFlow: opts.inFlow,
  });
  if (result.ok) {
    return { text: result.text, synthesized: true, zone: result.zone };
  }
  return {
    text: opts.deterministic,
    synthesized: false,
    reason: result.reason,
    zone: decision.zone,
  };
}
