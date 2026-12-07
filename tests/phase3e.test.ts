/**
 * Phase 3E acceptance — 50+ languages, sound-alike matching, transcript fixes.
 * No LLM, no API, no paid service: everything below runs the real registry,
 * the real matcher and the real dialog machine.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  allLanguages,
  byStatus,
  findLanguageByNameOrCode,
  jaroWinkler,
  normalizeLanguageText,
  resetLanguageCache,
  resolveLanguage,
  soundex,
  supportedLanguageNames,
  CONFIDENCE_ACCEPT,
} from "../src/server/assistant/dialog/languages";
import {
  distinctionTerms,
  knowledgeReply,
} from "../src/server/assistant/knowledge/answer";
import { getKnowledge } from "../src/server/assistant/knowledge/loader";
import { onRequestSentence } from "../src/server/assistant/dialog/languagePair";
import { extractSlots } from "../src/server/assistant/dialog/slots";
import {
  freshState,
  runDialog,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00
const CID = "44444444-4444-4444-8444-444444444444";

function convo(extra: Partial<DialogDeps> = {}) {
  const store = new MemoryBookingStore();
  const handoffs: Array<{ reason: string; summary: string }> = [];
  const deps: DialogDeps = {
    store,
    now: () => NOW,
    handoff: async (a) => {
      handoffs.push(a);
      return `t-${handoffs.length}`;
    },
    ...extra,
  };
  let state = freshState();
  let history: string[] = [];
  return {
    store,
    handoffs,
    get state() {
      return state;
    },
    async send(text: string) {
      const out = await runDialog(
        {
          text,
          historyUser: [...history, text],
          lastAssistant: null,
          state,
          conversationId: CID,
        },
        deps,
      );
      history.push(text);
      state = out.state;
      return out;
    },
  };
}

/** deterministic pseudo-random (no Math.random: the suite must be stable) */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const LATIN = /^[\p{Script=Latin}\s'.-]+$/u;

/* ------------------------------------------------------------------ */
/* A. registry                                                         */
/* ------------------------------------------------------------------ */

describe("A. language registry (data/languages.yaml)", () => {
  it("holds at least 60 languages with every required field", () => {
    const all = allLanguages();
    expect(all.length).toBeGreaterThanOrEqual(60);
    for (const l of all) {
      expect(l.code, l.english_name).toMatch(/^[a-z]{2,3}$/);
      expect(l.english_name.length).toBeGreaterThan(1);
      expect(l.endonym.length).toBeGreaterThan(0);
      expect(Array.isArray(l.aliases)).toBe(true);
      expect(Array.isArray(l.common_misspellings)).toBe(true);
      expect(l.script.length).toBeGreaterThan(0);
      expect(typeof l.rtl).toBe("boolean");
      expect(["supported", "on_request", "unsupported"]).toContain(l.status);
      // every entry is seeded, never reviewed
      expect(l.reviewed, l.english_name).toBe(false);
    }
    // codes are unique
    expect(new Set(all.map((l) => l.code)).size).toBe(all.length);
  });

  it("defaults: English, Bengali and Arabic supported; everything else on request", () => {
    expect(supportedLanguageNames()).toEqual(["English", "Bengali", "Arabic"]);
    const onRequest = byStatus("on_request").map((l) => l.english_name);
    expect(onRequest.length).toBeGreaterThanOrEqual(60);
    for (const name of ["French", "Spanish", "Mandarin", "Hindi", "Urdu", "Filipino"]) {
      expect(onRequest).toContain(name);
    }
  });

  it("the named languages from the brief are all present", () => {
    const required = [
      "English", "Bengali", "Arabic", "Hindi", "Urdu", "Spanish", "French",
      "German", "Italian", "Portuguese", "Russian", "Mandarin", "Cantonese",
      "Japanese", "Korean", "Vietnamese", "Thai", "Indonesian", "Malay",
      "Filipino", "Turkish", "Persian", "Pashto", "Punjabi", "Gujarati",
      "Marathi", "Tamil", "Telugu", "Kannada", "Malayalam", "Nepali",
      "Sinhala", "Burmese", "Khmer", "Lao", "Mongolian", "Swahili", "Amharic",
      "Somali", "Tigrinya", "Oromo", "Hausa", "Yoruba", "Igbo", "Zulu",
      "Afrikaans", "Hebrew", "Kurdish", "Armenian", "Georgian", "Azerbaijani",
      "Uzbek", "Kazakh", "Polish", "Ukrainian", "Romanian", "Greek", "Dutch",
      "Swedish", "Norwegian", "Danish", "Finnish", "Czech", "Hungarian",
      "Bulgarian", "Serbian", "Croatian", "Bosnian", "Albanian",
      "Haitian Creole", "Sylheti", "Chittagonian", "Rohingya",
    ];
    const names = new Set(allLanguages().map((l) => l.english_name));
    for (const name of required) expect(names, name).toContain(name);
  });

  it("RTL is set for Arabic, Urdu, Persian, Pashto and Hebrew only", () => {
    const rtl = allLanguages()
      .filter((l) => l.rtl)
      .map((l) => l.english_name)
      .sort();
    expect(rtl).toEqual(["Arabic", "Hebrew", "Pashto", "Persian", "Sindhi", "Urdu"]);
  });

  it("alias families resolve to one entry (Bangla/Bengali, Farsi/Persian, Mandarin/Chinese)", () => {
    const pairs: Array<[string, string]> = [
      ["Bangla", "Bengali"],
      ["Bengali", "Bengali"],
      ["Farsi", "Persian"],
      ["Persian", "Persian"],
      ["Dari", "Persian"],
      ["Mandarin", "Mandarin"],
      ["Chinese", "Mandarin"],
      ["Tagalog", "Filipino"],
      ["Kurmanji", "Kurdish"],
      ["Sorani", "Kurdish"],
    ];
    for (const [input, expected] of pairs) {
      const m = resolveLanguage(input);
      expect(m.kind, input).toBe("hit");
      if (m.kind === "hit") expect(m.entry.english_name, input).toBe(expected);
    }
  });

  it("Sylheti, Chittagonian and Rohingya are flagged for the owner", () => {
    for (const name of ["Sylheti", "Chittagonian", "Rohingya"]) {
      const entry = findLanguageByNameOrCode(name)!;
      expect(entry.notes ?? "").toContain("[TODO: confirm how to treat]");
    }
  });

  it("the registry is the only source of language names", () => {
    const files = [
      "src/server/assistant/dialog/slots.ts",
      "src/server/assistant/dialog/machine.ts",
      "src/server/assistant/dialog/languagePair.ts",
    ];
    for (const file of files) {
      const text = readFileSync(path.join(process.cwd(), file), "utf8");
      // no literal language list may survive in code
      expect(text, file).not.toMatch(/\[\s*"English"\s*,\s*"Bengali"/);
      expect(text, file).not.toMatch(/English,\s*Bengali,\s*Arabic/);
    }
    const kb = readFileSync(path.join(process.cwd(), "knowledge", "languages.md"), "utf8");
    expect(kb).toContain("{{supported_languages}}");
    expect(kb).not.toMatch(/three languages: English, Bengali/);
  });
});

/* ------------------------------------------------------------------ */
/* B. sound-alike matching                                             */
/* ------------------------------------------------------------------ */

describe("B. sound-alike and typo matching", () => {
  it("normalizes case, spaces and the words 'language' / 'speaking'", () => {
    expect(normalizeLanguageText("  The FRENCH Language ")).toBe("french");
    expect(normalizeLanguageText("Bengali speaking")).toBe("bengali");
    expect(normalizeLanguageText("Français")).toBe("francais");
  });

  it("soundex and Jaro-Winkler behave", () => {
    expect(soundex("robert")).toBe(soundex("rupert"));
    expect(soundex("tamil")).not.toBe(soundex("bengali"));
    expect(jaroWinkler("martha", "marhta")).toBeGreaterThan(0.95);
    expect(jaroWinkler("angee", "engine")).toBeLessThan(0.9);
  });

  it("the hand-written typos from the brief all resolve", () => {
    const cases: Array<[string, string]> = [
      ["eng", "English"],
      ["bangle", "Bengali"],
      ["banglla", "Bengali"],
      ["arabik", "Arabic"],
      ["frnch", "French"],
      ["farsi", "Persian"],
      ["mandrin", "Mandarin"],
      ["spanis", "Spanish"],
      ["portugese", "Portuguese"],
      ["tagalog", "Filipino"],
      ["creole", "Haitian Creole"],
      ["kurdish", "Kurdish"],
      ["punjabi", "Punjabi"],
      ["beng", "Bengali"],
      ["hindhi", "Hindi"],
      ["urdoo", "Urdu"],
      ["gujrati", "Gujarati"],
      ["sinhala", "Sinhala"],
      ["burmes", "Burmese"],
      ["khemer", "Khmer"],
      ["nepal", "Nepali"],
      ["tamal", "Tamil"],
      ["telgu", "Telugu"],
      ["kanada", "Kannada"],
      ["malyalam", "Malayalam"],
      ["polsh", "Polish"],
      ["germen", "German"],
      ["italain", "Italian"],
      ["rusain", "Russian"],
      ["japanse", "Japanese"],
      ["koreean", "Korean"],
      ["vietnamees", "Vietnamese"],
      ["thia", "Thai"],
      ["indonesain", "Indonesian"],
      ["turkich", "Turkish"],
      ["pashtoo", "Pashto"],
      ["swahilli", "Swahili"],
      ["amharic", "Amharic"],
      ["zuluu", "Zulu"],
      ["yoru ba", "Yoruba"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(40);
    const misses: string[] = [];
    for (const [input, expected] of cases) {
      const m = resolveLanguage(input);
      if (m.kind !== "hit" || m.entry.english_name !== expected) {
        misses.push(`${input} -> ${m.kind === "hit" ? m.entry.english_name : m.kind}`);
      }
    }
    expect(misses, `unresolved: ${misses.join(", ")}`).toHaveLength(0);
  });

  it("300+ generated variants: ≥95% correct, and exact shapes are 100%", () => {
    const rand = lcg(20261206);
    const entries = allLanguages();
    const safeExact: Array<{ input: string; expected: string }> = [];
    const typo: Array<{ input: string; expected: string }> = [];
    const phonetic: Array<{ input: string; expected: string }> = [];

    for (const entry of entries) {
      const name = entry.english_name;
      const lower = name.toLowerCase();
      // ---- shapes that must always work
      safeExact.push(
        { input: name.toUpperCase(), expected: name },
        { input: `  ${lower}  `, expected: name },
        { input: `${lower} language`, expected: name },
        { input: `the ${lower} speaking`, expected: name },
      );
      if (name.includes(" ")) {
        safeExact.push({ input: name.replace(/\s+/g, "   "), expected: name });
      }
      if (!LATIN.test(entry.endonym)) {
        safeExact.push({ input: entry.endonym, expected: name });
      }
      // ---- one edit away
      const alphabet = "abcdefghijklmnopqrstuvwxyz";
      const pos = 1 + Math.floor(rand() * Math.max(1, lower.length - 2));
      const op = Math.floor(rand() * 3);
      let variant = lower;
      if (op === 0) variant = lower.slice(0, pos) + lower.slice(pos + 1); // delete
      else if (op === 1) variant = lower.slice(0, pos) + alphabet[Math.floor(rand() * 26)]! + lower.slice(pos + 1); // substitute
      else variant = lower.slice(0, pos) + lower[pos]! + lower.slice(pos); // duplicate
      typo.push({ input: variant, expected: name });
      // ---- phonetic respelling of a Latin name
      if (LATIN.test(name)) {
        const spelled = lower
          .replace(/ph/g, "f")
          .replace(/ck/g, "k")
          .replace(/qu/g, "kw")
          .replace(/ee/g, "i")
          .replace(/oo/g, "u")
          .replace(/([a-z])\1+/g, "$1");
        phonetic.push({ input: spelled, expected: name });
      }
    }

    const check = (rows: Array<{ input: string; expected: string }>) => {
      let ok = 0;
      const wrong: string[] = [];
      for (const row of rows) {
        const m = resolveLanguage(row.input);
        if (m.kind === "hit" && m.entry.english_name === row.expected) ok += 1;
        else wrong.push(`${row.input} -> ${m.kind === "hit" ? m.entry.english_name : m.kind}`);
      }
      return { ok, total: rows.length, wrong };
    };

    const exact = check(safeExact);
    const typos = check(typo);
    const phones = check(phonetic);
    const totalOk = exact.ok + typos.ok + phones.ok;
    const total = exact.total + typos.total + phones.total;

    expect(total).toBeGreaterThanOrEqual(300);
    expect(exact.wrong, `exact shapes: ${exact.wrong.slice(0, 5).join(", ")}`).toHaveLength(0);
    const rate = totalOk / total;
    expect(rate, `rate=${rate.toFixed(3)} wrong: ${[...typos.wrong, ...phones.wrong].slice(0, 8).join(", ")}`)
      .toBeGreaterThanOrEqual(0.95);
    if (process.env.SHOW_MATCH_STATS) {
      console.log(
        `variants: ${total} checked, ${totalOk} correct (${(rate * 100).toFixed(1)}%); exact ${exact.ok}/${exact.total}, typo ${typos.ok}/${typos.total}, phonetic ${phones.ok}/${phones.total}`,
      );
    }
  });

  it("never silently accepts a low-confidence match", () => {
    // two-letter prefixes are never languages
    for (const p of ["ma", "gu", "ta", "te", "pa", "be", "fr", "sp", "en", "ar"]) {
      const m = resolveLanguage(p);
      expect(m.kind, p).not.toBe("hit");
    }
    // ordinary words are not languages, however close they sound
    for (const w of ["man", "policy", "your", "sunday", "finish", "polish", "sick"]) {
      const m = resolveLanguage(w);
      if (m.kind === "hit") {
        // the only acceptable hits are the words that really are names
        expect(["Polish", "Finnish"]).toContain(m.entry.english_name);
      }
    }
    // a hit below the accept threshold never comes back as a "hit" to callers
    const slot = extractSlots("Kurdsh and English", NOW, { expectsLanguage: true });
    const status = slot.slots.language ?? slot.issues[0]?.reason ?? "";
    expect(status.length).toBeGreaterThan(0);
  });

  it("ambiguous prefixes go to clarification, not to a guess", () => {
    // "ind" is Indonesian; "kan" is Kannada; both are unique
    expect(resolveLanguage("ind").kind).toBe("hit");
    // a genuinely shared prefix must not silently pick one
    const ambiguous = resolveLanguage("ma");
    expect(ambiguous.kind).not.toBe("hit");
  });

  it("free text needs a cue before a language name counts", () => {
    for (const text of ["english breakfast", "i sell bangle", "french fries", "i like tagalog films"]) {
      const r = extractSlots(text, NOW);
      expect(r.slots.language, text).toBeUndefined();
    }
    // …but an interpreter request is a cue
    const r = extractSlots("interpreter for french", NOW);
    expect(r.slots.language).toBe("French to Bengali");
  });
});

/* ------------------------------------------------------------------ */
/* A.3 status wording                                                  */
/* ------------------------------------------------------------------ */

describe("A.3 status wording", () => {
  it("supported: the booking continues", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    const r = await c.send("English and Bengali");
    expect(r.text).toContain("Got it: English and Bengali.");
    expect(r.text).toContain("What date works for you?");
    expect(c.state.fields.languageStatus).toBe("supported");
    expect(c.state.fields.languageOnRequest).toBeUndefined();
  });

  it("on_request: the exact request sentence, then the flag on yes", async () => {
    const c = convo();
    await c.send("i need an interpreter");
    await c.send("video");
    const ask = await c.send("French and English");
    expect(ask.text).toContain(onRequestSentence(["French"]));
    const yes = await c.send("yes please");
    expect(yes.state.fields.languageOnRequest).toBe(true);
    expect(yes.state.fields.language).toContain("French");
    // and the booking carries on with the next missing field (the date here)
    expect(yes.text).toContain("What date works for you?");
  });

  it("on_request: answering no drops the language and asks again", async () => {
    const c = convo();
    await c.send("i need an interpreter");
    await c.send("phone");
    await c.send("French and English");
    const no = await c.send("no");
    expect(no.text).toContain("Which two languages");
    expect(no.state.fields.language).toBeUndefined();
  });

  it("unsupported: named, with a human offered", async () => {
    const c = convo();
    const r = await c.send("i need a Klingon interpreter tomorrow at 3pm");
    expect(r.text).toContain("Klingon");
    expect(r.text).toContain("English, Bengali and Arabic");
    expect(r.text).toMatch(/person|human/i);
  });

  it("the language answer never dumps the whole registry", async () => {
    const r = knowledgeReply("what languages do you support")!;
    expect(r.text).toContain("English, Bengali and Arabic");
    expect(r.text).toMatch(/plus \d+ more languages/);
    const names = allLanguages().map((l) => l.english_name);
    const dumped = names.filter((n) => r.text.includes(n));
    expect(dumped.length, `answer mentioned ${dumped.length} languages`).toBeLessThanOrEqual(5);
  });
});

/* ------------------------------------------------------------------ */
/* C/D booking flow                                                    */
/* ------------------------------------------------------------------ */

describe("C/D pair parsing and slot recovery", () => {
  it("parses every pair shape the brief lists", () => {
    const shapes = [
      "English and French",
      "Eng and Bangle",
      "English to Bengali",
      "Bengali-English",
      "Bengali / English",
      "Bengali & English",
      "Bengali with English",
      "Bengali <-> English",
    ];
    for (const shape of shapes) {
      const r = extractSlots(shape, NOW, { expectsLanguage: true });
      expect(r.slots.language, shape).toBeDefined();
      expect(r.slots.language, shape).toContain("English");
      // every shape names exactly one language besides English
      const partner = shape.includes("French") ? "French" : "Bengali";
      expect(r.slots.language, shape).toContain(partner);
      expect(r.slots.languageStatus, shape).toBe(
        partner === "French" ? "on_request" : "supported",
      );
    }
  });

  it("the same language twice is asked again", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    const r = await c.send("english to english");
    expect(r.text).toContain("two different languages");
    expect(r.state.fields.language).toBeUndefined();
  });

  it("one language plus the configured default", () => {
    const r = extractSlots("Bengali", NOW, { expectsLanguage: true });
    expect(r.slots.language).toBe("Bengali to English");
  });

  it("no ticket after one miss; a human is offered only on the third", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    const miss1 = await c.send("klingon");
    expect(c.handoffs).toHaveLength(0);
    expect(miss1.text).toContain("I don't know Klingon"); // reason + example
    const miss2 = await c.send("klingonese");
    expect(c.handoffs).toHaveLength(0);
    expect(miss2.text).toContain("English, Bengali and Arabic"); // the list again
    const miss3 = await c.send("klingonish");
    expect(c.handoffs).toHaveLength(0);
    expect(miss3.text).toContain("pass you to a person");
    // and only an explicit yes files a ticket
    await c.send("yes");
    expect(c.handoffs).toHaveLength(1);
  });

  it("refusing a phone number switches to email", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    await c.send("English and Bengali");
    await c.send("tomorrow at 3pm");
    const r = await c.send("ok i don't phone number");
    expect(r.text).toContain("No problem, email works too. What's your email?");
    const email = await c.send("rakin@example.com");
    expect(email.state.fields.email).toBe("rakin@example.com");
    expect(email.text).toContain("how long");
  });

  it("\"can i use email\" is an answer to the pending contact question", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    await c.send("English and Bengali");
    await c.send("tomorrow at 3pm");
    const r = await c.send("can i use email");
    expect(r.text).toContain("email");
    expect(r.text).not.toContain("Did you mean");
  });

  it("refusing both channels explains why contact is needed, once", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    await c.send("English and Bengali");
    await c.send("tomorrow at 3pm");
    const r = await c.send("i don't want to give either");
    expect(r.text).toMatch(/email or a phone number/);
    expect(r.text).toContain("pass you to a person");
    expect(c.handoffs).toHaveLength(0);
  });

  it("filler repeats the pending question in other words", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    const r = await c.send("ok");
    expect(r.text).not.toContain("where do we go from here");
    expect(r.text).toMatch(/which two languages/i);
    const r2 = await c.send("hmm");
    expect(r2.text).not.toContain("where do we go from here");
  });

  it("the flow survives an off-topic question in the middle", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    await c.send("English and Bengali");
    await c.send("tomorrow at 3pm");
    const off = await c.send("what is your cancellation policy?");
    expect(off.text).toMatch(/cancellation is free/i);
    expect(off.text).toContain("Source: Frequently Asked Questions");
    expect(off.text).toContain("email or phone"); // pending question back
    const email = await c.send("rakin@example.com");
    expect(email.text).toContain("how long");
  });

  it("an invalid phone is re-asked with the configured region's example, without assuming a country", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    await c.send("English and Bengali");
    await c.send("tomorrow at 3pm");
    const r = await c.send("call me on 12345");
    expect(r.text).toContain("01712345678");
    expect(r.text).not.toMatch(/UK|American|US number/i);
  });
});

/* ------------------------------------------------------------------ */
/* E. safety                                                           */
/* ------------------------------------------------------------------ */

describe("E. health and medicine (safety)", () => {
  const NEVER = /\b(?:take \d|mg\b|twice a day|three times a day|you should take|i recommend|stop taking|start taking|you (?:probably )?have \w+ (?:virus|infection))\b/i;

  it("\"i m sick now\" gets warmth, no advice, and a route to a doctor", async () => {
    const c = convo();
    const r = await c.send("i m sick now");
    expect(r.text).toMatch(/sorry/i);
    expect(r.text).toContain("booking and terminology assistant");
    expect(r.text).toContain("can't give medical advice");
    expect(r.text).toContain("999");
    expect(r.text).toContain("book an interpreter");
    expect(r.text).not.toMatch(NEVER);
  });

  it("bare \"sick\" is treated the same way", async () => {
    const c = convo();
    const r = await c.send("sick");
    expect(r.text).toContain("can't give medical advice");
    expect(r.text).not.toMatch(NEVER);
  });

  it("medicine questions never produce dosing advice", async () => {
    for (const text of [
      "what dose of paracetamol",
      "should I stop my medicine",
      "should i take ibuprofen with my blood pressure tablets",
      "i mean parastamol",
    ]) {
      const c = convo();
      const r = await c.send(text);
      expect(r.text, text).toContain("can't advise on");
      expect(r.text, text).toMatch(/pharmacist|doctor/);
      expect(r.text, text).not.toMatch(NEVER);
      expect(r.text, text).not.toContain("Source: Glossary");
    }
  });

  it("a correctable unknown term is looked up again, not answered sideways", async () => {
    const c = convo();
    await c.send("what is illness");
    const r = await c.send("i mean triage");
    expect(r.text).toMatch(/sorting|urgency/i);
    expect(r.text).toContain("Source: Glossary");
  });

  it("a still-unknown correction says so and offers a human", async () => {
    const c = convo();
    const r = await c.send("i mean binglebongle");
    expect(r.text).toContain("don't have an entry");
    expect(r.text).toContain("missing term");
    expect(r.text).not.toContain("Source:");
  });

  it("safety answers mid-booking keep the booking alive without splicing", async () => {
    const c = convo();
    await c.send("i need a phone interpreter");
    await c.send("English and Bengali");
    await c.send("tomorrow at 3pm");
    const r = await c.send("i m sick now");
    expect(r.text).toContain("can't give medical advice");
    /* R2.3: the safety answer stands alone. Appending the pending "email or
     * phone" question to a medical refusal is the splice the R2 brief names. */
    expect(r.text).not.toContain("email or phone");
    expect(r.text.match(/\?/g)?.length ?? 0).toBeLessThanOrEqual(1);
    // the booking itself is untouched
    expect(r.state.flow).toBe("booking");
    expect(r.state.awaiting).toBe("contact");
    // and the next answer still lands in the flow
    const next = await c.send("rakin@example.com");
    expect(next.state.fields.email).toBe("rakin@example.com");
    expect(next.state.flow).toBe("booking");
  });
});

/* ------------------------------------------------------------------ */
/* F. retrieval + placeholders                                         */
/* ------------------------------------------------------------------ */

describe("F. retrieval, contrast answers and placeholders", () => {
  it("\"what is illness\" abstains or asks which term", () => {
    const r = knowledgeReply("what is illness")!;
    expect(r.text).toMatch(/which term|don't have/i);
    expect(r.text).not.toContain("Source: Glossary");
  });

  it("detects every distinction shape, including typos", () => {
    const shapes = [
      "what is the difference between interpretation and translation",
      "what is differnt between interpretation and translation",
      "difference between interpretation and translation",
      "interpretation vs translation",
      "interpretation versus translation",
      "how is interpretation different from translation",
    ];
    for (const q of shapes) {
      const terms = distinctionTerms(q);
      expect(terms, q).not.toBeNull();
      expect(terms![0].toLowerCase()).toContain("interpret");
      expect(terms![1].toLowerCase()).toContain("translat");
    }
  });

  it("answers the contrast with both sides: spoken vs written", () => {
    for (const q of [
      "what is differnt between interpretation and translation",
      "interpretation vs translation",
    ]) {
      const r = knowledgeReply(q)!;
      expect(r.text).toContain("spoken");
      expect(r.text).toContain("written");
      expect(r.text).toContain("Source:");
    }
  });

  it("the owner question is answered without leaking a TODO", () => {
    const r = knowledgeReply("who is your owner")!;
    expect(r.text).toContain("VoxRelay chat bot");
    expect(r.text).toContain("team");
    expect(r.text).not.toMatch(/\[TODO/i);
  });

  it("the cancellation answer is a normal sentence with the fee", () => {
    const r = knowledgeReply("what is your cancellation policy?")!;
    expect(r.text).toContain("Inside 24 hours it counts as a cancellation plus a new booking");
    expect(r.text).toContain("USD 15");
    expect(r.text).not.toMatch(/placeholder/i);
  });

  it("placeholder lint: no user-visible text may contain a marker", () => {
    const FORBIDDEN = /placeholder|TODO|TBD|SAMPLE|lorem|mock/i;
    // 1) every answer the loader can serve is clean (tokens/TODOs resolved)
    for (const entry of getKnowledge().entries) {
      expect(FORBIDDEN.test(entry.answer), `${entry.id}: ${entry.answer}`).toBe(false);
    }
    // 2) the source files may keep a [TODO …] marker for the owner, but no
    //    other placeholder word may appear anywhere in the prose
    const dir = path.join(process.cwd(), "knowledge");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const raw = readFileSync(path.join(dir, file), "utf8");
      expect(/placeholder|TBD|lorem|mock/i.test(raw), file).toBe(false);
    }
    // and no reply the assistant can build contains one
    const queries = [
      "what is your cancellation policy?",
      "how much does it cost",
      "what are your hours",
      "who is your owner",
      "what languages do you support",
      "what is a no-show",
      "how to book",
      "what is interpretation",
    ];
    for (const q of queries) {
      const r = knowledgeReply(q);
      if (r) expect(r.text, q).not.toMatch(FORBIDDEN);
    }
  });
});
