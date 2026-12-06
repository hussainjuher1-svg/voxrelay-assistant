/**
 * R1-FIX — configuration is checked at STARTUP, not at the first user message.
 *
 * Two classes of setting:
 *
 *   required   the app cannot work without it → throw with a message that says
 *              exactly which variable is missing and how to generate it
 *   optional   mail/webhook/analytics → log one warning, stay up, show it in
 *              /api/health. A missing optional setting must NEVER break chat.
 *
 * `validateConfig()` is called from instrumentation.ts (server start) and from
 * the health self-test, so the same rules are testable.
 */
import { contactCryptoStatus } from "./crypto/contact";
import { notificationStatus } from "./notifications";

export type ConfigProblem = { level: "fatal" | "warn"; name: string; message: string };

export type ConfigReport = {
  ok: boolean;
  problems: ConfigProblem[];
  warnings: ConfigProblem[];
};

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

function looksLikeKey(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return true;
  try {
    return Buffer.from(trimmed, "base64").length === 32;
  } catch {
    return false;
  }
}

export function configProblems(): ConfigReport {
  const problems: ConfigProblem[] = [];
  const warnings: ConfigProblem[] = [];

  if (!process.env.DATABASE_URL) {
    problems.push({
      level: "fatal",
      name: "DATABASE_URL",
      message:
        "DATABASE_URL is not set. Chat, bookings and admin cannot run without Postgres. Copy .env.example to .env and point it at your database.",
    });
  }

  const sessionSecret = process.env.SESSION_SECRET;
  if (!sessionSecret) {
    problems.push({
      level: "fatal",
      name: "SESSION_SECRET",
      message:
        "SESSION_SECRET is not set, so no chat session can be signed. Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    });
  } else if (isProduction() && sessionSecret.length < 32) {
    problems.push({
      level: "fatal",
      name: "SESSION_SECRET",
      message: "SESSION_SECRET must be at least 32 characters in production.",
    });
  }

  const crypto = contactCryptoStatus();
  if (!crypto.canWrite) {
    const missing = [
      crypto.encryption === "missing" ? "BOOKING_ENCRYPTION_KEY" : null,
      crypto.hash === "missing" ? "BOOKING_HASH_KEY" : null,
    ].filter(Boolean);
    const detail = `missing ${missing.join(" and ")} (32 random bytes, hex or base64: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")`;
    if (isProduction()) {
      // In production a booking would otherwise be stored unencrypted or not
      // at all — refuse to start rather than fail at the first booking.
      problems.push({
        level: "fatal",
        name: "BOOKING_ENCRYPTION_KEY",
        message: `Contacts cannot be encrypted: ${detail}.`,
      });
    } else {
      warnings.push({
        level: "warn",
        name: "BOOKING_ENCRYPTION_KEY",
        message: `Using the development key: ${detail}. Set real keys before production.`,
      });
    }
  } else if (crypto.encryption === "dev" || crypto.hash === "dev") {
    warnings.push({
      level: "warn",
      name: "BOOKING_ENCRYPTION_KEY",
      message:
        "Contact encryption is using the built-in development key. Set BOOKING_ENCRYPTION_KEY and BOOKING_HASH_KEY before production.",
    });
  }

  if (!looksLikeKey(process.env.BOOKING_HASH_KEY) && looksLikeKey(process.env.BOOKING_ENCRYPTION_KEY)) {
    warnings.push({
      level: "warn",
      name: "BOOKING_HASH_KEY",
      message:
        "BOOKING_HASH_KEY is not set; lookups fall back to the development hash key and will stop matching if that changes.",
    });
  }

  const notify = notificationStatus();
  if (!notify.configured) {
    warnings.push({
      level: "warn",
      name: "NOTIFY_WEBHOOK_URL",
      message:
        "No notification channel (NOTIFY_WEBHOOK_URL or SMTP_* + NOTIFY_EMAIL_*). Bookings and tickets are saved and queued; the bot says 'saved for the team'. Chat is unaffected.",
    });
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
  };
}

/**
 * Startup gate. Throws ONE error listing every fatal problem, so a broken
 * deployment dies immediately with instructions instead of at the first
 * message from a patient.
 */
export function assertStartupConfig(): void {
  const report = configProblems();
  for (const warning of report.warnings) {
    console.warn(JSON.stringify({ event: "config.warning", name: warning.name, message: warning.message }));
  }
  if (!report.ok) {
    const lines = report.problems.map((p) => `  - ${p.name}: ${p.message}`);
    throw new Error(
      `VoxRelay cannot start — ${report.problems.length} required setting(s) missing or invalid:\n${lines.join("\n")}`,
    );
  }
}
