"use client";

import { useCallback, useEffect, useState } from "react";

type AdminDoc = {
  id: string;
  title: string;
  category: string;
  language: string;
  visibility: string;
  version: number;
  status: string;
  errorMessage: string | null;
  createdAt: string;
  chunkCount: number;
};

const CATEGORIES = [
  "platform_policy",
  "pricing",
  "booking",
  "interpreter_guide",
  "ethics",
  "glossary",
  "faq",
  "legal_terms",
  "other",
];

export default function AdminPage() {
  const [token, setToken] = useState("");
  const [tokenSaved, setTokenSaved] = useState(false);
  const [docs, setDocs] = useState<AdminDoc[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // upload form
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("booking");
  const [language, setLanguage] = useState("en");
  const [visibility, setVisibility] = useState("public");
  const [version, setVersion] = useState("1");

  useEffect(() => {
    const t = window.localStorage.getItem("voxrelay_admin_token");
    if (t) {
      setToken(t);
      setTokenSaved(true);
    }
  }, []);

  const authHeaders = useCallback(
    () => ({ Authorization: `Bearer ${token}` }),
    [token],
  );

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/documents", {
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setDocs(data.documents);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load documents");
    } finally {
      setLoading(false);
    }
  }, [token, authHeaders]);

  useEffect(() => {
    if (tokenSaved) void load();
  }, [tokenSaved, load]);

  const saveToken = () => {
    window.localStorage.setItem("voxrelay_admin_token", token);
    setTokenSaved(true);
  };

  const upload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || !title.trim()) {
      setError("File and title are required");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("title", title.trim());
      form.set("category", category);
      form.set("language", language);
      form.set("visibility", visibility);
      form.set("version", version);
      const res = await fetch("/api/admin/documents", {
        method: "POST",
        headers: authHeaders(),
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      const r = data.result;
      setNotice(
        r.deduped
          ? `Already ingested (identical content): ${r.documentId}`
          : r.status === "active"
            ? `Ingested: ${r.chunkCount} chunk(s)${r.supersededId ? ", previous version superseded" : ""}`
            : `Ingest failed: ${r.errorMessage}`,
      );
      setFile(null);
      setTitle("");
      setVersion("1");
      const input = document.getElementById("admin-file") as HTMLInputElement | null;
      if (input) input.value = "";
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  };

  const reindex = async (id: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/documents/${id}/reindex`, {
        method: "POST",
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setNotice(
        `Re-indexed: ${data.result.embedded}/${data.result.chunkCount} embedded (${data.result.status})`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Re-index failed");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string, docTitle: string) => {
    if (!window.confirm(`Delete "${docTitle}" and all its chunks?`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/admin/documents/${id}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setNotice("Document deleted");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="admin-page">
      <h1>VoxRelay Admin — Documents</h1>
      <p className="admin-note">
        Sample assistant content is placeholder text, not VoxRelay policy.
      </p>

      {!tokenSaved ? (
        <section className="admin-card">
          <h2>Admin token</h2>
          <div className="admin-row">
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="ADMIN_TOKEN"
              aria-label="Admin token"
            />
            <button type="button" className="btn" onClick={saveToken}>
              Unlock
            </button>
          </div>
        </section>
      ) : (
        <>
          <section className="admin-card">
            <h2>Upload document</h2>
            <form onSubmit={upload} className="admin-form">
              <label>
                File (.pdf, .docx, .md, .txt — max 10 MB)
                <input
                  id="admin-file"
                  type="file"
                  accept=".pdf,.docx,.md,.txt"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  required
                />
              </label>
              <label>
                Title
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Cancellation Policy (SAMPLE)"
                  required
                  maxLength={300}
                />
              </label>
              <div className="admin-row">
                <label>
                  Category
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Language
                  <select value={language} onChange={(e) => setLanguage(e.target.value)}>
                    <option value="en">en</option>
                    <option value="bn">bn</option>
                    <option value="ar">ar</option>
                  </select>
                </label>
                <label>
                  Visibility
                  <select
                    value={visibility}
                    onChange={(e) => setVisibility(e.target.value)}
                  >
                    <option value="public">public</option>
                    <option value="internal">internal</option>
                  </select>
                </label>
                <label>
                  Version
                  <input
                    type="number"
                    min={1}
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                  />
                </label>
              </div>
              <button className="btn btn-send" type="submit" disabled={busy}>
                {busy ? "Working…" : "Upload & ingest"}
              </button>
            </form>
          </section>

          <section className="admin-card">
            <div className="admin-row">
              <h2>Documents</h2>
              <button type="button" className="btn" onClick={() => void load()} disabled={loading}>
                {loading ? "Loading…" : "Refresh"}
              </button>
            </div>

            {error && (
              <div className="error-banner" role="alert">
                {error}
              </div>
            )}
            {notice && (
              <div className="admin-notice" role="status">
                {notice}
              </div>
            )}

            <table className="admin-table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Category</th>
                  <th>Lang</th>
                  <th>Ver</th>
                  <th>Status</th>
                  <th>Chunks</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => (
                  <tr key={d.id}>
                    <td>
                      {d.title}
                      {d.errorMessage && (
                        <div className="admin-err">{d.errorMessage}</div>
                      )}
                    </td>
                    <td>{d.category}</td>
                    <td>{d.language}</td>
                    <td>{d.version}</td>
                    <td>
                      <span className={`badge badge-${d.status}`}>{d.status}</span>
                    </td>
                    <td>{d.chunkCount}</td>
                    <td className="admin-actions">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void reindex(d.id)}
                        disabled={busy}
                      >
                        Re-index
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void remove(d.id, d.title)}
                        disabled={busy}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
                {docs.length === 0 && !loading && (
                  <tr>
                    <td colSpan={7}>No documents yet — upload one or run npm run db:seed.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>

          <p>
            <a href="/">← Back to chat</a>
          </p>
        </>
      )}
    </main>
  );
}
