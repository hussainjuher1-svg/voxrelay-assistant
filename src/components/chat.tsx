"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type UiMessage = {
  id?: string;
  role: "user" | "assistant";
  content: string;
  done: boolean;
  failed?: boolean;
};

type SseEvent = {
  type: string;
  [key: string]: unknown;
};

const STARTERS = [
  "How do I book an interpreter?",
  "What is consecutive interpreting?",
  "What's your cancellation policy?",
  "Hello!",
];

const LOCALES = [
  { id: "en", label: "English" },
  { id: "bn", label: "বাংলা" },
  { id: "ar", label: "العربية" },
] as const;

function parseSseBlock(block: string): SseEvent | null {
  const lines = block.split("\n");
  const eventLine = lines.find((l) => l.startsWith("event: "));
  const dataLine = lines.find((l) => l.startsWith("data: "));
  if (!eventLine || !dataLine) return null;
  try {
    const data = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    return { type: eventLine.slice(7), ...data };
  } catch {
    return null;
  }
}

export default function Chat() {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [locale, setLocale] = useState<(typeof LOCALES)[number]["id"]>("en");
  const [handoffState, setHandoffState] = useState<"idle" | "sending" | "sent">(
    "idle",
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [ratings, setRatings] = useState<Record<string, 1 | -1>>({});

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastUserTextRef = useRef<string | null>(null);

  const loadHistory = useCallback(async (cid: string) => {
    try {
      const res = await fetch(`/api/conversations/${cid}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        id: string;
        messages: Array<{
          id: string;
          role: "user" | "assistant";
          content: string;
        }>;
      };
      setConversationId(data.id);
      setMessages(
        data.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          done: true,
        })),
      );
    } catch {
      // history is best-effort on first load
    }
  }, []);

  useEffect(() => {
    const cid = window.localStorage.getItem("voxrelay_conversation");
    if (cid) void loadHistory(cid);
  }, [loadHistory]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, streaming]);

  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || streaming) return;
      setError(null);
      setHandoffState("idle");
      lastUserTextRef.current = trimmed;
      setInput("");
      setMessages((prev) => [
        ...prev,
        { role: "user", content: trimmed, done: true },
        { role: "assistant", content: "", done: false },
      ]);
      setStreaming(true);
      const ac = new AbortController();
      abortRef.current = ac;

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: trimmed,
            conversationId: conversationId ?? undefined,
            locale,
          }),
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          let serverMsg = `Request failed (${res.status})`;
          try {
            const j = (await res.json()) as { error?: { message?: string } };
            if (j.error?.message) serverMsg = j.error.message;
          } catch {
            /* keep default */
          }
          throw new Error(serverMsg);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let finished = false;

        const handleEvent = (ev: SseEvent) => {
          if (ev.type === "meta") {
            const cid = String(ev.conversationId);
            setConversationId(cid);
            window.localStorage.setItem("voxrelay_conversation", cid);
          } else if (ev.type === "token") {
            const t = String(ev.text);
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last && last.role === "assistant" && !last.done) {
                copy[copy.length - 1] = { ...last, content: last.content + t };
              }
              return copy;
            });
          } else if (ev.type === "replace") {
            const t = String(ev.text);
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last && last.role === "assistant") {
                copy[copy.length - 1] = { ...last, content: t };
              }
              return copy;
            });
          } else if (ev.type === "done") {
            finished = true;
          } else if (ev.type === "error") {
            throw new Error(String(ev.message ?? "Stream failed"));
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const ev = parseSseBlock(block);
            if (ev) handleEvent(ev);
          }
        }
        if (!finished) throw new Error("Stream ended unexpectedly");

        setMessages((prev) => {
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (last && last.role === "assistant") {
            copy[copy.length - 1] = { ...last, done: true };
          }
          return copy;
        });

        const cid = window.localStorage.getItem("voxrelay_conversation");
        if (cid) await loadHistory(cid);
      } catch (e) {
        const msg =
          e instanceof Error && e.name === "AbortError"
            ? null
            : e instanceof Error
              ? e.message
              : "Something went wrong";
        if (msg) {
          setError(msg);
          setMessages((prev) => {
            const copy = [...prev];
            const last = copy[copy.length - 1];
            if (last && last.role === "assistant" && !last.done) {
              copy[copy.length - 1] = { ...last, done: true, failed: true };
            }
            return copy;
          });
        }
      } finally {
        setStreaming(false);
        abortRef.current = null;
      }
    },
    [conversationId, locale, loadHistory, streaming],
  );

  const retry = useCallback(() => {
    const text = lastUserTextRef.current;
    if (!text) return;
    setMessages((prev) => {
      const copy = [...prev];
      while (
        copy.length > 0 &&
        (copy[copy.length - 1]!.role === "assistant" ||
          (copy[copy.length - 1]!.role === "user" &&
            copy[copy.length - 1]!.content === text))
      ) {
        copy.pop();
      }
      return copy;
    });
    void send(text);
  }, [send]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const sendHandoff = useCallback(async () => {
    if (handoffState !== "idle") return;
    setHandoffState("sending");
    try {
      const res = await fetch("/api/handoff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: conversationId ?? undefined,
          reason: "user_requested",
        }),
      });
      setHandoffState(res.ok ? "sent" : "idle");
      if (!res.ok) setError("Could not raise a handoff right now.");
    } catch {
      setHandoffState("idle");
      setError("Could not raise a handoff right now.");
    }
  }, [conversationId, handoffState]);

  const rate = useCallback(
    async (messageId: string, rating: 1 | -1) => {
      setRatings((prev) => ({ ...prev, [messageId]: rating }));
      try {
        await fetch("/api/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageId, rating }),
        });
      } catch {
        /* feedback is best-effort */
      }
    },
    [],
  );

  const copyMessage = useCallback(
    async (m: UiMessage) => {
      if (!m.id) return;
      try {
        await navigator.clipboard.writeText(m.content);
        setCopiedId(m.id);
        setTimeout(() => setCopiedId(null), 1500);
      } catch {
        /* clipboard unavailable */
      }
    },
    [],
  );

  const dir = locale === "ar" ? "rtl" : "ltr";

  return (
    <div className="chat-shell">
      <header className="chat-header">
        <div>
          <h1>VoxRelay Assistant</h1>
          <p className="chat-sub">
            Sample assistant — replies come from the local rules engine
          </p>
        </div>
        <div className="chat-header-actions">
          <label className="lang-label" htmlFor="lang-select">
            Language
          </label>
          <select
            id="lang-select"
            value={locale}
            onChange={(e) =>
              setLocale(e.target.value as (typeof LOCALES)[number]["id"])
            }
            aria-label="Conversation language"
          >
            {LOCALES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-human"
            onClick={() => void sendHandoff()}
            disabled={handoffState === "sending"}
          >
            {handoffState === "sent"
              ? "Ticket raised ✓"
              : "Talk to a human"}
          </button>
        </div>
      </header>

      <main
        className="chat-main"
        dir={dir}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-label="Conversation"
      >
        {messages.length === 0 && (
          <div className="chat-empty">
            <p>Hi! I&apos;m the VoxRelay Assistant. Try one of these:</p>
            <div className="chips">
              {STARTERS.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="chip"
                  onClick={() => void send(s)}
                  disabled={streaming}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m, i) => (
          <article
            key={m.id ?? `local-${i}`}
            className={`bubble bubble-${m.role}`}
          >
            <div className="bubble-role">
              {m.role === "user" ? "You" : "Assistant"}
            </div>
            <div className="bubble-content">
              {m.content}
              {m.role === "assistant" && !m.done && (
                <span className="typing" aria-label="Assistant is typing">
                  ▍
                </span>
              )}
            </div>
            {m.role === "assistant" && m.done && !m.failed && (
              <div className="bubble-actions">
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => void copyMessage(m)}
                  disabled={!m.id}
                  aria-label="Copy answer"
                >
                  {copiedId === m.id ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  className={`btn-icon ${m.id && ratings[m.id] === 1 ? "active" : ""}`}
                  onClick={() => m.id && void rate(m.id, 1)}
                  disabled={!m.id}
                  aria-label="Thumbs up"
                  aria-pressed={m.id ? ratings[m.id] === 1 : false}
                >
                  👍
                </button>
                <button
                  type="button"
                  className={`btn-icon ${m.id && ratings[m.id] === -1 ? "active" : ""}`}
                  onClick={() => m.id && void rate(m.id, -1)}
                  disabled={!m.id}
                  aria-label="Thumbs down"
                  aria-pressed={m.id ? ratings[m.id] === -1 : false}
                >
                  👎
                </button>
              </div>
            )}
            {m.failed && (
              <div className="bubble-failed">
                <span>Reply failed.</span>
                <button type="button" className="btn" onClick={retry}>
                  Retry
                </button>
              </div>
            )}
          </article>
        ))}

        {error && !messages.some((m) => m.failed) && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="btn" onClick={retry}>
              Retry
            </button>
          </div>
        )}

        <div ref={bottomRef} />
      </main>

      <footer className="chat-composer">
        <textarea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(input);
            }
          }}
          placeholder="Type a message… (Enter to send, Shift+Enter for newline)"
          maxLength={1000}
          rows={2}
          aria-label="Message"
        />
        {streaming ? (
          <button type="button" className="btn btn-stop" onClick={stop}>
            Stop
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-send"
            onClick={() => void send(input)}
            disabled={!input.trim()}
          >
            Send
          </button>
        )}
      </footer>
      <p className="composer-hint">
        {input.length}/1000 · Sample assistant content — not VoxRelay policy
      </p>
    </div>
  );
}
