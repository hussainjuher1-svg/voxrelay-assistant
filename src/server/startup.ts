/**
 * R1-FIX — configuration is checked at STARTUP, not at the first user message.
 *
 * Two classes of setting, and two severities per class:
 *
 *   required   the app cannot work without it → throw with a message that says
 *              exactly which variable is missing and how to generate it
 *   optional   mail/webhook/analytics → a warning in development, FATAL in
 *              production (R1-HARDEN: a production booking that nobody is told
 *              about is a lost customer, not a cosmetic issue)
 *
 * R1-HARDEN also promotes the browser allowlist and the encryption keys from
 * "warn" to "fatal" in production:
 *
 *   production must set  DATABASE_URL, SESSION_SECRET (≥32 chars),
 *                        APP_ORIGINS (https only), BOOKING_ENCRYPTION_KEY,
 *                        BOOKING_HASH_KEY (real keys, not the dev fallback),
 *                        a notification channel, and have at least one admin
 *                        account with a password hash (checked in the DB by
 *                        assertStartupConfigDeep)
 *   development only     warns about the rest, so `npm run dev` starts on a
 *                        laptop with nothing but DATABASE_URL
 *
 * Everything is still testable: configProblems() is pure env inspection,
 * assertStartupConfigDeep() adds the DB check.
 */
import { contactCryptoStatus } from "./crypto/contact";
import { notificationStatus } from "./notifications";
import { appOrigins } from "./http/origin";

export type ConfigProblem = { level: "fatal" | "warn"; name: string; message: string };

/**
 * Is this origin the documentation placeholder?
 *
 * RFC 2606 reserves `example.com` (and `.example`, `.invalid`, `.test`,
 * `example.net`, `example.org`) precisely so that they can never resolve. Any of
 * them in a production allowlist is a copy-paste that was never finished.
 */
export function isPlaceholderOrigin(origin: string): boolean {
  let host = "";
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    host === "example.com" ||
    host.endsWith(".example.com") ||
    host === "example.net" ||
    host.endsWith(".example.net") ||
    host === "example.org" ||
    host.endsWith(".example.org") ||
    host.endsWith(".example") ||
    host.endsWith(".invalid") ||
    host.endsWith(".test")
  );
}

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

  /* ---- browser allowlist: mandatory (and https) in production ---- */
  const origins = appOrigins();
  if (origins.length === 0) {
    const message =
      "APP_ORIGINS is not set, so no browser origin may call the API in production. Set it to the public origin(s) of this deployment, comma-separated, e.g. APP_ORIGINS=https://app.example.com";
    if (isProduction()) {
      // HARDEN: in production the allowlist is the ONLY way a browser request
      // gets through, so an empty allowlist means a dead app.
      problems.push({ level: "fatal", name: "APP_ORIGINS", message });
    } else {
      warnings.push({
        level: "warn",
        name: "APP_ORIGINS",
        message:
          "APP_ORIGINS is not set; development allows loopback and *.e2b.app origins automatically. Production requires the explicit list.",
      });
    }
  } else {
    /* A trailing wildcard entry (`https://*.e2b.app`) is legal — the preview
     * proxy mints a new host per session, so it cannot be listed exactly. It is
     * still an origin: scheme fixed, host anchored on a dot boundary. */
    /* NOTE the `[^*]` in the first pattern. Without it `https://*` matches the
     * "absolute origin" shape, because `*` is a perfectly ordinary non-slash
     * character to a regex — which would let a single stray asterisk mean "any
     * host" with no dot anchor and no scheme constraint. */
    const invalid = origins.filter(
      (o) => !/^https?:\/\/[^*/\s]+$/.test(o) && !/^https:\/\/\*\.[a-z0-9.-]+$/i.test(o),
    );
    if (invalid.length > 0) {
      const message = `APP_ORIGINS has entries that are not absolute origins: ${invalid.join(", ")}. Use scheme + host (+ port), no path.`;
      if (isProduction()) problems.push({ level: "fatal", name: "APP_ORIGINS", message });
      else warnings.push({ level: "warn", name: "APP_ORIGINS", message });
    } else {
      /* R13 — the placeholder.
       *
       * `.env.example` has shipped `APP_ORIGINS=https://app.example.com` since
       * forever, and copying the example is the documented first step of
       * setting the project up. Because production trusts ONLY this list, an
       * unedited copy is not a warning: it is a server that starts cleanly and
       * then rejects every browser message with `403 cross_origin`. That is
       * exactly what happened here (see docs/agent-upgrade/r12-report.md §6),
       * and it cost an afternoon to find because the app *looked* fine.
       *
       * The literal placeholder is now fatal in production and a loud warning
       * everywhere else. It is not a heuristic: `example.com` is reserved by
       * RFC 2606 and can never be a real deployment origin. */
      const placeholders = origins.filter((o) => isPlaceholderOrigin(o));
      if (placeholders.length > 0) {
        const message =
          `APP_ORIGINS still contains the example placeholder (${placeholders.join(", ")}). ` +
          "example.com can never be a real origin, and production trusts ONLY this list — every " +
          "browser message would be rejected with 403 cross_origin. Set it to the public " +
          "origin(s) of this deployment.";
        if (isProduction()) {
          problems.push({ level: "fatal", name: "APP_ORIGINS", message });
        } else {
          warnings.push({ level: "warn", name: "APP_ORIGINS", message });
        }
      }
      /* http origins are only a problem in production (a laptop runs on
       * http://localhost), and only when nothing else already failed. */
      /* a wildcard entry must be https too: `http://*.x` would let any plain
       * -text host name itself into the allowlist */
      const insecure = origins.filter((o) => !o.startsWith("https://"));
      if (isProduction() && insecure.length > 0) {
        problems.push({
          level: "fatal",
          name: "APP_ORIGINS",
          message: `APP_ORIGINS contains http origins (${insecure.join(", ")}). Production must be served over https.`,
        });
      }
    }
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
    const message =
      "Contact encryption is using the built-in development key. Set BOOKING_ENCRYPTION_KEY and BOOKING_HASH_KEY (32 random bytes each) before production — rows written with the dev key cannot be read without it.";
    // HARDEN: a development key in production is the same as no encryption.
    const problem = { level: "warn" as const, name: "BOOKING_ENCRYPTION_KEY", message };
    if (isProduction()) problems.push({ ...problem, level: "fatal" });
    else warnings.push(problem);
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
    const message =
      "No notification channel (NOTIFY_WEBHOOK_URL or SMTP_* + NOTIFY_EMAIL_*). Bookings and tickets are saved and queued, but no one is told — the bot says 'saved for the team'. Chat itself is unaffected.";
    if (isProduction()) {
      // HARDEN: unstaffed production bookings are silent data loss.
      problems.push({ level: "fatal", name: "NOTIFY_WEBHOOK_URL", message });
    } else {
      warnings.push({ level: "warn", name: "NOTIFY_WEBHOOK_URL", message });
    }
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

/**
 * HARDEN — the admin credential check needs the database, so it lives in an
 * async companion. A production deployment with no admin account cannot close a
 * ticket or read a booking request: that is a broken deployment, not a warning.
 */
export type AdminCredentialStatus = { ok: boolean; admins: number; message: string };

export async function adminCredentialStatus(
  countAdmins: () => Promise<number>,
): Promise<AdminCredentialStatus> {
  let admins = 0;
  try {
    admins = await countAdmins();
  } catch (err) {
    return {
      ok: false,
      admins: 0,
      message: `cannot read admin_users (${(err as Error).message}) — run the migrations, then create an admin with npm run admin:create`,
    };
  }
  if (admins > 0) return { ok: true, admins, message: `${admins} admin account(s) with a password hash` };
  return {
    ok: false,
    admins: 0,
    message:
      "no admin account exists, so nobody can log in at /admin. Create one with: npm run admin:create -- --email=you@example.com --password='…'",
  };
}

/**
 * Full startup gate: env rules, then (in production) the admin account.
 * Throws ONE error listing every fatal problem.
 */
export async function assertStartupConfigDeep(
  countAdmins?: () => Promise<number>,
): Promise<void> {
  assertStartupConfig();
  if (!isProduction() || !countAdmins) return;
  const status = await adminCredentialStatus(countAdmins);
  if (status.ok) {
    console.log(JSON.stringify({ event: "config.admin_ready", admins: status.admins }));
    return;
  }
  throw new Error(
    `VoxRelay cannot start — 1 required setting is missing or invalid:\n  - ADMIN_PASSWORD_HASH: ${status.message}`,
  );
}
