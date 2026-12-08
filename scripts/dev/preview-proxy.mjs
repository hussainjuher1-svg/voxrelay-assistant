/**
 * Local stand-in for the e2b preview proxy.
 *
 * The user's browser reaches the app at https://3000-<sandbox>.e2b.app, which
 * the e2b proxy terminates and forwards to 127.0.0.1:3000 with the ORIGINAL
 * Host header and X-Forwarded-Proto: https. To debug "only in the browser"
 * bugs, Playwright must see the same picture: real production origin, real
 * Host, https on the wire, TLS terminated in front of the app.
 *
 *   node scripts/dev/preview-proxy.mjs [listenPort] [upstreamPort] [host]
 *
 * Point Chromium at it with
 *   --host-resolver-rules="MAP <host> 127.0.0.1:<listenPort>"
 * and ignoreHTTPSErrors, and the browser URL is the production origin.
 */
import https from "node:https";
import http from "node:http";
import { readFileSync } from "node:fs";
import { ensureDevCerts } from "./dev-certs.mjs";

const listen = Number(process.argv[2] ?? 3443);
const upstream = Number(process.argv[3] ?? 3000);
const host = process.argv[4] ?? process.env.PREVIEW_HOST ?? "localhost:3443";
/* The certificate is git-ignored, so on a fresh clone it is absent. Generate
 * it on first use instead of dying with ENOENT before a port is bound — that
 * is indistinguishable from "the server is down", which is how a missing local
 * file masqueraded as a broken CI runner. */
const { key: keyPath, cert: certPath } = ensureDevCerts();
const key = readFileSync(keyPath);
const cert = readFileSync(certPath);

https
  .createServer({ key, cert }, (req, res) => {
    const headers = {
      ...req.headers,
      host,
      "x-forwarded-host": host,
      "x-forwarded-proto": "https",
      "x-forwarded-for": req.socket.remoteAddress ?? "127.0.0.1",
    };
    const up = http.request(
      { host: "127.0.0.1", port: upstream, path: req.url, method: req.method, headers },
      (r) => {
        const out = { ...r.headers };
        // debugging knob: emulate a proxy that drops the CSRF cookie, which is
        // how a token can be "issued" and still never reach the browser
        if (process.env.PREVIEW_STRIP_CSRF === "1" && out["set-cookie"]) {
          const kept = [].concat(out["set-cookie"]);
          const filtered = kept.filter((c) => !String(c).includes("voxrelay_csrf"));
          if (filtered.length) out["set-cookie"] = filtered;
          else delete out["set-cookie"];
        }
        res.writeHead(r.statusCode ?? 502, out);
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
    console.log(`preview proxy https :${listen} -> http://127.0.0.1:${upstream} as host ${host}`),
  );
