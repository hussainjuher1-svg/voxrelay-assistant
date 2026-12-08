#!/usr/bin/env node
/**
 * A real PostgreSQL server on 127.0.0.1:5432, for sandboxes with no Postgres.
 *
 * `npm run db:migrate`, `npm run db:seed`, the app and every DB-backed test
 * speak the Postgres wire protocol to DATABASE_URL. They do not care which
 * binary answers. PGlite is PostgreSQL 16 compiled to WebAssembly — the same
 * parser, the same planner, the same `CREATE EXTENSION vector`, the same HNSW
 * and GIN index types — and `PGLiteSocketServer` puts the wire protocol in
 * front of it. So the option that needs no sudo and no network access is also
 * the option that runs the actual queries the schema depends on.
 *
 * What this is NOT: a production server. PGlite is single-connection with a
 * multiplexer in front, so it serialises work that real Postgres would run in
 * parallel. It is for `next dev`, the test suite, and a UI preview. If a
 * request deadlocks under load, that is the multiplexer, not the schema.
 *
 * Usage:
 *   node scripts/dev/pglite-server.mjs          # serve on :5432
 *   node scripts/dev/pglite-server.mjs --reset  # wipe the data dir first
 *
 * The data dir is .pglite/ (gitignored). Stop it before starting a real
 * Postgres on the same port; the port bind will fail loudly if you forget.
 */
import { existsSync, rmSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const DATA_DIR = process.env.PGLITE_DIR ?? ".pglite";
const PORT = Number(process.env.PGLITE_PORT ?? 5432);
const HOST = process.env.PGLITE_HOST ?? "127.0.0.1";
/* pglite-socket defaults this to 1, which means "no concurrency" — the second
 * client to connect gets queued, and under a parallel vitest run that surfaces
 * as ECONNRESET rather than as slowness. PGlite serialises the actual work
 * anyway; this just lets the clients be attached while they wait. */
const MAX_CONNECTIONS = Number(process.env.PGLITE_MAX_CONNECTIONS ?? 10);

if (process.argv.includes("--reset") && existsSync(DATA_DIR)) {
  rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(`[pglite] reset ${DATA_DIR}`);
}

const db = await PGlite.create({
  dataDir: DATA_DIR,
  extensions: { vector, pgcrypto, uuid_ossp, pg_trgm, unaccent },
  /* the schema's own defaults (now(), gen_random_uuid() via pgcrypto) need a
   * timezone; unset UTC makes date arithmetic in tests depend on the host */
  timeZone: "UTC",
});

/* pgcrypto is not loaded by default in PGlite, but the migration assumes it
 * (gen_random_uuid). It is registered above; this loop is what actually creates
 * it. If one is genuinely missing, the migration itself will say so, loudly,
 * which is the right failure mode — a silent fallback would hide a real gap. */
for (const ext of ["vector", "pgcrypto", "uuid-ossp", "pg_trgm", "unaccent"]) {
  try {
    await db.exec(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
  } catch (err) {
    console.warn(`[pglite] extension ${ext}: ${err.message.split("\n")[0]}`);
  }
}

const server = new PGLiteSocketServer({
  db,
  port: PORT,
  host: HOST,
  maxConnections: MAX_CONNECTIONS,
});
await server.start();
console.log(`[pglite] PostgreSQL (WebAssembly) listening on ${HOST}:${PORT}`);
console.log(`[pglite] DATABASE_URL=postgres://postgres:postgres@${HOST}:${PORT}/voxrelay`);

const stop = async () => {
  console.log("\n[pglite] stopping");
  try {
    await server.stop();
  } finally {
    await db.close();
  }
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
