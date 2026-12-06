// Simulates a preview proxy that forwards to the app but rewrites Host.
import http from "node:http";
http
  .createServer((req, res) => {
    const upstream = http.request(
      { host: "127.0.0.1", port: 3000, path: req.url, method: req.method,
        headers: { ...req.headers, host: "127.0.0.1:3000" } },
      (up) => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res); },
    );
    upstream.on("error", (e) => { res.writeHead(502); res.end(String(e)); });
    req.pipe(upstream);
  })
  .listen(4000, "0.0.0.0", () => console.log("rewrite proxy on :4000"));
