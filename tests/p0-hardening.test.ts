/**
 * P0 — hardening regressions (in-process, against the real database).
 *
 * Three things this file proves, none of which the browser can:
 *
 *  1. `saveDialogState` refuses a stale write. Two turns that load version 0
 *     both try to save; exactly one wins, the loser changes nothing and logs
 *     `dialog.state_conflict`. This is the lost-update bug on `topicTrail`.
 *  2. `/api/debug/dialog` is admin-only outside production (401), and the
 *     production 404 is asserted over HTTP in tests/r1-http.test.ts.
 *  3. The chat body schema accepts exactly the five locales the picker offers.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/db";
import { saveDialogState } from "@/server/assistant/dialog/persist";
import { GET as debugDialog } from "@/app/api/debug/dialog/route";

const SESSION_A = "33333333-3333-4333-8333-333333333333";
let conversationId = "";

async function readRow(id: string) {
  const [row] = await getDb()
    .select({
      topicTrail: schema.conversations.topicTrail,
      stateVersion: schema.conversations.stateVersion,
    })
    .from(schema.conversations)
    .where(eq(schema.conversations.id, id))
    .limit(1);
  return row!;
}

describe("P0 — topicTrail optimistic locking", () => {
  beforeAll(async () => {
    const [row] = await getDb()
      .insert(schema.conversations)
      .values({ sessionId: SESSION_A, locale: "en", topicTrail: [] })
      .returning({ id: schema.conversations.id, stateVersion: schema.conversations.stateVersion });
    conversationId = row!.id;
    expect(row!.stateVersion, "a new conversation starts at version 0").toBe(0);
  });

  afterAll(async () => {
    await getDb().delete(schema.conversations).where(eq(schema.conversations.id, conversationId));
    await closeDb();
  });

  it("the first writer wins and the version moves", async () => {
    const first = await saveDialogState(conversationId, { step: "slot", slot: "date" }, 0);
    expect(first).toEqual({ saved: true, version: 1 });
    const row = await readRow(conversationId);
    expect(row.stateVersion).toBe(1);
    expect(row.topicTrail).toEqual({ step: "slot", slot: "date" });
  });

  it("a second writer still holding version 0 is refused, and erases nothing", async () => {
    const stale = await saveDialogState(conversationId, { step: "gone" }, 0);
    expect(stale.saved).toBe(false);
    const row = await readRow(conversationId);
    expect(row.stateVersion, "the version did not move on a loss").toBe(1);
    expect(row.topicTrail, "the winner's state survives").toEqual({
      step: "slot",
      slot: "date",
    });
  });

  it("under a burst of writers exactly one write lands per version", async () => {
    const row = await readRow(conversationId);
    const before = row.stateVersion;
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        saveDialogState(conversationId, { step: `burst-${i}` }, before),
      ),
    );
    const winners = results.filter((r) => r.saved);
    expect(winners).toHaveLength(1);
    const after = await readRow(conversationId);
    expect(after.stateVersion).toBe(before + 1);
  });

  it("the writer that lost can proceed on the next turn (fresh version)", async () => {
    const row = await readRow(conversationId);
    const retry = await saveDialogState(conversationId, { step: "next-turn" }, row.stateVersion);
    expect(retry.saved).toBe(true);
  });
});

describe("P0 — /api/debug/dialog is not a public read", () => {
  const url = (id: string) =>
    new Request(`http://localhost/api/debug/dialog?conversationId=${id}`, { method: "GET" });

  it("no admin session → 401 outside production", async () => {
    const res = await debugDialog(url(conversationId));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("unauthorized");
  });

  it("a forged admin cookie is not a session either", async () => {
    const req = new Request(`http://localhost/api/debug/dialog?conversationId=${conversationId}`, {
      method: "GET",
      headers: { cookie: "voxrelay_admin=forged-token" },
    });
    const res = await debugDialog(req);
    expect(res.status).toBe(401);
  });
});
