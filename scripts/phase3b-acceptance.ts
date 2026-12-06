/**
 * Phase 3B acceptance: replay evals/transcripts/log-001.jsonl through the
 * dialog engine and assert, per message:
 *   - expected intent
 *   - forbidden text: "(SAMPLE)", mock wording
 *   - no identical consecutive replies
 *   - no booking text while booking is excluded (turn 6)
 *   - plus the per-fix expectations noted in the transcript
 *
 * Usage: npx tsx scripts/phase3b-acceptance.ts
 * Exit code 0 = all passed.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  runDialog,
  freshState,
  type DialogDeps,
} from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

type Turn = {
  turn: number;
  user: string;
  expected_intent: string;
  expect_source?: boolean;
  expect_no_booking?: boolean;
  expect_repeat_format?: string;
  note?: string;
};

const NOW = new Date(2026, 11, 6, 10, 0, 0);
const CID = "99999999-9999-4444-8499-999999999999";

type Result = {
  turn: number;
  user: string;
  expected_intent: string;
  intent: string;
  intent_pass: boolean;
  reply: string;
  reply_before?: string;
  intent_before?: string;
  checks: Array<{ name: string; pass: boolean; detail?: string }>;
  pass: boolean;
};

function firstLineWords(reply: string): number {
  const line = reply.split("\n")[0] ?? "";
  // dashes (—, -, –) are punctuation, not words
  return line.split(/[\s—–]+/).filter(Boolean).length;
}

async function main() {
  const turns: Turn[] = readFileSync(
    new URL("../evals/transcripts/log-001.jsonl", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Turn);

  const beforePath = "/tmp/before.jsonl";
  const beforeByTurn = new Map<
    number,
    { reply_before: string; intent_before: string }
  >();
  if (existsSync(beforePath)) {
    for (const l of readFileSync(beforePath, "utf8").trim().split("\n")) {
      const o = JSON.parse(l) as {
        turn: number;
        reply_before: string;
        intent_before: string;
      };
      beforeByTurn.set(o.turn, {
        reply_before: o.reply_before,
        intent_before: o.intent_before,
      });
    }
  }

  const deps: DialogDeps = {
    store: new MemoryBookingStore(),
    now: () => NOW,
    handoff: async () => "t-acc",
  };

  let state = freshState();
  let history: string[] = [];
  let lastReply: string | null = null;
  const results: Result[] = [];
  const lines: string[] = [];

  for (const t of turns) {
    const r = await runDialog(
      {
        text: t.user,
        historyUser: [...history, t.user],
        lastAssistant: lastReply,
        state,
        conversationId: CID,
      },
      deps,
    );
    history.push(t.user);
    state = r.state;
    const reply = r.text;
    const intent = String(r.debug.intent ?? "");
    const checks: Result["checks"] = [];

    // 1. intent
    checks.push({
      name: "intent",
      pass: intent === t.expected_intent,
      detail: `expected=${t.expected_intent} got=${intent}`,
    });

    // 2. forbidden text
    const hasSample = reply.includes("(SAMPLE)");
    checks.push({ name: "no_(SAMPLE)", pass: !hasSample });
    const hasMock = /\bmock\b/i.test(reply);
    checks.push({ name: "no_mock_wording", pass: !hasMock });

    // 3. no identical consecutive replies
    if (lastReply !== null) {
      checks.push({
        name: "no_identical_consecutive_reply",
        pass: reply !== lastReply,
      });
    }

    // 4. no booking text when the turn demands it
    if (t.expect_no_booking) {
      const m = reply.match(/\bbook\w*/i);
      checks.push({
        name: "no_booking_mention",
        pass: !m,
        detail: m ? `found "${m[0]}"` : undefined,
      });
    }

    // 5. Source line when expected
    if (t.expect_source) {
      checks.push({
        name: "has_source",
        pass: /Source: /.test(reply),
      });
    }

    // 6. repeat formats
    if (t.expect_repeat_format === "steps") {
      checks.push({
        name: "numbered_steps",
        pass: /^\d+\./m.test(reply) && /Which step is unclear\?/.test(reply),
      });
    }
    if (t.expect_repeat_format === "handoff_offer") {
      checks.push({
        name: "start_or_handoff_offer",
        pass: /Talk to a human/.test(reply) && /ticket/i.test(reply),
      });
    }

    // per-turn expectations
    if (t.expected_intent === "negation") {
      checks.push({
        name: "ack_plus_ask_instead",
        pass: /aside for now/.test(reply) && /instead\?/.test(reply),
      });
    }
    if (t.expected_intent === "complaint") {
      checks.push({
        name: "ownership_plus_fix_question",
        pass:
          /(on me|dropped the ball|call that out|missed that|my mistake|lost the thread)/i.test(
            reply,
          ) && /\?/.test(reply),
      });
    }
    if (t.expected_intent === "continuation") {
      if (t.user === "next" || t.user === "more") {
        checks.push({
          name: "continues_with_next_section",
          pass: /Source: How to Book/.test(reply),
        });
      } else {
        checks.push({
          name: "says_no_more_plus_two_options",
          pass:
            /(last part|nothing to continue)/.test(reply) &&
            /bookings/.test(reply) &&
            /interpreting profession/.test(reply),
        });
      }
    }
    if (t.expected_intent === "meta_style") {
      checks.push({
        name: "ack_le_5_words",
        pass: firstLineWords(reply) <= 5,
        detail: `words=${firstLineWords(reply)} line1=${reply.split("\n")[0]}`,
      });
      checks.push({
        name: "re_answers_previous_question",
        pass: reply.split("\n\n").slice(1).join("\n\n").length > 20,
      });
    }
    if (t.expected_intent === "help_locate" && t.turn === 25) {
      checks.push({
        name: "ui_path_or_human",
        pass: /Talk to a human/.test(reply) && /home page|chat/i.test(reply),
      });
    }
    if (t.expected_intent === "terminology_request") {
      checks.push({
        name: "not_how_to_book",
        pass:
          !/booking form|on-site, phone, or video/.test(reply) &&
          (/Source: Glossary/.test(reply) || /Which term or topic/.test(reply)),
      });
    }
    if (t.user === "ok" || t.user === "thanks") {
      checks.push({
        name: "no_formal_ack",
        pass: !/^(Understood\.|Very well\.|Thank you for)/.test(reply),
        detail: reply.split("\n")[0],
      });
    }
    if (t.user === "good night") {
      checks.push({
        name: "casual_goodnight",
        pass: /night/i.test(reply) && !reply.includes("Goodbye — take care"),
        detail: reply.split("\n")[0],
      });
    }
    if (t.user === "the interpreting profession") {
      checks.push({
        name: "profession_not_hospital",
        pass:
          /Source: Services/.test(reply) &&
          !/intake|discharge|hospital communication/i.test(reply),
      });
    }
    if (t.user === "I wanna book" || (t.user === "book" && t.turn === 36)) {
      checks.push({
        name: "booking_flow_started",
        pass: r.debug.flow === "booking",
        detail: `flow=${String(r.debug.flow)}`,
      });
    }
    if (t.user === "cancel" && t.turn === 35) {
      checks.push({
        name: "flow_aborted",
        pass: r.debug.flow !== "booking" && /stopped|Nothing was booked/i.test(reply),
        detail: `flow=${String(r.debug.flow)}`,
      });
    }

    const pass = checks.every((c) => c.pass);
    const before = beforeByTurn.get(t.turn);
    const res: Result = {
      turn: t.turn,
      user: t.user,
      expected_intent: t.expected_intent,
      intent,
      intent_pass: intent === t.expected_intent,
      reply,
      reply_before: before?.reply_before,
      intent_before: before?.intent_before,
      checks,
      pass,
    };
    results.push(res);

    const status = pass ? "PASS" : "FAIL";
    lines.push(`turn ${String(t.turn).padStart(2, "0")} [${status}] ${JSON.stringify(t.user)}`);
    lines.push(`  expected intent: ${t.expected_intent} | got: ${intent}`);
    if (before) {
      lines.push(`  intent BEFORE : ${before.intent_before}`);
      lines.push(`  reply  BEFORE : ${before.reply_before.replace(/\n/g, " ⏎ ")}`);
    }
    lines.push(`  reply  AFTER  : ${reply.replace(/\n/g, " ⏎ ")}`);
    for (const c of checks) {
      lines.push(`  ${c.pass ? "✓" : "✗"} ${c.name}${c.detail && !c.pass ? ` — ${c.detail}` : ""}`);
    }
    lines.push("");

    lastReply = reply;
  }

  const failed = results.filter((r) => !r.pass);
  const intentFailed = results.filter((r) => !r.intent_pass);
  const summary =
    `PHASE 3B ACCEPTANCE: ${results.length - failed.length}/${results.length} messages passed` +
    ` (intent: ${results.length - intentFailed.length}/${results.length})` +
    (failed.length ? ` — FAILING: ${failed.map((f) => f.turn).join(", ")}` : " — ALL PASSED");
  lines.push(summary);

  const report = lines.join("\n");
  console.log(report);
  writeFileSync(
    new URL("../docs/agent-upgrade/04-phase3b-acceptance.txt", import.meta.url),
    report + "\n",
    "utf8",
  );
  // machine-readable results too
  writeFileSync(
    "/tmp/phase3b-results.json",
    JSON.stringify(results, null, 2),
    "utf8",
  );
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
