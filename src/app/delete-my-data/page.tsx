"use client";

/**
 * Phase R1 — self-service deletion.
 *
 * A person who knows their booking reference and the contact they booked with
 * can delete that booking and its chat without asking anyone. See
 * /api/privacy/delete-my-data for exactly what is removed.
 */
import { useState } from "react";

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)voxrelay_csrf=([^;]+)/);
  return m?.[1] ? { "x-csrf-token": m[1] } : {};
}

export default function DeleteMyDataPage() {
  const [reference, setReference] = useState("");
  const [contact, setContact] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setState("busy");
    setMessage(null);
    try {
      const res = await fetch("/api/privacy/delete-my-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...csrf() },
        body: JSON.stringify({ reference, contact }),
      });
      const data = (await res.json()) as {
        deleted?: { bookings: number; conversations: number };
        error?: { message: string };
      };
      if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
      setState("done");
      setMessage(
        `Deleted ${data.deleted?.bookings ?? 0} booking and ${data.deleted?.conversations ?? 0} conversation(s). This cannot be undone.`,
      );
      setReference("");
      setContact("");
    } catch (err) {
      setState("error");
      setMessage(err instanceof Error ? err.message : "Could not delete");
    }
  };

  return (
    <main className="admin-page">
      <h1>Delete my data</h1>
      <p className="admin-note">
        Enter the booking reference you were given (it looks like BK-XXXXXXXX-1)
        and the email address or phone number you booked with. We remove that
        booking, the chat it came from and anything attached to it.
      </p>
      <section className="admin-card">
        <form onSubmit={submit} className="admin-form">
          <label>
            Booking reference
            <input
              type="text"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="BK-XXXXXXXX-1"
              required
            />
          </label>
          <label>
            Email or phone used for the booking
            <input
              type="text"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              autoComplete="email"
              required
            />
          </label>
          <button type="submit" className="btn" disabled={state === "busy"}>
            {state === "busy" ? "Deleting…" : "Delete my booking and chat"}
          </button>
        </form>
        {message ? (
          <p role="status" className={state === "error" ? "admin-error" : "admin-note"}>
            {message}
          </p>
        ) : null}
      </section>
      <p className="admin-note">
        Prefer to ask a person? Use “Talk to a human” in the chat and say you want
        your data deleted.
      </p>
    </main>
  );
}
