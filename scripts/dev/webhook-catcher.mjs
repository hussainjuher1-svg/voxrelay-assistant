/**
 * Local test double for NOTIFY_WEBHOOK_URL (development only).
 *
 *   node scripts/dev/webhook-catcher.mjs 4111
 *
 * Prints every payload it receives and answers 200. Nothing in the app knows
 * about this file — it exists so the outbox can be proven end to end without a
 * real mailbox.
 */
import http from "node:http";

const port = Number(process.argv[2] ?? 4111);
http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          method: req.method,
          path: req.url,
          signature: req.headers["x-voxrelay-signature"] ?? null,
          body: (() => {
            try {
              return JSON.parse(body);
            } catch {
              return body;
            }
          })(),
        }),
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`webhook catcher on :${port}`));
