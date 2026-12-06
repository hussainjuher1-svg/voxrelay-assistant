/**
 * Phase R1 — notification channels.
 *
 * Two ways to tell a human that something happened, both configured purely by
 * environment variables so nothing secret lives in the repo:
 *
 *   NOTIFY_WEBHOOK_URL      https endpoint that receives a JSON event
 *   NOTIFY_WEBHOOK_SECRET   optional; adds x-voxrelay-signature: sha256=<hmac>
 *   SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS
 *   NOTIFY_EMAIL_FROM / NOTIFY_EMAIL_TO
 *
 * With neither channel configured the app still works: bookings are saved, the
 * outbox keeps the rows, /api/health says "NOT CONFIGURED", and the bot tells
 * the user the request is "saved for the team" instead of promising a message.
 */
import { createHmac } from "node:crypto";

export type NotificationKind =
  | "booking.created"
  | "booking.cancelled"
  | "handoff.created";

export type EmailConfig = {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  to: string;
};

export type NotificationConfig = {
  webhook: { url: string; secret?: string } | null;
  email: EmailConfig | null;
};

export type NotificationStatus = {
  configured: boolean;
  channel: "webhook+email" | "webhook" | "email" | "none";
  channels: string[];
  /** env var names that are needed but absent — for the operator, not the user */
  missing: string[];
};

function readEmail(): { value: EmailConfig | null; missing: string[] } {
  const host = process.env.SMTP_HOST?.trim();
  const from = process.env.NOTIFY_EMAIL_FROM?.trim();
  const to = process.env.NOTIFY_EMAIL_TO?.trim();
  const missing = [
    !host ? "SMTP_HOST" : null,
    !from ? "NOTIFY_EMAIL_FROM" : null,
    !to ? "NOTIFY_EMAIL_TO" : null,
  ].filter((v): v is string => Boolean(v));
  if (!host || !from || !to) return { value: null, missing };
  const port = Number.parseInt(process.env.SMTP_PORT ?? "587", 10);
  return {
    value: {
      host,
      port: Number.isFinite(port) ? port : 587,
      secure: process.env.SMTP_SECURE === "1" || process.env.SMTP_SECURE === "true",
      user: process.env.SMTP_USER?.trim() || undefined,
      pass: process.env.SMTP_PASS || undefined,
      from,
      to,
    },
    missing: [],
  };
}

export function notificationConfig(): NotificationConfig {
  const url = process.env.NOTIFY_WEBHOOK_URL?.trim();
  const secret = process.env.NOTIFY_WEBHOOK_SECRET?.trim();
  return {
    webhook: url ? { url, secret: secret || undefined } : null,
    email: readEmail().value,
  };
}

export function notificationStatus(): NotificationStatus {
  const cfg = notificationConfig();
  const channels = [
    cfg.webhook ? "webhook" : null,
    cfg.email ? "email" : null,
  ].filter((v): v is string => Boolean(v));
  const missing: string[] = [];
  if (!cfg.webhook) missing.push("NOTIFY_WEBHOOK_URL");
  if (!cfg.email) missing.push(...readEmail().missing);
  const channel = (
    cfg.webhook && cfg.email
      ? "webhook+email"
      : cfg.webhook
        ? "webhook"
        : cfg.email
          ? "email"
          : "none"
  ) as NotificationStatus["channel"];
  return { configured: channels.length > 0, channel, channels, missing };
}

export type SendResult =
  | { ok: true; channel: string }
  | { ok: false; error: string; retryable: boolean };

const KINDS: Record<NotificationKind, { subject: string; line: string }> = {
  "booking.created": {
    subject: "New booking request",
    line: "A new booking request was submitted through the website chat.",
  },
  "booking.cancelled": {
    subject: "Booking cancelled",
    line: "A booking was cancelled through the website chat.",
  },
  "handoff.created": {
    subject: "Someone asked for a human",
    line: "A chat was handed to the team by the website assistant.",
  },
};

function bodyFor(kind: NotificationKind, payload: Record<string, unknown>): string {
  const lines = [KINDS[kind].line, ""];
  for (const [key, value] of Object.entries(payload)) {
    if (value === null || value === undefined || value === "") continue;
    lines.push(`${key}: ${String(value)}`);
  }
  lines.push("", "Contact details are masked in this message; open the admin page to act on it.");
  return lines.join("\n");
}

async function sendWebhook(
  cfg: { url: string; secret?: string },
  event: { id?: string; kind: NotificationKind; payload: Record<string, unknown> },
): Promise<SendResult> {
  const body = JSON.stringify({
    event: event.kind,
    id: event.id,
    sentAt: new Date().toISOString(),
    payload: event.payload,
  });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "voxrelay-outbox/1",
  };
  if (cfg.secret) {
    headers["x-voxrelay-signature"] =
      `sha256=${createHmac("sha256", cfg.secret).update(body).digest("hex")}`;
  }
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: `webhook_http_${res.status}`,
        // 4xx (except 408/429) will not get better by retrying
        retryable: res.status >= 500 || res.status === 429 || res.status === 408,
      };
    }
    return { ok: true, channel: "webhook" };
  } catch (err) {
    return {
      ok: false,
      error: `webhook_error:${err instanceof Error ? err.message : "unknown"}`,
      retryable: true,
    };
  }
}

async function sendEmail(
  cfg: EmailConfig,
  event: { kind: NotificationKind; payload: Record<string, unknown> },
): Promise<SendResult> {
  try {
    const nodemailer = await import("nodemailer");
    const transport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass ?? "" } : undefined,
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 8000,
    });
    await transport.sendMail({
      from: cfg.from,
      to: cfg.to,
      subject: `[VoxRelay] ${KINDS[event.kind].subject}`,
      text: bodyFor(event.kind, event.payload),
    });
    transport.close();
    return { ok: true, channel: "email" };
  } catch (err) {
    return {
      ok: false,
      error: `smtp_error:${err instanceof Error ? err.message : "unknown"}`,
      retryable: true,
    };
  }
}

/**
 * Send one notification. Webhook first (cheap, no session), then email.
 * Never throws: the outbox worker decides what a failure means.
 */
export async function sendNotification(event: {
  id?: string;
  kind: NotificationKind;
  payload: Record<string, unknown>;
}): Promise<SendResult> {
  const cfg = notificationConfig();
  const errors: string[] = [];
  let retryable = false;

  const webhook = cfg.webhook ? await sendWebhook(cfg.webhook, event) : null;
  if (webhook?.ok) return webhook;
  if (webhook) {
    errors.push(webhook.error);
    retryable = retryable || webhook.retryable;
  }

  const email = cfg.email ? await sendEmail(cfg.email, event) : null;
  if (email?.ok) return email;
  if (email) {
    errors.push(email.error);
    retryable = retryable || email.retryable;
  }

  if (!webhook && !email) {
    return { ok: false, error: "notification_channel_not_configured", retryable: false };
  }
  return { ok: false, error: errors.join("; "), retryable };
}
