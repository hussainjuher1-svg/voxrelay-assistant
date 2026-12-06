/**
 * Phase 6: export the review queue so it can become intents, knowledge or eval
 * cases.
 *
 *   npm run review:export                        # both, into evals/review/
 *   npm run review:export -- --type=unknown
 *   npm run review:export -- --type=thumbsdown --limit=100
 *
 * Writes evals/review/thumbsdown-<date>.jsonl and/or unknown-<date>.jsonl.
 * Each row already has the shape of an eval case suggestion:
 *
 *   { user, intent, reply, stepLog, transcript }
 *
 * See docs/agent-upgrade/how-to-teach.md for what to do with them.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { desc, eq, inArray } from "drizzle-orm";
import { getDb, closeDb, schema } from "../src/db";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1]! : fallback;
}

async function fetchRows(type: "thumbsdown" | "unknown", limit: number) {
  const db = getDb();
  const rows = await db
    .select()
    .from(schema.feedback)
    .where(type === "unknown" ? eq(schema.feedback.kind, "unknown") : eq(schema.feedback.rating, -1))
    .orderBy(desc(schema.feedback.createdAt))
    .limit(limit);
  if (rows.length === 0) return [];

  const conversationIds = [
    ...new Set(rows.map((r) => r.conversationId).filter((x): x is string => Boolean(x))),
  ];
  const byConversation = new Map<string, Array<{ role: string; content: string }>>();
  if (conversationIds.length > 0) {
    const messages = await db
      .select({
        conversationId: schema.messages.conversationId,
        role: schema.messages.role,
        content: schema.messages.content,
      })
      .from(schema.messages)
      .where(inArray(schema.messages.conversationId, conversationIds))
      .orderBy(schema.messages.createdAt);
    for (const m of messages) {
      const list = byConversation.get(m.conversationId) ?? [];
      list.push({ role: m.role, content: m.content });
      byConversation.set(m.conversationId, list);
    }
  }

  return rows.map((r) => {
    const transcript = r.conversationId ? (byConversation.get(r.conversationId) ?? []) : [];
    const lastUser = [...transcript].reverse().find((m) => m.role === "user")?.content ?? null;
    const lastAssistant =
      [...transcript].reverse().find((m) => m.role === "assistant")?.content ?? null;
    return {
      id: r.id,
      kind: r.kind,
      createdAt: r.createdAt.toISOString(),
      rating: r.rating,
      comment: r.comment,
      intent: r.intent,
      user: r.userTextRedacted ?? lastUser,
      reply: lastAssistant,
      stepLog: r.stepLog,
      conversationId: r.conversationId,
      transcript,
      /** suggested eval turn, once the behaviour is fixed */
      eval_suggestion: {
        user: r.userTextRedacted ?? lastUser,
        expect: { intent: "<the intent this should be>", contains: ["<what it must say>"] },
      },
    };
  });
}

async function main() {
  const type = arg("type", "all") as "all" | "thumbsdown" | "unknown";
  const limit = Number(arg("limit", "500"));
  if (!["all", "thumbsdown", "unknown"].includes(type)) {
    throw new Error("--type must be all, thumbsdown or unknown");
  }
  const dir = path.join(process.cwd(), "evals", "review");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);

  for (const kind of type === "all" ? (["thumbsdown", "unknown"] as const) : ([type] as const)) {
    const rows = await fetchRows(kind, limit);
    const file = path.join(dir, `${kind}-${stamp}.jsonl`);
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
    console.log(`${kind}: ${rows.length} row(s) → ${path.relative(process.cwd(), file)}`);
  }
  await closeDb();
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
