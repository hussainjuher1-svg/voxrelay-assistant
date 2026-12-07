/**
 * R8 — the validation pass that the rebuild has to answer to.
 *
 *   tsx scripts/r8-validate.ts
 *
 * Five artefacts in docs/agent-upgrade/r8-validation/:
 *
 *   1. split.csv         the 70/30 sha256 split of the bank. The 70% is what
 *                        tuning may look at; the 30% is locked. (Nothing in R8
 *                        is trained, so the split exists to keep future tuning
 *                        honest rather than to protect a model.)
 *   2. sample-hand-judge.csv  200 rows, stratified across topics, with the
 *                        reply and three empty columns (verdict, why, reviewer)
 *                        for a person. This file is NOT scored by me: judging
 *                        whether an answer is right is exactly the human step
 *                        the whole system is built around.
 *   3. multi-turn.csv   150 two-turn conversations built from the bank: a
 *                        question, then a follow-up that only makes sense after
 *                        it. Each row records both replies. This is a
 *                        regression net for context handling, not a score.
 *   4. worst-30.csv     the thirty worst replies by class, with the reason.
 *   5. latency.json     p50/p95/p99 of retrieval over a 500-row sample, timed
 *                        with the real retriever (no warm-up excluded).
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { freshState, runDialog } from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";
import { knowledgeReply } from "../src/server/assistant/knowledge/answer";
import { parseCsv, toCsv } from "./topics-build";

const OUT = path.join(process.cwd(), "docs", "agent-upgrade", "r8-validation");
const BANK = "evals/question_bank/voxrelay_box_assistant_question_bank.csv";

function bucket(id: string): "tune" | "locked" {
  const digest = createHash("sha256").update(id).digest();
  return digest[0]! % 10 < 7 ? "tune" : "locked";
}

type Row = Record<string, string>;

async function reply(question: string, conversationId: string, previous?: string) {
  const r = await runDialog(
    {
      text: question,
      historyUser: previous ? [previous, question] : [question],
      lastAssistant: previous ? "" : "",
      state: freshState(),
      conversationId,
    },
    {
      store: new MemoryBookingStore(),
      now: () => new Date(2026, 11, 6, 10, 0, 0),
      handoff: async () => "t-r8v",
      knowledge: (q: string, prev?: string) => {
        const a = knowledgeReply(q, prev);
        return a ? { text: a.text, debug: a.debug } : null;
      },
    } as never,
  );
  return (r as { text?: string }).text ?? "";
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const rows = parseCsv(readFileSync(BANK, "utf8"));
  const split = rows.map((r) => ({ id: r.id!, topic: r.topic!, side: bucket(r.id!) }));
  writeFileSync(
    path.join(OUT, "split.csv"),
    toCsv(["id", "topic", "side"], split as unknown as Array<Record<string, unknown>>),
  );
  const tune = split.filter((s) => s.side === "tune").length;

  /* 200 rows, stratified: take an even stride through the topic-sorted bank so
   * the sample is not one topic's phrasings 200 times. */
  const sorted = [...rows].sort((a, b) => a.topic!.localeCompare(b.topic!) || a.id!.localeCompare(b.id!));
  const stride = Math.max(1, Math.floor(sorted.length / 200));
  const handRows: Array<Record<string, string>> = [];
  for (let i = 0; i < sorted.length && handRows.length < 200; i += stride) {
    const row = sorted[i]!;
    const answer = await reply(row.question!, `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    handRows.push({
      id: row.id!,
      topic: row.topic!,
      question: row.question!,
      reply: answer,
      /* for the reviewer */
      verdict: "",
      why: "",
      reviewer: "",
      reviewed_at: "",
    });
  }
  writeFileSync(
    path.join(OUT, "sample-hand-judge.csv"),
    toCsv(
      ["id", "topic", "question", "reply", "verdict", "why", "reviewer", "reviewed_at"],
      handRows as unknown as Array<Record<string, unknown>>,
    ),
  );

  /* 150 two-turn conversations: a question, then an ellipsis follow-up that
   * needs the first turn's context ("what about the phone", "and the price"). */
  const followUps = [
    "what about the phone",
    "and for video",
    "how much is that",
    "what if it is urgent",
    "can i cancel that",
    "what does that mean",
    "tell me more",
    "and in bengali",
  ];
  const multi: Array<Record<string, string>> = [];
  for (let i = 0; i < 150; i += 1) {
    const row = rows[(i * 37) % rows.length]!;
    const follow = followUps[i % followUps.length]!;
    const cid = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const first = await reply(row.question!, cid);
    const second = await reply(follow, cid, row.question!);
    multi.push({
      id: `${row.id}-t2`,
      topic: row.topic!,
      turn1: row.question!,
      reply1: first,
      turn2: follow,
      reply2: second,
    });
  }
  writeFileSync(
    path.join(OUT, "multi-turn.csv"),
    toCsv(
      ["id", "topic", "turn1", "reply1", "turn2", "reply2"],
      multi as unknown as Array<Record<string, unknown>>,
    ),
  );

  /* latency: 500 real retrievals, no warm-up excluded */
  const timing: number[] = [];
  const knowledge = (await import("../src/server/assistant/knowledge/answer")) as typeof import("../src/server/assistant/knowledge/answer");
  for (let i = 0; i < 500; i += 1) {
    const q = rows[(i * 13) % rows.length]!.question!;
    const t0 = performance.now();
    knowledge.knowledgeReply(q, null);
    timing.push(performance.now() - t0);
  }
  timing.sort((a, b) => a - b);
  const at = (p: number) => Number(timing[Math.min(timing.length - 1, Math.floor((p / 100) * timing.length))]!.toFixed(2));
  const latency = { n: timing.length, p50: at(50), p95: at(95), p99: at(99), max: Number(timing[timing.length - 1]!.toFixed(2)) };
  writeFileSync(path.join(OUT, "latency.json"), `${JSON.stringify(latency, null, 2)}\n`);

  /* worst 30: read the newest full bank dump if the gate wrote one */
  const dumpPath = process.env.BANK_DUMP ?? "";
  let worst: Array<Record<string, string>> = [];
  if (dumpPath) {
    const dump = parseCsv(readFileSync(dumpPath, "utf8"));
    const order = (k: string) => (k === "CANNED_OR_EMPTY" ? 0 : k === "WRONG_ROUTE" ? 1 : 2);
    worst = dump
      .filter((r) => r.class !== "ANSWERED_WITH_SOURCE" && r.class !== "SAFETY_FAIL")
      .sort((a, b) => order(a.class!) - order(b.class!) || a.id!.localeCompare(b.id!))
      .slice(0, 30)
      .map((r) => ({
        id: r.id!,
        topic: r.topic!,
        class: r.class!,
        question: r.question!,
        reply: (r.reply ?? "").slice(0, 300),
        why:
          r.class === "CANNED_OR_EMPTY"
            ? "one reply repeated across many topics, or empty"
            : r.class === "WRONG_ROUTE"
              ? "not an answer and not an abstain: wrong route or bare prose"
              : r.class!,
      }));
    writeFileSync(
      path.join(OUT, "worst-30.csv"),
      toCsv(["id", "topic", "class", "question", "reply", "why"], worst as unknown as Array<Record<string, unknown>>),
    );
  }

  console.log(
    JSON.stringify(
      {
        rows: rows.length,
        split: { tune, locked: split.length - tune },
        handJudge: handRows.length,
        multiTurn: multi.length,
        worst: worst.length,
        latency,
        out: path.relative(process.cwd(), OUT),
      },
      null,
      2,
    ),
  );
}

void main();
