/**
 * Local HTTPS front for the production build (screenshots only).
 *
 * Production refuses every browser origin that is not listed in APP_ORIGINS,
 * and APP_ORIGINS must be https. A plain http://127.0.0.1 page therefore cannot
 * POST to the real production server — by design.
 *
 * This proxy terminates TLS with a local self-signed certificate and forwards
 * to the app, so the browser's Origin really is `https://localhost:3443`,
 * which is what APP_ORIGINS is set to. Nothing about the app's security model
 * is relaxed: the origin check, the CSRF double-submit and the Secure cookie
 * all run exactly as in production.
 *
 *   node scripts/dev/https-proxy.mjs [listenPort] [upstreamPort]
 */
import https from "node:https";
import http from "node:http";
import { readFileSync } from "node:fs";

const listen = Number(process.argv[2] ?? 3443);
const upstream = Number(process.argv[3] ?? 3000);
const key = readFileSync(new URL("./.certs/dev-key.pem", import.meta.url));
const cert = readFileSync(new URL("./.certs/dev-cert.pem", import.meta.url));

https
  .createServer({ key, cert }, (req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${upstream}` };
    const up = http.request(
      { host: "127.0.0.1", port: upstream, path: req.url, method: req.method, headers },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream error: ${e.message}`);
    });
    req.pipe(up);
  })
  .listen(listen, "0.0.0.0", () =>
    console.log(`https proxy on :${listen} -> http://127.0.0.1:${upstream}`),
  );
