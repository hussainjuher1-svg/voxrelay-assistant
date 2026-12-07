/**
 * R5 — run a command against a real production build.
 *
 *   tsx scripts/with-server.ts --port 3100 -- tsx scripts/e2e-http.ts
 *
 * Starts `next start` on the given port (test env, no production HTTPS gate),
 * waits for /api/health to answer, exports BASE_URL for the child command, then
 * kills the server. The child's exit code becomes this script's exit code.
 *
 * Why a real server: R5 exists because every previous "end to end" test called
 * runDialog() in process. A bug in the route, the cookie, the SSE framing or
 * the conversation lookup could not be seen by any of them.
 */
import "dotenv/config";
import { spawn, type ChildProcess } from "node:child_process";

/* this process only talks to the dev TLS proxy */
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3100;
const sep = args.indexOf("--");
const command = sep >= 0 ? args.slice(sep + 1) : [];
if (command.length === 0) {
  console.error("usage: tsx scripts/with-server.ts --port 3100 -- <command> [args...]");
  process.exit(2);
}

/* The app is HTTPS-only in production on purpose, so the test server is a
 * real https origin too: next listens on `port + 1` and the repo's dev TLS
 * proxy fronts it. Nothing is relaxed — origin check, CSRF and the Secure
 * cookie behave exactly as in production. */
const appPort = port + 1;
const base = `https://localhost:${port}`;

let server: ChildProcess | null = null;

function shutdown(code: number): never {
  if (server && server.pid) {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
  }
  process.exit(code);
}

async function waitForHealth(timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server did not become healthy at ${base} within ${timeoutMs} ms`);
}

async function main(): Promise<void> {
  server = spawn("npx", ["next", "start", "-H", "127.0.0.1", "-p", String(appPort)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      /* the startup gate insists on https origins in production; for the test
         server the only origin is this loopback port */
      APP_ORIGINS: base,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const log: string[] = [];
  server.stdout?.on("data", (b: Buffer) => log.push(b.toString()));
  server.stderr?.on("data", (b: Buffer) => log.push(b.toString()));
  server.on("exit", (code) => {
    if (code && code !== 0) {
      console.error(`[with-server] next start exited with ${code}`);
      console.error(log.join("").slice(-2000));
    }
  });

  /* TLS front: self-signed, so the child must accept it */
  const proxy = spawn(
    process.execPath,
    ["scripts/dev/https-proxy.mjs", String(port), String(appPort)],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  proxy.on("error", (e) => console.error(`[with-server] proxy: ${String(e)}`));

  try {
    await waitForHealth();
  } catch (err) {
    console.error(String(err));
    console.error(log.join("").slice(-2000));
    shutdown(1);
  }

  const child = spawn(command[0]!, command.slice(1), {
    cwd: process.cwd(),
    env: { ...process.env, BASE_URL: base, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    stdio: "inherit",
  });
  child.on("exit", (code) => shutdown(code ?? 1));
}

main().catch((err) => {
  console.error(err);
  shutdown(1);
});
