"use client";

/**
 * Phase R1 — the admin console.
 *
 *   /admin            login (email + password) → tickets, bookings,
 *                     unknown queue, feedback, audit log
 *   /admin/documents  the Phase 2 document manager (session-protected too)
 *
 * Everything here talks to /api/admin/* which requires the HttpOnly session
 * cookie, so a stolen page cannot act on its own, and every write is written to
 * audit_log with the admin's email.
 */

import { useCallback, useEffect, useState } from "react";

type Me = { email: string; role: string };
type Ticket = {
  id: string;
  conversationId: string;
  reason: string;
  status: string;
  contactMasked: string | null;
  createdAt: string;
};
type BookingRow = {
  id: string;
  reference: string;
  service: string;
  language: string;
  languageOnRequest: boolean;
  date: string;
  time: string;
  status: string;
  urgent: boolean;
  contactMasked: string;
  createdAt: string;
};
type UnknownRow = {
  id: string;
  conversationId: string | null;
  userTextRedacted: string;
  intent: string | null;
  confidence: number | null;
  status: string;
  createdAt: string;
};
type FeedbackRow = {
  id: string;
  kind: string;
  rating: number | null;
  comment: string | null;
  intent: string | null;
  createdAt: string;
};
type AuditRow = {
  id: string;
  actorType: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: Record<string, unknown> | null;
  createdAt: string;
};

type Tab = "tickets" | "bookings" | "unknown" | "feedback" | "audit";

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)voxrelay_csrf=([^;]+)/);
  return m?.[1] ? { "x-csrf-token": m[1] } : {};
}

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "tickets", label: "Tickets" },
  { id: "bookings", label: "Bookings" },
  { id: "unknown", label: "Unknown queue" },
  { id: "feedback", label: "Feedback" },
  { id: "audit", label: "Audit log" },
];

export default function AdminConsole() {
  const [me, setMe] = useState<Me | null>(null);
  const [checking, setChecking] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>("tickets");
  const [rows, setRows] = useState<unknown[]>([]);
  const [loadingRows, setLoadingRows] = useState(false);

  const loadMe = useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch("/api/admin/me", { cache: "no-store" });
      setMe(res.ok ? ((await res.json()) as Me) : null);
    } catch {
      setMe(null);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  const loadRows = useCallback(async (which: Tab) => {
    setLoadingRows(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/queue?type=${which}&limit=100`, {
        cache: "no-store",
      });
      const data = (await res.json()) as { rows?: unknown[]; error?: { message: string } };
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setRows(data.rows ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load");
      setRows([]);
    } finally {
      setLoadingRows(false);
    }
  }, []);

  useEffect(() => {
    if (me) void loadRows(tab);
  }, [me, tab, loadRows]);

  const login = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...csrf() },
        body: JSON.stringify({ email, password }),
      });
      const data = (await res.json()) as { email?: string; error?: { message: string } };
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setPassword("");
      await loadMe();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    await fetch("/api/admin/logout", { method: "POST", headers: csrf() });
    setMe(null);
    setRows([]);
  };

  const closeRow = async (type: "tickets" | "unknown", id: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...csrf() },
        body: JSON.stringify({ type, id }),
      });
      if (!res.ok) {
        const data = (await res.json()) as { error?: { message?: string } };
        throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      }
      await loadRows(tab);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not close");
    } finally {
      setBusy(false);
    }
  };

  if (checking) {
    return (
      <main className="admin-page">
        <p>Checking your session…</p>
      </main>
    );
  }

  if (!me) {
    return (
      <main className="admin-page">
        <h1>VoxRelay Admin</h1>
        <p className="admin-note">
          Sign in with the email and password created by{" "}
          <code>npm run admin:create</code>. Sessions expire after 8 hours.
        </p>
        <section className="admin-card">
          <form onSubmit={login} className="admin-form">
            <label>
              Email
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </label>
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <button type="submit" className="btn" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
          </form>
          {error ? (
            <p role="alert" className="admin-error">
              {error}
            </p>
          ) : null}
        </section>
      </main>
    );
  }

  return (
    <main className="admin-page">
      <header className="admin-row" style={{ justifyContent: "space-between" }}>
        <div>
          <h1>VoxRelay Admin</h1>
          <p className="admin-note">
            Signed in as <strong>{me.email}</strong> ({me.role}). Every action is
            recorded in the audit log.
          </p>
        </div>
        <div className="admin-row">
          <a className="btn" href="/admin/documents">
            Documents
          </a>
          <button type="button" className="btn" onClick={logout}>
            Sign out
          </button>
        </div>
      </header>

      <nav className="admin-row" role="tablist" aria-label="Queues">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className="btn"
            style={{
              fontWeight: tab === t.id ? 700 : 400,
              textDecoration: tab === t.id ? "underline" : "none",
            }}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <div className="admin-row">
        <a className="btn" href={`/api/admin/export?type=${tab === "audit" ? "all" : tab}`}>
          Export {tab} (JSONL)
        </a>
        <button type="button" className="btn" onClick={() => loadRows(tab)} disabled={loadingRows}>
          {loadingRows ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error ? (
        <p role="alert" className="admin-error">
          {error}
        </p>
      ) : null}

      <section className="admin-card">
        {loadingRows && rows.length === 0 ? <p>Loading…</p> : null}
        {!loadingRows && rows.length === 0 ? <p>Nothing in this queue.</p> : null}

        {tab === "tickets" && rows.length > 0 ? (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Ticket</th>
                <th>Reason</th>
                <th>Contact</th>
                <th>Status</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(rows as Ticket[]).map((r) => (
                <tr key={r.id}>
                  <td>
                    <code>{r.id.slice(0, 8)}</code>
                  </td>
                  <td>{r.reason.slice(0, 120)}</td>
                  <td>{r.contactMasked ?? "—"}</td>
                  <td>{r.status}</td>
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                  <td>
                    {r.status !== "closed" ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => closeRow("tickets", r.id)}
                        disabled={busy}
                      >
                        Mark closed
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {tab === "bookings" && rows.length > 0 ? (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Reference</th>
                <th>When</th>
                <th>Service</th>
                <th>Language</th>
                <th>Contact</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {(rows as BookingRow[]).map((r) => (
                <tr key={r.id}>
                  <td>
                    <code>{r.reference}</code>
                  </td>
                  <td>
                    {r.date} {r.time}
                  </td>
                  <td>{r.service}</td>
                  <td>
                    {r.language}
                    {r.languageOnRequest ? " (on request)" : ""}
                  </td>
                  <td>{r.contactMasked}</td>
                  <td>
                    {r.status}
                    {r.urgent ? " · urgent" : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {tab === "unknown" && rows.length > 0 ? (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Message (redacted)</th>
                <th>Intent</th>
                <th>Confidence</th>
                <th>Status</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(rows as UnknownRow[]).map((r) => (
                <tr key={r.id}>
                  <td>{r.userTextRedacted}</td>
                  <td>{r.intent ?? "—"}</td>
                  <td>{r.confidence ?? "—"}</td>
                  <td>{r.status}</td>
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                  <td>
                    {r.status !== "closed" ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => closeRow("unknown", r.id)}
                        disabled={busy}
                      >
                        Mark closed
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {tab === "feedback" && rows.length > 0 ? (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Kind</th>
                <th>Rating</th>
                <th>Comment</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {(rows as FeedbackRow[]).map((r) => (
                <tr key={r.id}>
                  <td>{r.kind}</td>
                  <td>{r.rating ?? "—"}</td>
                  <td>{r.comment ?? "—"}</td>
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}

        {tab === "audit" && rows.length > 0 ? (
          <table className="admin-table">
            <thead>
              <tr>
                <th>Action</th>
                <th>Actor</th>
                <th>Target</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {(rows as AuditRow[]).map((r) => (
                <tr key={r.id}>
                  <td>
                    <code>{r.action}</code>
                  </td>
                  <td>
                    {r.actorType}
                    {typeof r.detail?.["actorEmail"] === "string"
                      ? ` · ${String(r.detail["actorEmail"])}`
                      : ""}
                  </td>
                  <td>{r.targetId ? `${r.targetType}:${r.targetId.slice(0, 8)}` : "—"}</td>
                  <td>{new Date(r.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
    </main>
  );
}
