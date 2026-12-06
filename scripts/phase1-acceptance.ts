/**
 * Phase 1 acceptance run (owner-listed inputs). Prints the ACTUAL reply for
 * each input plus the behavior-rule checks (no-repeat, escalation).
 *
 * Run:  RULES_STREAM_DELAY_MS=0 npx tsx scripts/phase1-acceptance.ts
 * Exits non-zero if a hard rule is violated.
 */
import { writeFileSync } from "node:fs";
import { classify } from "../src/server/assistant/rules/classify";
import { decideReply } from "../src/server/assistant/rules/reply";
import { RulesProvider } from "../src/server/assistant/providers/llm/rules";
import type { LLMRequest } from "../src/server/assistant/providers/types";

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

function fresh(msg: string) {
  const c = classify(msg);
  const d = decideReply({
    currentMessage: msg,
    historyUserMessages: [msg],
    lastAssistantReply: null,
  });
  out(`> "${msg}"`);
  out(
    `  intent=${c.intent} conf=${c.confidence} tone=${d.tone}${
      d.escalated ? " ESCALATED" : ""
    }`,
  );
  out(`  reply: ${d.text}`);
  return d;
}

async function main(): Promise<void> {
out("PHASE 1 ACCEPTANCE — actual replies");
out(`new run ${new Date().toISOString()}`);
out("=".repeat(72));

// --- owner acceptance inputs (each in a fresh conversation) ------------
out("");
out("[1] short inputs");
const hi = fresh("hi");
check(hi.intent === "greeting", "hi -> greeting intent");
check(
  hi.text.length < 80 && !/\d\.|·|•/.test(hi.text),
  "hi -> short, no menu",
);

const hru = fresh("How are you?");
check(hru.intent === "how_are_you", "How are you? -> how_are_you");
check(/\?/.test(hru.text), "How are you? -> ends with an offer (question)");

const name = fresh("what is your name");
check(name.intent === "name_question", "what is your name -> name_question");
check(
  /VoxRelay Assistant/.test(name.text) && /chat bot/.test(name.text),
  "says it is the VoxRelay Assistant, a chat bot",
);

const bro1 = fresh("bro");
check(bro1.intent === "smalltalk_slang", "bro -> smalltalk_slang (casual)");
const bro2 = decideReply({
  currentMessage: "bro",
  historyUserMessages: ["bro", "bro"],
  lastAssistantReply: bro1.text,
});
out(`> "bro" (again, same conversation)`);
out(`  reply: ${bro2.text}`);
check(bro1.tone === "casual" && bro2.tone === "casual", "bro -> casual tone");
check(bro1.text !== bro2.text, "bro -> different wording each time");

const wu = fresh("what'up");
check(wu.intent === "smalltalk_slang", "what'up -> smalltalk_slang");

const gn = fresh("good night");
check(gn.intent === "goodbye_goodnight", "good night -> goodbye_goodnight");
check(/night|bye/i.test(gn.text), "good night -> a goodnight reply");

out("");
out("[2] capability summary + relaxed + clarifying");
const caps = fresh("waht can you help me with");
check(caps.intent === "capabilities", "waht can you help me with -> capabilities");
check(
  /booking/i.test(caps.text) && /interpreting/i.test(caps.text),
  "short summary of bookings + interpreting",
);

const ny = fresh("nothing yet");
check(ny.intent === "nothing_yet", "nothing yet -> nothing_yet");
check(
  /no rush|no pressure|no problem|take your time|look around|whenever|feel free|all good|browse/i.test(
    ny.text,
  ),
  "nothing yet -> relaxed reply",
);

const bri = fresh("bri");
check(bri.intent === "unknown", "bri -> unknown (clarifying question)");
check(/\?/.test(bri.text), "bri -> short clarifying question");

out("");
out("[3] frustration + unknown escalation (2 in a row -> human)");
const d1 = fresh("you are dumb");
check(d1.intent === "insult_frustration", "you are dumb -> insult_frustration");
check(!d1.escalated, "first frustration -> base reply (no human offer yet)");
check(
  /sorry|apolog|my bad|missed the mark/i.test(d1.text) &&
    /\?|tell me|what were|let me|could you/i.test(d1.text),
  "acknowledgment + apology + one concrete next step",
);

const d2 = decideReply({
  currentMessage: "you know nothing about this",
  historyUserMessages: ["you are dumb", "you know nothing about this"],
  lastAssistantReply: d1.text,
});
out(`> "you know nothing about this" (2nd frustration in a row)`);
out(
  `  intent=${classify("you know nothing about this").intent} conf=${
    classify("you know nothing about this").confidence
  } tone=${d2.tone}${d2.escalated ? " ESCALATED" : ""}`,
);
out(`  reply: ${d2.text}`);
check(d2.intent === "insult_frustration", "same intent");
check(d2.escalated && /human/i.test(d2.text), "2 frustrations -> offers human directly");

const u1 = fresh("zxy qqq?");
check(u1.intent === "unknown", "unknown input -> unknown");
const u2 = decideReply({
  currentMessage: "blorp fizz",
  historyUserMessages: ["zxy qqq?", "blorp fizz"],
  lastAssistantReply: u1.text,
});
out(`> "blorp fizz" (2nd unknown in a row)`);
out(`  reply: ${u2.text}`);
check(u2.escalated && /human/i.test(u2.text), "2 unknowns -> offers human directly");

out("");
out("[4] no-repeat: same message 5 times in one conversation");
{
  const history: string[] = [];
  let last: string | null = null;
  const replies: string[] = [];
  for (let i = 0; i < 5; i++) {
    const d = decideReply({
      currentMessage: "how are you",
      historyUserMessages: [...history, "how are you"],
      lastAssistantReply: last,
    });
    replies.push(d.text);
    out(`  ${i + 1}. ${d.text}`);
    last = d.text;
    history.push("how are you");
  }
  let noRepeat = true;
  for (let i = 1; i < replies.length; i++) {
    if (replies[i] === replies[i - 1]) noRepeat = false;
  }
  check(noRepeat, "5 in a row -> no two identical consecutive replies");
}

out("");
out("[5] typo set");
for (const msg of ["hii", "heyyy", "gud nite", "wat is ur name"]) {
  const d = fresh(msg);
  check(
    d.intent !== "unknown" || msg === "?",
    `"${msg}" understood (not unknown)`,
  );
}

out("");
out("[6] RulesProvider streaming + metadata (task 7/8)");
{
  const provider = new RulesProvider();
  const request: LLMRequest = {
    messages: [
      { role: "system", content: "system" },
      { role: "user", content: "hi" },
    ],
    temperature: 0.7,
  };
  const chunks: string[] = [];
  for await (const c of provider.stream(request)) chunks.push(c);
  out(`  chunks: ${JSON.stringify(chunks)}`);
  const joined = chunks.join("");
  check(chunks.length >= 2, "reply streamed in multiple word chunks");
  const debug = provider.getDebugInfo?.();
  out(`  metadata: ${JSON.stringify(debug)}`);
  check(
    !!debug && debug["provider"] === "rules" && typeof debug["intent"] === "string",
    "provider indicator: provider=rules, intent, confidence present",
  );
}

out("");
out("=".repeat(72));
out(failures === 0 ? "ALL ACCEPTANCE CHECKS PASSED" : `${failures} CHECK(S) FAILED`);
writeFileSync("docs/agent-upgrade/01-phase1-acceptance.txt", lines.join("\n") + "\n");
process.exit(failures === 0 ? 0 : 1);
}

void main();
