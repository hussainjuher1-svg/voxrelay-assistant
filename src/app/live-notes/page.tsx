"use client";

/**
 * `/live-notes` — the four lists a booking desk reads *while* the person is
 * still talking.
 *
 * Left: the transcript. It arrives from the browser's own `SpeechRecognition`
 * (no audio leaves the machine) or from typing/pasting, and the recognised text
 * is appended one final result at a time. Right: medications & dosages,
 * numbers/dates/appointments, allergies/symptoms/negations, and terms to verify.
 *
 * The extractor is `src/server/workspaces/live-notes.ts`. It is deterministic,
 * needs no model, and costs well under a millisecond for a whole consult, so it
 * runs on every new line rather than on a timer. When an incremental extraction
 * would be slower than just redoing the text (it never is for a real consult,
 * but a paste of 100k characters is), the page falls back to a full pass rather
 * than showing stale lists.
 *
 * Nothing is stored: the transcript lives in this tab, and export is a
 * download generated in the browser.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MicInput, recognitionCtor, speechLanguage, type MicLabels } from "@/components/chat/mic-input";
import { SiteHeader } from "@/components/site-header";
import { EMPTY_NOTES, extractNotes, notesToText, type LiveNotes } from "@/server/workspaces/live-notes";

const WS_LABELS: Record<string, string> = {
  "header.title": "VoxRelay Assistant",
  "nav.label": "Tools",
  "nav.assistant": "Assistant",
  "nav.sight": "Sight Translation",
  "nav.notes": "Live Notes",
};

const MIC_LABELS: MicLabels = {
  start: "Dictate",
  stop: "Stop",
  listening: "Listening…",
  denied: "The microphone is blocked. Allow it in the address bar, or type the notes instead.",
  failed: "Dictation stopped unexpectedly. The notes so far are safe — start it again.",
};

type Status = "idle" | "busy" | "error";

function csrfHeaders(): Record<string, string> {
  const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") ?? "";
  if (meta) return { "x-csrf-token": meta };
  const m = document.cookie.match(/(?:^|;\s*)voxrelay_csrf=([^;]+)/);
  return m?.[1] ? { "x-csrf-token": decodeURIComponent(m[1]) } : {};
}

function fmt(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export default function LiveNotesPage() {
  const [lines, setLines] = useState<{ id: number; text: string; at: string }[]>([]);
  const [notes, setNotes] = useState<LiveNotes>(EMPTY_NOTES);
  const [draft, setDraft] = useState("");
  const [tookMs, setTookMs] = useState<number | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const nextId = useRef(1);
  const listRef = useRef<HTMLDivElement>(null);

  const transcript = useMemo(() => lines.map((l) => l.text).join("\n"), [lines]);

  /* Keep the newest line in view without scrolling the page itself. */
  useEffect(() => {
    const box = listRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [lines.length]);

  /**
   * One round trip per new line. The server has the canonical extractor, so the
   * sidebar and the exported text can never disagree with it; `previous` makes
   * the merge incremental, which is what holds the cost down as the transcript
   * grows.
   */
  const extract = useCallback(
    async (line: string) => {
      setStatus("busy");
      try {
        const res = await fetch("/api/notes/extract", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...csrfHeaders() },
          body: JSON.stringify({ text: line, previous: notes, append: true }),
        });
        const data = (await res.json()) as {
          notes?: LiveNotes;
          tookMs?: number;
          error?: { message: string };
        };
        if (!res.ok || !data.notes) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
        setNotes(data.notes);
        setTookMs(data.tookMs ?? null);
        setStatus("idle");
        setMessage(null);
      } catch (err) {
        /* The extractor is pure, so a failed round trip is recoverable without
         * losing the transcript: fall back to extracting in the tab. */
        setNotes((prev) => extractNotes(`${notesToText(prev)}\n${line}`));
        setStatus("error");
        setMessage(
          err instanceof Error
            ? `${err.message} — Extracted in this tab instead, so nothing was lost.`
            : "That didn't work on my side. Extracted in this tab instead.",
        );
      }
    },
    [notes],
  );

  function addLine(raw: string) {
    const text = raw.trim();
    if (!text) return;
    setLines((prev) => [...prev, { id: nextId.current++, text, at: new Date().toISOString() }]);
    void extract(text);
  }

  function undoLast() {
    const last = lines[lines.length - 1];
    if (!last) return;
    const rest = lines.slice(0, -1);
    setLines(rest);
    const text = rest.map((l) => l.text).join("\n");
    setNotes(extractNotes(text));
    setTookMs(null);
  }

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied((cur) => (cur === label ? null : cur)), 1600);
    } catch {
      setMessage("Your browser blocked the clipboard. Select the list and copy it by hand.");
    }
  }

  function download() {
    const blob = new Blob([notesToText(notes)], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `live-notes-${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const medsText = notes.medications
    .map((m) => [m.name, m.dose, m.route, m.frequency, m.duration].filter(Boolean).join(" • "))
    .join("\n");
  const numbersText = notes.numbers
    .map((n) => `${n.raw}${n.normalized && n.normalized !== n.raw ? ` (${n.normalized})` : ""} — ${n.kind}`)
    .join("\n");
  const allergyText = notes.allergies.map((a) => `${a.kind}: ${a.text}`).join("\n");
  const verifyText = notes.verify.map((v) => `${v.text} — ${v.reason}`).join("\n");

  const unsupportedNote =
    typeof window !== "undefined" && recognitionCtor() === null
      ? "This browser has no built-in dictation, so Dictate records a short utterance and sends it to a transcription service. Type or paste instead if that is not appropriate here."
      : null;

  return (
    <>
      <SiteHeader
        current="notes"
        labels={WS_LABELS}
        actions={
          <a className="quiet-btn" href="/">
            ← Assistant
          </a>
        }
      />
    <div className="ws-page ws-notes">
      <header className="ws-head">
        <h1>Live notes</h1>
        <p>
          Speak or type as the session runs. Medication names with their dose, numbers and dates,
          allergies and negations, and anything the extractor is unsure about appear on the right as
          you go — each list copies in one click. Nothing is saved. Where your browser can dictate
          on its own, the audio never leaves this machine; where it cannot, Dictate records a single
          utterance and sends it to a transcription service, and the mic says so on screen.
        </p>
      </header>

      <div className="ws-notes-grid">
        <section className="ws-notes-col" aria-label="Transcript">
          <div className="ws-row ws-notes-actions">
            <MicInput
              locale={speechLanguage("en").slice(0, 2)}
              labels={MIC_LABELS}
              onTranscript={addLine}
            />
            <button type="button" className="btn" onClick={undoLast} disabled={lines.length === 0}>
              Undo last line
            </button>
            <button type="button" className="btn" onClick={download} disabled={lines.length === 0}>
              Download notes
            </button>
          </div>
          {unsupportedNote && <p className="ws-hint">{unsupportedNote}</p>}
          <div className="ws-transcript" ref={listRef} aria-label="Transcript lines">
            {lines.length === 0 ? (
              <p className="ws-empty">Nothing yet. Press Dictate, or type a line below.</p>
            ) : (
              lines.map((l) => (
                <p key={l.id} className="ws-line">
                  <span className="ws-line-at">{fmt(l.at)}</span> {l.text}
                </p>
              ))
            )}
          </div>
          <form
            className="ws-row ws-notes-add"
            onSubmit={(e) => {
              e.preventDefault();
              addLine(draft);
              setDraft("");
            }}
          >
            <label className="ws-sr" htmlFor="ln-line">
              Add a line to the transcript
            </label>
            <input
              id="ln-line"
              className="ws-input-inline ws-notes-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Type a line and press Enter…"
            />
            <button type="submit" className="btn btn-primary" disabled={!draft.trim()}>
              Add line
            </button>
          </form>
          <p className="ws-hint" role="status">
            {status === "busy"
              ? "Reading the new line…"
              : tookMs !== null
                ? `Last extraction: ${tookMs} ms · ${lines.length} line(s) · ${transcript.length} character(s)`
                : `${lines.length} line(s) · ${transcript.length} character(s)`}
          </p>
          {message && (
            <p className={status === "error" ? "ws-error" : "ws-hint"} role="alert">
              {message}
            </p>
          )}
        </section>

        <aside className="ws-notes-col" aria-label="Extracted notes">
          {[
            { key: "medications", title: "Medications & dosages", text: medsText, count: notes.medications.length },
            { key: "numbers", title: "Numbers, dates & appointments", text: numbersText, count: notes.numbers.length },
            { key: "allergies", title: "Allergies, symptoms & negations", text: allergyText, count: notes.allergies.length },
            { key: "verify", title: "Terms to verify", text: verifyText, count: notes.verify.length },
          ].map((card) => (
            <section key={card.key} className="ws-note-card">
              <header className="ws-note-card-head">
                <h2>
                  {card.title} <span className="ws-count">{card.count}</span>
                </h2>
                <button
                  type="button"
                  className="btn ws-copy-btn"
                  onClick={() => copy(card.key, card.text)}
                  disabled={card.count === 0}
                  aria-label={`Copy ${card.title}`}
                >
                  {copied === card.key ? "Copied" : "Copy"}
                </button>
              </header>
              {card.count === 0 ? (
                <p className="ws-empty">Nothing yet.</p>
              ) : (
                <ul className="ws-note-list">
                  {card.key === "medications" &&
                    notes.medications.map((m, i) => (
                      <li key={i}>
                        <strong>{m.name}</strong>
                        {m.dose && <> · {m.dose}</>}
                        {m.route && <> · {m.route}</>}
                        {m.frequency && <> · {m.frequency}</>}
                        {m.duration && <> · {m.duration}</>}
                      </li>
                    ))}
                  {card.key === "numbers" &&
                    notes.numbers.map((n, i) => (
                      <li key={i}>
                        {n.raw}
                        {n.normalized && n.normalized !== n.raw && (
                          <span className="ws-norm"> → {n.normalized}</span>
                        )}{" "}
                        <span className="ws-kind">{n.kind}</span>
                      </li>
                    ))}
                  {card.key === "allergies" &&
                    notes.allergies.map((a, i) => (
                      <li key={i}>
                        <span className={`ws-kind ws-kind-${a.kind}`}>{a.kind}</span> {a.text}
                      </li>
                    ))}
                  {card.key === "verify" &&
                    notes.verify.map((v, i) => (
                      <li key={i}>
                        {v.text} <span className="ws-why">— {v.reason}</span>
                      </li>
                    ))}
                </ul>
              )}
            </section>
          ))}
        </aside>
      </div>
    </div>
    </>
  );
}
