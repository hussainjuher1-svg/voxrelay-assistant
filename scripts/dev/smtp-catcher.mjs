/**
 * Local SMTP test double (development only).
 *
 *   node scripts/dev/smtp-catcher.mjs 2525
 *
 * Implements just enough of RFC 5321 for nodemailer to deliver a message
 * (EHLO / MAIL / RCPT / DATA / QUIT) and prints the envelope + body. No TLS,
 * no auth, loopback only.
 */
import net from "node:net";

const port = Number(process.argv[2] ?? 2525);

net
  .createServer((socket) => {
    let inData = false;
    let data = "";
    let envelope = { from: null, to: [] };
    socket.write("220 smtp-catcher ESMTP\r\n");
    socket.on("data", (chunk) => {
      const text = chunk.toString();
      if (inData) {
        data += text;
        if (data.includes("\r\n.\r\n")) {
          const message = data.slice(0, data.indexOf("\r\n.\r\n"));
          console.log(
            JSON.stringify({
              at: new Date().toISOString(),
              from: envelope.from,
              to: envelope.to,
              subject: message.match(/^Subject: (.*)$/m)?.[1] ?? null,
              text: message.split(/\r?\n\r?\n/).slice(1).join("\n\n").trim().slice(0, 1200),
            }),
          );
          inData = false;
          data = "";
          envelope = { from: null, to: [] };
          socket.write("250 2.0.0 queued\r\n");
        }
        return;
      }
      for (const raw of text.split("\r\n").filter(Boolean)) {
        const line = raw.trim();
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO" || cmd === "HELO") {
          socket.write("250-smtp-catcher\r\n250-8BITMIME\r\n250 SIZE 10485760\r\n");
        } else if (cmd === "MAIL") {
          envelope.from = line.match(/<(.*)>/)?.[1] ?? line;
          socket.write("250 2.1.0 ok\r\n");
        } else if (cmd === "RCPT") {
          envelope.to.push(line.match(/<(.*)>/)?.[1] ?? line);
          socket.write("250 2.1.5 ok\r\n");
        } else if (cmd === "DATA") {
          inData = true;
          socket.write("354 go ahead\r\n");
        } else if (cmd === "QUIT") {
          socket.write("221 bye\r\n");
          socket.end();
        } else if (cmd === "RSET" || cmd === "NOOP") {
          socket.write("250 ok\r\n");
        } else {
          socket.write("250 ok\r\n");
        }
      }
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`smtp catcher on :${port}`));
