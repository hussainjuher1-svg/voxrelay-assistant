import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

const globalForDb = globalThis as unknown as {
  dbClient?: ReturnType<typeof postgres>;
  db?: ReturnType<typeof drizzle<typeof schema>>;
};

function createClient() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set");
  }
  /* DB_DISABLE_PREPARE exists for connection multiplexers — PGlite's socket
   * server here, PgBouncer in transaction mode in a real deployment.
   *
   * Those proxies hand a server-side prepared statement to whichever backend is
   * free next, so a statement prepared by one connection can be rebound by
   * another with a different parameter count. The wire error is
   * `bind message supplies N parameters, but prepared statement requires M`,
   * and it appears only under CONCURRENCY — a single-client test passes, which
   * is exactly what makes it hard to find. postgres.js names its statements and
   * reuses them; with prepare off it sends unnamed ones per query instead, which
   * is the documented fix for every such proxy.
   *
   * Off by default: a direct connection to Postgres should keep prepared
   * statements, which are faster on hot paths. */
  const disablePrepare = /^(1|true|yes)$/i.test(process.env.DB_DISABLE_PREPARE ?? "");
  /* PGlite is a SINGLE-connection database. pglite-socket multiplexes several
   * clients onto it, and that multiplexer does not keep the extended query
   * protocol straight when two clients interleave: the second client's bind gets
   * matched against the first client's statement, and the server answers
   * `bind message supplies 2 parameters, but prepared statement requires 1`.
   *
   * A pool of 1 removes the interleaving rather than trying to survive it. The
   * queries then queue inside postgres.js, which is what a single-connection
   * backend implies anyway: slower under load, correct always. Measured: 6
   * concurrent sessions produced 4 distinct conversation ids with max=10 and 6
   * with max=1. */
  const singleConnection = /^(1|true|yes)$/i.test(process.env.DB_SINGLE_CONNECTION ?? "");
  return postgres(url, {
    max: singleConnection ? 1 : 10,
    connect_timeout: 10,
    idle_timeout: 20,
    ...(disablePrepare ? { prepare: false } : {}),
  });
}

/** Drizzle database client — singleton across dev HMR reloads. */
export function getDb() {
  if (!globalForDb.dbClient) {
    globalForDb.dbClient = createClient();
    globalForDb.db = drizzle(globalForDb.dbClient, { schema });
  }
  return globalForDb.db!;
}

/** Raw SQL client (used by health checks and admin tooling). */
export function getSql() {
  if (!globalForDb.dbClient) {
    globalForDb.dbClient = createClient();
    globalForDb.db = drizzle(globalForDb.dbClient, { schema });
  }
  return globalForDb.dbClient!;
}

/** Phase 6: close the pool (scripts, retention job, tests). */
export async function closeDb(): Promise<void> {
  if (globalForDb.dbClient) {
    await globalForDb.dbClient.end({ timeout: 5 });
    globalForDb.dbClient = undefined;
    globalForDb.db = undefined;
  }
}

export { schema };
