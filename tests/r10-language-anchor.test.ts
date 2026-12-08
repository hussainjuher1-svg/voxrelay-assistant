/**
 * R10 — the two measured defects.
 *
 * 1. The language registry promises "71+ requestable languages". This pins the
 *    exact count and the French row (including `français` / `francais`) so a
 *    later edit cannot quietly drop one. It also pins the answer to "canada":
 *    the Kannada row used to carry `canada?` as an alias, so "can I get a Canada
 *    interpreter" resolved to Kannada. The note in the YAML already said
 *    "'Canada' is a country — never alias it here."; now the data agrees.
 *
 * 2. §5.1: "heart" and "seizure" were answered with the confidentiality
 *    paragraph, because fuzzy repair turned them into "heard" and "secure" —
 *    both of which live in that entry. A one-word question is now served only
 *    on the corpus's own word, never on a fuzzy repair alone.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import { allLanguages, resolveLanguage } from "@/server/assistant/dialog/languages";
import { knowledgeReply } from "@/server/assistant/knowledge/answer";
import { prepareQuery } from "@/server/assistant/knowledge/embeddings";

describe("R10 — the language registry", () => {
  it("has 74 entries: 3 confirmed and 71 on request", () => {
    const all = allLanguages();
    const supported = all.filter((l) => l.status === "supported").map((l) => l.english_name);
    const onRequest = all.filter((l) => l.status === "on_request");
    expect(all.length).toBe(74);
    expect(supported.sort()).toEqual(["Arabic", "Bengali", "English"]);
    expect(onRequest.length).toBe(71);
  });

  it("has exactly one French row, on request, reachable by every spelling", () => {
    const fr = allLanguages().filter((l) => l.code === "fr");
    expect(fr.length).toBe(1);
    expect(fr[0]!.english_name).toBe("French");
    expect(fr[0]!.endonym).toBe("Français");
    expect(fr[0]!.status).toBe("on_request");
    for (const spelling of ["french", "French", "français", "Français", "francais", "FRANCAIS"]) {
      const hit = resolveLanguage(spelling);
      expect(hit.kind, spelling).toBe("hit");
      if (hit.kind === "hit") expect(hit.entry.code, spelling).toBe("fr");
    }
  });

  it("does not answer 'canada' with Kannada", () => {
    for (const spelling of ["canada", "Canada", "canadian"]) {
      const hit = resolveLanguage(spelling);
      if (hit.kind === "hit") expect(hit.entry.code, spelling).not.toBe("kn");
    }
  });
});

describe("R10 — §5.1 single-word anchoring", () => {
  it("abstains on 'heart' and 'seizure' instead of lecturing about confidentiality", async () => {
    for (const q of ["heart", "seizure", "stroke", "heart attack"]) {
      await prepareQuery(q);
      const answer = knowledgeReply(q);
      const text = answer?.text ?? "";
      expect(text, q).not.toMatch(/stays in the session/i);
      expect(answer?.debug?.entryId ?? null, q).not.toBe("faq#confidentiality");
    }
  });

  it("still answers the entry's own words", async () => {
    for (const q of ["confidentiality", "what is confidentiality", "interpreter confidentiality"]) {
      await prepareQuery(q);
      const answer = knowledgeReply(q);
      expect(answer, q).not.toBeNull();
      expect(answer!.debug?.entryId, q).toBe("faq#confidentiality");
    }
  });
});
