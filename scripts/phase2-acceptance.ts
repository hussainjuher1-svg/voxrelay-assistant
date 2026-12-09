/**
 * Phase 2 acceptance run (owner list). Prints the ACTUAL reply for each
 * acceptance input, the rephrasing table, the context demo, an auto
 * re-index demo, and the [TODO: confirm with owner] inventory.
 *
 * Run:  npx tsx scripts/phase2-acceptance.ts
 * Exits non-zero if a check fails.
 */
import { writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { knowledgeReply } from "../src/server/assistant/knowledge/answer";
import { retrieve } from "../src/server/assistant/knowledge/retriever";
import { getKnowledgeOrThrow, resetKnowledgeCache } from "../src/server/assistant/knowledge/loader";
import { RulesProvider } from "../src/server/assistant/providers/llm/rules";

const lines: string[] = [];
let failures = 0;

function out(s = ""): void {
  console.log(s);
  lines.push(s);
}

function check(ok: boolean, label: string): void {
  out(ok ? `  [ok] ${label}` : `  [FAIL] ${label}`);
  if (!ok) failures += 1;
}

async function providerReply(message: string): Promise<{ text: string; debug: ReturnType<RulesProvider["getDebugInfo"]> }> {
  const provider = new RulesProvider();
  let text = "";
  for await (const c of provider.stream({
    messages: [{ role: "user", content: message }],
    temperature: 0,
  })) {
    text += c;
  }
  return { text, debug: provider.getDebugInfo() };
}

async function main(): Promise<void> {
  out("PHASE 2 ACCEPTANCE — actual replies");
  out(`new run ${new Date().toISOString()}`);
  out("=".repeat(72));

  out("");
  out("[1] what is interpretation");
  {
    const { text, debug } = await providerReply("what is interpretation");
    out(`  reply: ${text.replace(/\n/g, " | ")}`);
    check(/language into another/.test(text), "definition from file");
    check(text.includes("Source: Services"), "has Source line");
    check(debug?.retrieval?.tier === "high", "high-confidence tier");
  }

  out("");
  out("[2] how to book");
  {
    const reply = knowledgeReply("how to book")!;
    out(`  reply: ${reply.text.replace(/\n/g, " | ")}`);
    check(/booking form/.test(reply.text), "booking steps");
    check(reply.text.includes("Source: How to Book"), "has Source line");
  }

  out("");
  out("[3] bookings");
  {
    const reply = knowledgeReply("bookings")!;
    out(`  reply: ${reply.text.replace(/\n/g, " | ")}`);
    check(/booking form/.test(reply.text), "short helpful answer about bookings");
    check(!/^\s*\d+\.\s/m.test(reply.text), "not a menu");
    check(reply.text.includes("Source:"), "has Source line");
  }

  out("");
  out("[4] what languages do you support");
  {
    const reply = knowledgeReply("what languages do you support")!;
    out(`  reply: ${reply.text.replace(/\n/g, " | ")}`);
    check(/Bengali/.test(reply.text) && /Arabic/.test(reply.text), "answer from file");
    check(reply.text.includes("Source: Supported Languages"), "has Source line");
  }

  out("");
  out("[5] how much does it cost");
  {
    const reply = knowledgeReply("how much does it cost")!;
    out(`  reply: ${reply.text.replace(/\n/g, " | ")}`);
    check(/15-minute/.test(reply.text), "pricing structure from file");
    check(/\[TODO: confirm with owner\]/.test(reply.text), "TODO flagged for unconfirmed rates");
    check(/human/i.test(reply.text), "points to human for confirmed pricing");
  }

  out("");
  out("[6] do you offer helicopter tours");
  {
    const { text } = await providerReply("do you offer helicopter tours");
    out(`  reply: ${text.replace(/\n/g, " | ")}`);
    check(/I don't have that information/i.test(text), "honest no-info");
    check(/human/i.test(text), "human handoff option");
    check(!text.includes("Source:"), "no Source line");
  }

  out("");
  out("[7] hi (must NOT retrieve)");
  {
    const { text, debug } = await providerReply("hi");
    out(`  reply: ${text.replace(/\n/g, " | ")}`);
    check(!text.includes("Source:"), "no Source line");
    check(debug?.retrieval === undefined, "no retrieval in metadata");
    check(debug?.intent === "greeting", "greeting intent");
  }

  out("");
  out("[8] wat is interpertation");
  {
    const reply = knowledgeReply("wat is interpertation")!;
    out(`  reply: ${reply.text.replace(/\n/g, " | ")}`);
    check(/language into another/.test(reply.text), "found the right entry despite typos");
    check(reply.text.includes("Source: Services"), "has Source line");
  }

  out("");
  out("[9] rephrasings — 5 each, all must hit the right entry");
  const groups: Array<{ name: string; expect: string; queries: string[] }> = [
    {
      name: "interpretation",
      expect: "services#what-interpretation-is",
      queries: [
        "what is interpretation",
        "what does interpretation mean",
        "what is interpreting",
        "define interpretation",
        "tell me about interpretation",
      ],
    },
    {
      name: "booking",
      expect: "how-to-book#booking-an-interpreter-in-five-steps",
      queries: [
        "how to book",
        "how do I book an interpreter",
        "book an interpreter",
        "reserve an appointment",
        "steps to request an interpreter",
      ],
    },
    {
      name: "languages",
      expect: "languages#primary-languages",
      queries: [
        "what languages do you support",
        "which languages are supported",
        "do you support bengali",
        "is arabic available",
        "what language pairs do you offer",
      ],
    },
  ];
  for (const g of groups) {
    let all = true;
    for (const q of g.queries) {
      const hit = retrieve(q);
      const ok = hit.top?.entryId === g.expect;
      if (!ok) all = false;
      out(`  ${ok ? "✓" : "✗"} "${q}" -> ${hit.top?.entryId ?? "none"} (${hit.tier} ${hit.score})`);
    }
    check(all, `${g.name}: 5/5 rephrasings hit ${g.expect}`);
  }

  out("");
  out("[10] context: how to book after phone interpreting");
  {
    const hit = retrieve("how to book", "phone interpreting");
    out(`  top: ${hit.top?.entryId} (${hit.tier} ${hit.score})`);
    check(hit.top?.entryId === "how-to-book#booking-by-phone", "favors the phone-booking entry");
  }

  out("");
  out("[11] auto re-index when files change");
  {
    const tmp = path.join(process.cwd(), "knowledge", "zz-temp-entry.md");
    const before = getKnowledgeOrThrow().entries.length;
    try {
      rmSync(tmp, { force: true });
      writeFileSync(
        tmp,
        `---\nid: zz-temp-entry\ntitle: Temp Entry\ntags: [temp]\nkeywords: [temp, zzzmarker]\nlast_reviewed: 2026-12-05\n---\n\n## Zzz marker entry\n\nThis is a temporary marker entry used by the acceptance script (SAMPLE).\n\n- keywords: zzzmarker, temporary\n- sample questions: what is the zzz marker, zzzmarker\n`,
      );
      const withTmp = getKnowledgeOrThrow();
      check(withTmp.entries.length === before + 1, "new file picked up without restart");
      const hit = retrieve("zzzmarker");
      check(hit.top?.entryId === "zz-temp-entry#zzz-marker-entry", "new entry searchable immediately");
    } finally {
      rmSync(tmp, { force: true });
      resetKnowledgeCache();
      const after = getKnowledgeOrThrow();
      check(!existsSync(tmp) && after.entries.length === before, "removed file dropped from index");
    }
  }

  out("");
  out("[12] [TODO: confirm with owner] inventory in knowledge/");
  {
    const files = getKnowledgeOrThrow().files;
    let total = 0;
    for (const f of files) {
      const raw = readFileSync(path.join(process.cwd(), "knowledge", f), "utf8");
      const n = (raw.match(/\[TODO: confirm with owner\]/g) ?? []).length;
      if (n > 0) {
        out(`  ${f}: ${n}`);
        total += n;
      }
    }
    check(total === 2, "exactly the 2 known TODOs (pricing rates, business hours)");
  }

  out("");
  out("=".repeat(72));
  out(failures === 0 ? "ALL ACCEPTANCE CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
  writeFileSync("docs/agent-upgrade/02-phase2-acceptance.txt", lines.join("\n") + "\n");
  process.exit(failures === 0 ? 0 : 1);
}

void main();
