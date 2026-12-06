/**
 * Phase 3 acceptance — runs the 12 required conversations end-to-end
 * through the dialog state machine (deterministic, no LLM) and prints the
 * ACTUAL replies. Writes docs/agent-upgrade/03-phase3-acceptance.txt.
 *
 * Usage: npx tsx scripts/phase3-acceptance.ts
 */
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  runDialog,
  freshState,
  normalizeState,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00 (fixed clock)
const CID = "33333333-3333-4333-8333-333333333333";
const OUT: string[] = [];
let failures = 0;

function say(line = ""): void {
  OUT.push(line);
  console.log(line);
}

function check(label: string, cond: boolean): void {
  if (cond) {
    say(`  PASS  ${label}`);
  } else {
    failures += 1;
    say(`  FAIL  ${label}`);
  }
}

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
      say(`  YOU  > ${text}`);
      say(`  BOT  > ${out.text.replace(/\n/g, "\n         ")}`);
      return { ...out, bot: out.text };
    },
    refresh() {
      state = normalizeState(JSON.parse(JSON.stringify(state)));
      say("  ---- page refresh (state round-tripped through JSON) ----");
    },
  };
}

async function main(): Promise<void> {
  say("PHASE 3 ACCEPTANCE — multi-step agent by state machine");
  say(`fixed clock: ${NOW.toISOString()}`);
  say("");

  say('TRANSCRIPT 1: "how to book" -> knowledge answer, then offers to start a booking');
  {
    const c = convo();
    const r1 = await c.send("how to book");
    check("knowledge answer with Source", r1.bot.includes("Source: How to Book"));
    check("offers to start a booking", r1.bot.includes("Want me to start a booking"));
    const r2 = await c.send("yes please");
    check("yes starts the flow (one question)", r2.bot.includes("on-site, phone, or video") && r2.bot.includes("?"));
    check("flow=booking", c.state.flow === "booking");
  }
  say("");

  say('TRANSCRIPT 2: "I need a Spanish phone interpreter tomorrow at 3pm" -> one missing field at a time');
  {
    const c = convo();
    const r1 = await c.send("I need a Spanish phone interpreter tomorrow at 3pm");
    check("extracted service+date+time",
      c.state.fields.service === "phone" && c.state.fields.date === "2026-12-07" && c.state.fields.time === "15:00");
    check("asks exactly one question", (r1.bot.match(/\?/g) ?? []).length === 1);
    check("unsupported language re-asked with the list", r1.bot.includes("English, Bengali, Arabic"));
    const r2 = await c.send("Bengali please");
    check("next single question is contact", r2.bot.includes("email or phone") && (r2.bot.match(/\?/g) ?? []).length === 1);
    const r3 = await c.send("user@example.com");
    check("summary shown", r3.bot.includes("booking summary") && r3.bot.includes("Bengali"));
    check("awaiting explicit confirm", c.state.awaiting === "confirm");
  }
  say("");

  say("TRANSCRIPT 3: invalid email -> asked again politely once, with the reason");
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const bad = await c.send("user@example");
    check("reason given", bad.bot.includes("doesn't look like a valid email"));
    check("polite, one question", (bad.bot.match(/\?/g) ?? []).length === 1);
    check("re-ask recorded once", (c.state.fieldAttempts.email ?? 0) === 1);
    const ok = await c.send("user@example.com");
    check("valid email continues to summary", ok.bot.includes("booking summary"));
  }
  say("");

  say("TRANSCRIPT 4: slot unavailable -> alternatives, user picks one, flow continues");
  {
    const c = convo();
    await c.store.create({ service: "phone", language: "Bengali", date: "2026-12-07", time: "15:00", contact: "taken@x.com" });
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const busy = await c.send("user@example.com");
    check("slot reported taken", busy.bot.includes("already taken"));
    check("alternatives offered", c.state.offeredAlternatives.length > 0 && busy.bot.includes("15:30"));
    const picked = await c.send("3:30");
    check("picked alternative -> summary with 15:30", picked.bot.includes("15:30") && picked.bot.includes("booking summary"));
    check("awaiting confirm", c.state.awaiting === "confirm");
  }
  say("");

  say('TRANSCRIPT 5: "start over" mid-flow -> state cleared and confirmed');
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("start over");
    check("confirmed restart", r.bot.includes("Starting over"));
    check("fields cleared", Object.keys(c.state.fields).length === 0);
    check("still in booking flow", c.state.flow === "booking");
  }
  say("");

  say('TRANSCRIPT 6: "yes" twice after the summary -> one booking only');
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    await c.send("user@example.com");
    const first = await c.send("yes");
    check("booking id returned and shown", /confirmed: BK-/.test(first.bot));
    const second = await c.send("yes");
    check("exactly one booking created", c.store.all().length === 1);
    check("second yes idempotent", second.bot.includes("already confirmed"));
  }
  say("");

  say('TRANSCRIPT 7: "cancel my booking" -> asks id and contact, confirms, cancels');
  {
    const c = convo();
    const b = await c.store.create({ service: "phone", language: "Bengali", date: "2026-12-07", time: "15:00", contact: "user@example.com" });
    const r1 = await c.send("cancel my booking");
    check("asks for id", r1.bot.includes("booking id"));
    const r2 = await c.send(b.id);
    check("asks for contact", r2.bot.includes("contact"));
    const r3 = await c.send("user@example.com");
    check("lookup + explicit confirm", r3.bot.includes(b.id) && r3.bot.includes("Reply yes or no"));
    const r4 = await c.send("yes");
    check("cancelled", r4.bot.includes("has been cancelled") && c.store.all()[0]?.status === "cancelled");
  }
  say("");

  say('TRANSCRIPT 8: "you are dumb" mid-booking -> acknowledges, keeps state, offers continue/human');
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("you are dumb");
    check("acknowledges", r.bot.length > 10);
    check("offers continue", /continue/i.test(r.bot));
    check("offers human", /Talk to a human/i.test(r.bot));
    check("state kept", c.state.flow === "booking" && c.state.fields.time === "15:00");
    check("no handoff on first frustration", c.handoffs.length === 0);
  }
  say("");

  say("TRANSCRIPT 9: tool throws -> retry once, then apology and handoff, no raw error");
  {
    const c = convo({ toolFailures: { search_knowledge: "always" } });
    const r = await c.send("what is interpreting");
    check("handoff raised", c.handoffs.length === 1 && c.handoffs[0]?.reason === "tool_failed");
    check("summary attached", (c.handoffs[0]?.summary ?? "").includes("flow="));
    check("apology, no raw error", /didn't work|passed this to the team/i.test(r.bot)
      && !r.bot.includes("simulated failure") && !r.bot.includes("TypeError"));
  }
  say("");

  say("TRANSCRIPT 10: page refresh mid-booking -> resumes");
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    c.refresh();
    const r = await c.send("user@example.com");
    check("resumed to summary", r.bot.includes("booking summary"));
    c.refresh();
    const done = await c.send("yes");
    check("still completes after refresh", /confirmed: BK-/.test(done.bot) && c.store.all().length === 1);
  }
  say("");

  say("TRANSCRIPT 11: loop-prone input -> stops at 6 steps and hands off");
  {
    const c = convo({ injectResults: { search_knowledge: { ok: true, data: { continue: true } } } });
    const r = await c.send("loopmeloop");
    check("hard cap = 6 steps", r.debug.iterations === 6);
    check("handed off at the cap", c.handoffs.length === 1 && c.handoffs[0]?.reason === "step_cap_reached");
    check("step_cap logged", r.steps.some((s) => s.action === "step_cap"));
  }
  say("");

  say("TRANSCRIPT 12: off-topic question mid-booking -> answered, then returns to the pending question");
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("what are your current rates?");
    check("answered from knowledge", r.bot.includes("Source:"));
    check("returned to pending question", r.bot.includes("Back to your booking") && r.bot.includes("email or phone"));
    check("flow intact", c.state.flow === "booking" && c.state.fields.date === "2026-12-07");
  }
  say("");

  say("STEP LOG SAMPLE (last transcript's final reply steps):");
  // rerun a tiny conversation to print a step table
  {
    const c = convo();
    await c.send("book a Bengali phone interpreter tomorrow at 3pm");
    const r = await c.send("user@example.com");
    for (const s of r.steps) {
      say(`  step=${s.step.padEnd(22)} action=${(s.action ?? "-").padEnd(22)} tool=${(s.tool ?? "-").padEnd(20)} ok=${s.success} ${s.durationMs}ms`);
    }
  }
  say("");

  say(failures === 0 ? "ALL PASSED" : `FAILED: ${failures} check(s)`);
  const dir = path.join(process.cwd(), "docs", "agent-upgrade");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "03-phase3-acceptance.txt"), OUT.join("\n") + "\n", "utf8");
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
