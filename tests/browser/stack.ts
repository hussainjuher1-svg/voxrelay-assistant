/**
 * CSRF-1 — the stack the browser tests drive.
 *
 * Two processes, exactly as in the preview the user actually uses:
 *
 *   Chromium ──https──▶ proxy (TLS, Host + X-Forwarded-* rewritten)
 *                          └──http──▶ next start (production build)
 *
 * The proxy matters: the app only believes an Origin that is in APP_ORIGINS, and
 * a plain http page cannot POST to it by design. Going through TLS with the real
 * Host header keeps the origin check, the Cookie flags and the CSRF signature on
 * the same path they take in production.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export const APP_PORT = Number(process.env.BROWSER_APP_PORT ?? 3100);
export const PROXY_PORT = Number(process.env.BROWSER_PROXY_PORT ?? 3555);
export const ORIGIN = `https://localhost:${PROXY_PORT}`;
/** the second proxy the cookie-stripped scenario listens on */
export const ALT_ORIGIN = "https://localhost:3556";
export const ALL_ORIGINS = `${ORIGIN},${ALT_ORIGIN}`;

type Stack = { app: ChildProcess | null; proxy: ChildProcess | null; log: string };

const state: Stack = { app: null, proxy: null, log: "" };

function kill(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    try {
      process.kill(-(child.pid ?? 0), "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
    setTimeout(() => {
      try {
        process.kill(-(child.pid ?? 0), "SIGKILL");
      } catch {
        /* already gone */
      }
      resolve();
    }, 4000);
  });
}

async function waitFor(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${url} did not come up\n${state.log.slice(-1500)}`);
}

export async function startApp(secret: string): Promise<void> {
  await stopApp();
  state.app = spawn(
    "node",
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(APP_PORT)],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "production",
        APP_ORIGINS: ALL_ORIGINS,
        CSRF_SECRET: secret,
        NOTIFY_WEBHOOK_URL: "",
        NOTIFY_WEBHOOK_SECRET: "",
        SMTP_HOST: "",
        NOTIFY_EMAIL_FROM: "",
        NOTIFY_EMAIL_TO: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  state.app.stdout?.on("data", (d) => {
    state.log += String(d);
  });
  state.app.stderr?.on("data", (d) => {
    state.log += String(d);
  });
  await waitFor(`http://127.0.0.1:${APP_PORT}/api/health`);
}

export async function stopApp(): Promise<void> {
  await kill(state.app);
  state.app = null;
}

export async function startProxy(options: { port?: number; stripCsrf?: boolean } = {}): Promise<void> {
  if (state.proxy && !options.port) return;
  await kill(state.proxy);
  state.proxy = null;
  const port = options.port ?? PROXY_PORT;
  state.proxy = spawn(
    "node",
    ["scripts/dev/preview-proxy.mjs", String(port), String(APP_PORT), `localhost:${port}`],
    {
      cwd: process.cwd(),
      env: { ...process.env, PREVIEW_STRIP_CSRF: options.stripCsrf ? "1" : "" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  state.proxy.stdout?.on("data", (d) => {
    state.log += String(d);
  });
  state.proxy.stderr?.on("data", (d) => {
    state.log += String(d);
  });
  await new Promise((r) => setTimeout(r, 600));
  /* The proxy is the only way to the app in these tests, so a proxy that died
   * must fail HERE with its own output. Without this the suite carried on and
   * every test failed with ERR_CONNECTION_REFUSED at the page.goto, which reads
   * as "the server is down" and hides the actual reason (a missing local TLS
   * certificate, a busy port, a bad upstream). */
  if (state.proxy.exitCode !== null) {
    throw new Error(
      `the preview proxy on :${port} exited with code ${state.proxy.exitCode}\n${state.log.slice(-2000)}`,
    );
  }
}

/**
 * A second proxy on its own port that drops `Set-Cookie: voxrelay_csrf` on the
 * way back. That is the CSRF-1 environment in one process: the document loads,
 * the token is issued, and the browser never receives it.
 */
export async function startStripProxy(port: number): Promise<ChildProcess> {
  const child = spawn(
    "node",
    ["scripts/dev/preview-proxy.mjs", String(port), String(APP_PORT), `localhost:${port}`],
    {
      cwd: process.cwd(),
      env: { ...process.env, PREVIEW_STRIP_CSRF: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  child.stderr?.on("data", (d) => {
    state.log += String(d);
  });
  await new Promise((r) => setTimeout(r, 600));
  return child;
}

export async function stopStack(): Promise<void> {
  await kill(state.proxy);
  state.proxy = null;
  await stopApp();
}

export function certPaths(): { key: string; cert: string } {
  return {
    key: path.join(process.cwd(), "scripts/dev/.certs/dev-key.pem"),
    cert: path.join(process.cwd(), "scripts/dev/.certs/dev-cert.pem"),
  };
}
