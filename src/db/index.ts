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
  return postgres(url, {
    max: 10,
    connect_timeout: 10,
    idle_timeout: 20,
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

export { schema };
