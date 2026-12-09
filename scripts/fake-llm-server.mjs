#!/usr/bin/env node
/**
 * FAKE OpenAI-compatible server — TEST ONLY. Never used in production.
 * Lets us verify the real adapter's HTTP/SSE/retry/auth plumbing without
 * a paid key. It is NOT a model: replies are canned per intent.
 *
 *   node scripts/fake-llm-server.mjs [port]
 *   expects Authorization: Bearer sk-test-123  (or FAKELLM_KEY env)
 */
import http from "node:http";

const PORT = Number(process.argv[2] ?? process.env.FAKELLM_PORT ?? 8787);
const EXPECTED_KEY = process.env.FAKELLM_KEY ?? "sk-test-123";

/**
 * BOUNDED-RAG MODE. When the user turn carries a `SOURCES (n)` block, this
 * fake behaves like a *well-behaved* grounded model: it answers from the first
 * source and cites its label. That is what makes the synthesis path testable
 * through the real HTTP adapter without a paid key — the test asserts the
 * citation came back intact, not that a model is clever.
 *
 * A question containing "UNGROUNDED" deliberately answers WITHOUT a citation,
 * so the test can prove an uncited answer is discarded rather than served.
 */
function groundedReply(userContent) {
  const labels = [...userContent.matchAll(/^Label:\s*(.+)$/gm)].map((m) => m[1].trim());
  if (labels.length === 0) return null;
  if (/UNGROUNDED/i.test(userContent)) {
    return "Here is a confident answer with no citation at all.";
  }
  return (
    "Here is what the approved material says, in order:\n\n" +
    "1. The question is answered from the retrieved passage.\n" +
    "2. Nothing outside it is asserted.\n\n" +
    `Source: ${labels[0]}`
  );
}

function replyFor(messages) {
  const last = [...messages].reverse().find((m) => m.role === "user");
  const t = String(last?.content ?? "").toLowerCase();
  const grounded = groundedReply(String(last?.content ?? ""));
  if (grounded) return grounded;
  if (t.includes("how are you"))
    return "I'm doing well, thanks for asking! What can I help you with today?";
  if (t.includes("your name") || t.includes("who are you"))
    return "I'm the VoxRelay Assistant, here to help with bookings and interpreting questions. What do you need?";
  if (t.includes("good night"))
    return "Good night! Sleep well — I'll be here when you need help tomorrow.";
  if (t.includes("bro") || t.includes("what'up") || t.includes("whats up") || t.includes("what's up"))
    return "Hey! Not much on my end — what's on your mind?";
  if (t.includes("dumb") || t.includes("you are") && t.includes("bad"))
    return "Fair enough — sorry I missed the mark. Tell me what you need and I'll take another run at it, or I can hand you to a human.";
  return `You said: "${String(last?.content ?? "").slice(0, 80)}". Here is a thoughtful reply from the fake test model.`;
}

function sseChunk(delta, usage) {
  const payload = { choices: [{ delta }] };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * FAILOVER CONTROL.
 *
 * `/chat/completions` on a path starting with `/fail429` answers 429 forever, so
 * a test can drive "the primary is rate limited, the fallback answers". The
 * whole routing decision is in the URL, which means one process can BE two
 * providers: point GEMINI_BASE_URL at .../fail429 and GROQ_BASE_URL at the plain
 * root, and the chain has a genuinely failing primary and a genuinely working
 * fallback without any mocking of fetch.
 */
const server = http.createServer((req, res) => {
  /* --- /audio/transcriptions: the Whisper stand-in ------------------------ */
  if (req.method === "POST" && req.url.endsWith("/audio/transcriptions")) {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${EXPECTED_KEY}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      /* The real endpoint receives multipart audio. We do not decode it: the
       * test's job is to prove the route forwards a recording and returns text,
       * not that whisper works. What IS checked is that a body arrived at all. */
      if (body.length < 10) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "empty audio" } }));
        return;
      }
      console.log(`[fake-llm] 200 /audio/transcriptions bytes=${body.length}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ text: "the patient reports chest pain since tuesday", language: "en", duration: 2.5 }),
      );
    });
    return;
  }

  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }

  /* --- the always-429 provider, for failover tests ----------------------- */
  if (req.url.startsWith("/fail429")) {
    console.log("[fake-llm] 429 (forced, failover test)");
    res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
    res.end(JSON.stringify({ error: { message: "Rate limit reached" } }));
    return;
  }
  const auth = req.headers.authorization ?? "";
  if (auth !== `Bearer ${EXPECTED_KEY}`) {
    console.log(`[fake-llm] 401 for auth="${auth.slice(0, 24)}..."`);
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad json" } }));
      return;
    }
    const messages = parsed.messages ?? [];
    const reply = replyFor(messages);
    console.log(
      `[fake-llm] 200 model=${parsed.model} stream=${Boolean(parsed.stream)} messages=${messages.length} last="${String(
        messages[messages.length - 1]?.content ?? "",
      ).slice(0, 60)}"`,
    );

    if (!parsed.stream) {
      const usage = {
        prompt_tokens: Math.ceil(JSON.stringify(messages).length / 4),
        completion_tokens: Math.ceil(reply.length / 4),
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: reply } }],
          usage,
        }),
      );
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    // stream word by word
    const words = reply.match(/\S+\s*/g) ?? [reply];
    let i = 0;
    const tick = () => {
      if (i < words.length) {
        res.write(sseChunk({ content: words[i++] }));
        setTimeout(tick, 4);
        return;
      }
      if (parsed.stream_options?.include_usage) {
        res.write(
          sseChunk(
            {},
            {
              prompt_tokens: Math.ceil(JSON.stringify(messages).length / 4),
              completion_tokens: Math.ceil(reply.length / 4),
            },
          ),
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
    };
    tick();
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[fake-llm] listening on http://127.0.0.1:${PORT}/v1 (TEST ONLY)`);
});
