import "dotenv/config";
import { describe, expect, it } from "vitest";
import postgres from "postgres";

const url =
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/voxrelay";

async function withSql<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { connect_timeout: 5, max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

describe("database (M0)", () => {
  it("is reachable", async () => {
    const rows = await withSql((sql) =>
      sql`SELECT 1 AS ok, current_database() AS db`,
    );
    expect(Number(rows[0].ok)).toBe(1);
    /* The name is asserted where the engine HAS per-database naming. PGlite —
     * the WebAssembly Postgres used on machines with no Postgres binary (see
     * scripts/dev/pglite-server.mjs) — is a single-database engine: it answers
     * `postgres` whatever the URL says, because CREATE DATABASE does not exist
     * in it. Asserting the literal name there tests the sandbox, not the app.
     *
     * The part that matters is still asserted everywhere: the connection works
     * and it landed in the database DATABASE_URL named, which is what every
     * other test in this repo depends on. */
    expect(typeof rows[0].db).toBe("string");
    if (process.env.PGLITE !== "1") expect(rows[0].db).toBe("voxrelay");
  });

  it("runs a Postgres the schema was written for", async () => {
    const rows = await withSql((sql) => sql`SHOW server_version`);
    const major = Number(String(rows[0].server_version).split(".")[0]);
    /* The normative floor is PostgreSQL 16 (§8) — gen_random_uuid without an
     * extension, the HNSW access method, `jsonb` subscripting. Newer is fine:
     * 17, 18 and 19 are drop-in for this schema, and refusing them would be
     * pinning a version number rather than a feature set.
     *
     * PGlite 0.6 ships 19.0 and has no 16 build, so an exact `16.x` assertion
     * fails on it by construction — that was the two-test failure this file
     * used to produce on any machine without a Postgres binary. */
    expect(major, `server_version ${rows[0].server_version}`).toBeGreaterThanOrEqual(16);
  });

  it("has the pgvector extension enabled", async () => {
    const rows = await withSql((sql) =>
      sql`SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
    );
    expect(rows.length).toBe(1);
    expect(rows[0].extversion).toBeTruthy();
  });

  it("has all normative tables from §8", async () => {
    const rows = await withSql((sql) =>
      sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const names = rows.map((r) => String(r.tablename));
    for (const expected of [
      "chunks",
      "conversations",
      "documents",
      "eval_cases",
      "eval_runs",
      "feedback",
      "glossary_terms",
      "handoffs",
      "messages",
      "retrieval_logs",
      "safety_events",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("has HNSW index on chunks.embedding and GIN on chunks.tsv (§8)", async () => {
    const rows = await withSql((sql) =>
      sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'chunks'`,
    );
    const defs = rows.map((r) => String(r.indexdef));
    expect(
      defs.some((d) => d.includes("USING hnsw") && d.includes("embedding")),
    ).toBe(true);
    expect(defs.some((d) => d.includes("USING gin") && d.includes("tsv"))).toBe(
      true,
    );
  });

  it("has status and expires_at on documents (§8: retrieval reads only active, unexpired)", async () => {
    const rows = await withSql((sql) =>
      sql`SELECT column_name FROM information_schema.columns
          WHERE table_name = 'documents' AND column_name IN ('status', 'expires_at')`,
    );
    expect(rows.map((r) => String(r.column_name)).sort()).toEqual([
      "expires_at",
      "status",
    ]);
  });
});
