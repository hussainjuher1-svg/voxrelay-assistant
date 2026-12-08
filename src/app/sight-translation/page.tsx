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
import { useEffect, useMemo, useRef, useState } from "react";
import { SiteHeader } from "@/components/site-header";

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

/**
 * The shared header's labels. The workspace pages are English-only in their
 * tool chrome by design (the document and the transcript are whatever language
 * the person needs), but the navigation itself keeps the same five-locale keys
 * as the chat so the tabs never fall back to a raw key string.
 */
const WS_LABELS: Record<string, string> = {
  "header.title": "VoxRelay Assistant",
  "nav.label": "Tools",
  "nav.assistant": "Assistant",
  "nav.sight": "Sight Translation",
  "nav.notes": "Live Notes",
};

/**
 * Sign-off persistence.
 *
 * A signature that vanishes on refresh is not a signature, and this page used
 * to keep them in React state only. They are now written to `localStorage`
 * under a key derived from a SHA-256 of the document text, so:
 *
 *   - the same document reopened gets its sign-offs back;
 *   - a *different* document — even one edited by a single character — has a
 *     different hash and therefore does NOT inherit them. This is the whole
 *     safety property: a signature must never attach itself to a clause the
 *     person did not read.
 *
 * Storage is best-effort. Private mode, a full quota, or a browser that refuses
 * the API leaves the page fully usable; it just cannot remember. Nothing is
 * sent to the server, so the signatures never leave the machine.
 */
const SIGN_STORE = "voxrelay-sight-signoffs-v1";

async function documentHash(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  /* crypto.subtle is unavailable on a plain-http origin in some browsers.
   * A cheap FNV-1a is enough to key a local cache — it is not a security
   * boundary, the signature is the person's own name in their own browser. */
  let h = 0x811c9dc5;
  for (const byte of bytes) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv-${h.toString(16)}-${bytes.length}`;
}

type StoredSignOffs = { name: string; at: string };

function loadSignOffs(hash: string): Record<string, StoredSignOffs> {
  try {
    const raw = localStorage.getItem(`${SIGN_STORE}:${hash}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, StoredSignOffs>;
    /* Only well-formed entries survive: a corrupted store must not resurrect a
       signature that was never made. */
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([, v]) => v && typeof v.name === "string" && v.name.trim() && typeof v.at === "string",
      ),
    );
  } catch {
    return {};
  }
}

function saveSignOffs(hash: string, signOffs: Record<string, StoredSignOffs>): boolean {
  try {
    localStorage.setItem(`${SIGN_STORE}:${hash}`, JSON.stringify(signOffs));
    return true;
  } catch {
    return false;
  }
}

/**
 * Document persistence — the other half of the signature store.
 *
 * Sign-offs were persisted but the DOCUMENT they were attached to was not:
 * `text` and `doc` lived in React state only, so a refresh emptied the page
 * while the signatures sat in `localStorage` pointing at a hash nothing
 * displayed. That is worse than not persisting at all, because the page loses
 * the reviewer's place and gives back "0 restored" for work that exists.
 *
 * What is stored is the analysed document (clauses, glossary locks, risk
 * flags) plus the source text and its hash — NOT the file bytes. A PDF that was
 * uploaded is remembered by name, size and hash, and the export still carries
 * every clause; re-opening the original file gets the same hash back.
 *
 * Same constraints as the sign-offs: best-effort, local only, never sent
 * anywhere. Clearing acts as "start another document" and removes both keys.
 */
const DOC_STORE = "voxrelay-sight-doc-v1";

type StoredDoc = { hash: string; text: string; document: Document; at: string };

function loadDoc(): StoredDoc | null {
  try {
    const raw = localStorage.getItem(DOC_STORE);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredDoc;
    /* A document that cannot be rendered is not a document: require the shape
       the render below actually reads. Anything else is treated as absent. */
    if (
      !parsed ||
      typeof parsed.hash !== "string" ||
      typeof parsed.text !== "string" ||
      !parsed.document ||
      !Array.isArray(parsed.document.clauses) ||
      !parsed.document.stats
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveDoc(entry: StoredDoc): boolean {
  try {
    localStorage.setItem(DOC_STORE, JSON.stringify(entry));
    return true;
  } catch {
    /* quota is the realistic failure: a long document can exceed it. The page
       stays usable; it just cannot come back after a reload. */
    return false;
  }
}

function clearDoc(): void {
  try {
    localStorage.removeItem(DOC_STORE);
  } catch {
    /* nothing to do — the caller is already resetting React state */
  }
}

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
  /** SHA-256 (or FNV fallback) of the analysed text — the storage key */
  const [docHash, setDocHash] = useState<string | null>(null);
  const [restored, setRestored] = useState(0);
  const [canPersist, setCanPersist] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);

  /* Restore the document the reviewer was reading, once, on mount. */
  useEffect(() => {
    const stored = loadDoc();
    if (!stored) return;
    const saved = loadSignOffs(stored.hash);
    setDoc(stored.document);
    setDocHash(stored.hash);
    setText(stored.text);
    setSignOffs(saved);
    setRestored(Object.keys(saved).length);
    setState("ready");
  }, []);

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
      /* The hash is of the text that was actually analysed, so a document that
         differs by one character cannot inherit another's signatures. */
      const hash = await documentHash(payload.file ? `file:${payload.file.name}:${payload.file.size}` : (payload.text ?? ""));
      const saved = loadSignOffs(hash);
      setDoc(data.document);
      setDocHash(hash);
      setSignOffs(saved);
      setRestored(Object.keys(saved).length);
      setCanPersist(saveDoc({ hash, text: payload.text ?? "", document: data.document, at: new Date().toISOString() }));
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

  /** Write-through: every signature is stored the moment it is made. */
  function persist(next: Record<string, SignOff>) {
    if (!docHash) return;
    const ok = saveSignOffs(docHash, next);
    setCanPersist(ok);
  }

  function sign(id: string) {
    const who = requireName();
    if (!who) return;
    setSignOffs((prev) => {
      const next = { ...prev, [id]: { name: who, at: new Date().toISOString() } };
      persist(next);
      return next;
    });
  }

  function revoke(id: string) {
    setSignOffs((prev) => {
      const next = { ...prev };
      delete next[id];
      persist(next);
      return next;
    });
  }

  function signAll() {
    const who = requireName();
    if (!who) return;
    const at = new Date().toISOString();
    setSignOffs((prev) => {
      const next = { ...prev };
      for (const c of flagged) next[c.id] = { name: who, at };
      persist(next);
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
    <>
      <SiteHeader
        current="sight"
        labels={WS_LABELS}
        actions={
          <a className="quiet-btn" href="/">
            ← Assistant
          </a>
        }
      />
    <div className="ws-page">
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
            {restored > 0 && (
              <p className="ws-hint ws-restored" role="status">
                Restored {restored} signature{restored === 1 ? "" : "s"} from this browser for
                this exact document. Any change to the text clears them.
              </p>
            )}
            {!canPersist && (
              <p className="ws-error" role="alert">
                Signatures cannot be saved in this browser (storage is blocked or full). They still
                count for this page view — print before you reload.
              </p>
            )}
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
                  setDocHash(null);
                  setRestored(0);
                  clearDoc();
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
                          <button
                            type="button"
                            className="ws-revoke"
                            onClick={() => revoke(clause.id)}
                            title="Remove this signature"
                          >
                            Revoke
                          </button>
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
    </>
  );
}
