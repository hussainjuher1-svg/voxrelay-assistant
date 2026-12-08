"use client";

/**
 * `/sight-translation` — the review table for a document that will be read
 * aloud to a patient.
 *
 * The rule this page exists to enforce: nothing is exported until a named
 * person has signed off every clause the extractor flagged as high-risk
 * (a dose, a number, an allergy, a negation, a consent line). The page never
 * rewrites the source text and never proposes a translation — it splits the
 * document into clauses, shows the approved glossary terms the clause must
 * carry across verbatim, and blocks the print until the risk list is empty.
 *
 * All work happens in the browser plus one POST to `/api/sight-translate`;
 * nothing is stored server-side, so nothing can leak.
 */
import { useMemo, useRef, useState } from "react";

type Risk = { kind: string; match: string; why: string; severity: "high" };

type GlossaryHit = { term: string; approved: string; source: string };

type Clause = {
  id: string;
  text: string;
  heading?: string;
  glossary: GlossaryHit[];
  risks: Risk[];
  signOffRequired: boolean;
};

type Document = {
  clauses: Clause[];
  glossary: GlossaryHit[];
  lockedTerms: string[];
  stats: { clauses: number; riskClauses: number; highRisk: number; glossaryHits: number };
  disclaimer: string;
};

type SignOff = { name: string; at: string };

const KIND_LABEL: Record<string, string> = {
  dosage: "Dose",
  number: "Number",
  allergy: "Allergy",
  negation: "Negation",
  consent: "Consent",
  date_time: "Date / time",
};

function csrfHeaders(): Record<string, string> {
  const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") ?? "";
  if (meta) return { "x-csrf-token": meta };
  const m = document.cookie.match(/(?:^|;\s*)voxrelay_csrf=([^;]+)/);
  return m?.[1] ? { "x-csrf-token": decodeURIComponent(m[1]) } : {};
}

export default function SightTranslationPage() {
  const [text, setText] = useState("");
  const [doc, setDoc] = useState<Document | null>(null);
  const [state, setState] = useState<"idle" | "busy" | "ready" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [signOffs, setSignOffs] = useState<Record<string, SignOff>>({});
  const fileRef = useRef<HTMLInputElement>(null);

  const flagged = useMemo(() => doc?.clauses.filter((c) => c.signOffRequired) ?? [], [doc]);
  const missing = useMemo(() => flagged.filter((c) => !signOffs[c.id]), [flagged, signOffs]);

  /** Two independent reasons to hold the export back, so neither can drift. */
  const blocked = flagged.length > 0 && missing.length > 0;

  async function analyze(payload: { text?: string; file?: File }) {
    setState("busy");
    setMessage(null);
    try {
      let res: Response;
      if (payload.file) {
        const form = new FormData();
        form.set("file", payload.file);
        res = await fetch("/api/sight-translate", {
          method: "POST",
          headers: csrfHeaders(),
          body: form,
        });
      } else {
        res = await fetch("/api/sight-translate", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...csrfHeaders() },
          body: JSON.stringify({ text: payload.text ?? "" }),
        });
      }
      const data = (await res.json()) as {
        document?: Document;
        error?: { message: string };
      };
      if (!res.ok || !data.document) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setDoc(data.document);
      setSignOffs({});
      setState("ready");
    } catch (err) {
      setState("error");
      setMessage(err instanceof Error ? err.message : "That didn't work on my side.");
    }
  }

  function requireName(): string | null {
    const who = name.trim();
    if (!who) {
      setMessage("Put your name in the sign-off box first — the signature is the point.");
      return null;
    }
    setMessage(null);
    return who;
  }

  function sign(id: string) {
    const who = requireName();
    if (!who) return;
    setSignOffs((prev) => ({ ...prev, [id]: { name: who, at: new Date().toISOString() } }));
  }

  function signAll() {
    const who = requireName();
    if (!who) return;
    const at = new Date().toISOString();
    setSignOffs((prev) => {
      const next = { ...prev };
      for (const c of flagged) next[c.id] = { name: who, at };
      return next;
    });
  }

  function print() {
    if (blocked) {
      setMessage("Some flagged clauses have no sign-off yet. Finish those first.");
      return;
    }
    setMessage(null);
    window.print();
  }

  return (
    <div className="ws-page">
      <nav className="ws-nav" aria-label="Tools">
        <a className="quiet-btn workspace-link" href="/">
          ← Assistant
        </a>
        <a className="quiet-btn workspace-link" href="/live-notes">
          Live notes
        </a>
      </nav>
      <header className="ws-head">
        <h1>Sight translation review</h1>
        <p>
          Paste a form or upload a <code>.txt</code> / <code>.pdf</code>. The document is split into
          clauses, the approved glossary terms each clause must carry are shown beside it, and every
          dose, number, allergy, negation and consent line is flagged for a named human sign-off
          before anything can be printed.
        </p>
      </header>

      {!doc && (
        <section className="ws-input" aria-label="Document input">
          <label className="ws-label" htmlFor="st-text">
            Document text
          </label>
          <textarea
            id="st-text"
            className="ws-textarea"
            rows={10}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Paste the intake / discharge / consent form here…"
          />
          <div className="ws-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={state === "busy" || text.trim().length === 0}
              onClick={() => analyze({ text })}
            >
              {state === "busy" ? "Splitting…" : "Split into clauses"}
            </button>
            <span className="ws-or">or</span>
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md,.pdf,text/plain,application/pdf"
              className="ws-file"
              aria-label="Upload a .txt or .pdf form"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) analyze({ file });
              }}
            />
          </div>
          <p className="ws-hint">
            Nothing is saved: the text goes to <code>/api/sight-translate</code>, comes back
            analysed, and is gone when you close the tab.
          </p>
          {state === "error" && message && (
            <p className="ws-error" role="alert">
              {message}
            </p>
          )}
        </section>
      )}

      {doc && (
        <>
          <section className="ws-toolbar" aria-label="Sign-off">
            <div className="ws-row">
              <label className="ws-label" htmlFor="st-name">
                Your name
              </label>
              <input
                id="st-name"
                className="ws-input-inline"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Full name of the person reviewing"
                autoComplete="name"
              />
              <button
                type="button"
                className="btn"
                onClick={signAll}
                disabled={!name.trim() || flagged.length === 0}
              >
                Sign every flagged clause
              </button>
            </div>
            <p className="ws-hint" role="status">
              {doc.stats.clauses} clause(s), {flagged.length} flagged, {doc.stats.highRisk} risk
              marker(s).{" "}
              {flagged.length === 0
                ? "Nothing was flagged — read it once more, then print."
                : missing.length === 0
                  ? "Every flagged clause is signed. The export is unlocked."
                  : `${missing.length} flagged clause(s) still need a named sign-off.`}
            </p>
            {message && (
              <p className="ws-error" role="alert">
                {message}
              </p>
            )}
            <div className="ws-row">
              <button type="button" className="btn btn-primary" onClick={print} disabled={blocked}>
                Print / save as PDF
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setDoc(null);
                  setSignOffs({});
                  setMessage(null);
                  setText("");
                  setState("idle");
                  if (fileRef.current) fileRef.current.value = "";
                }}
              >
                Start another document
              </button>
            </div>
          </section>

          {doc.lockedTerms.length > 0 && (
            <section className="ws-locked-list" aria-label="Locked glossary terms">
              <h2>Locked terms ({doc.lockedTerms.length})</h2>
              <p>
                These come from <code>knowledge/glossary.md</code> and are marked approved. They are
                not editable here — read them exactly as written.
              </p>
              <ul>
                {doc.glossary.map((g) => (
                  <li key={g.term}>
                    <strong>{g.term}</strong>
                    {g.approved !== g.term && <> → {g.approved}</>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <div className="ws-doc">
            {doc.clauses.map((clause) => {
              const signOff = signOffs[clause.id];
              return (
                <article
                  key={clause.id}
                  className={`ws-clause${clause.signOffRequired ? " is-risky" : ""}${
                    signOff ? " is-signed" : ""
                  }`}
                >
                  {clause.heading && <h3 className="ws-clause-heading">{clause.heading}</h3>}
                  <p className="ws-clause-text">{clause.text}</p>
                  {clause.glossary.length > 0 && (
                    <p className="ws-locked">
                      <span className="ws-tag ws-tag-lock">Locked</span>{" "}
                      {clause.glossary.map((g) => g.approved).join(" · ")}
                    </p>
                  )}
                  {clause.signOffRequired && (
                    <div className="ws-risk">
                      {clause.risks.map((r, i) => (
                        <span
                          key={`${r.kind}-${i}`}
                          className={`ws-tag ws-tag-${r.severity}`}
                          title={r.why}
                        >
                          {KIND_LABEL[r.kind] ?? r.kind}: {r.match}
                        </span>
                      ))}
                      {signOff ? (
                        <span className="ws-signed">
                          Signed — {signOff.name}, {new Date(signOff.at).toLocaleString()}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn ws-sign-btn"
                          onClick={() => sign(clause.id)}
                        >
                          Sign off
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
            <p className="ws-disclaimer">{doc.disclaimer}</p>
          </div>
        </>
      )}
    </div>
  );
}
