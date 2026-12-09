/**
 * Local TLS certificates for the preview proxy.
 *
 * `scripts/dev/preview-proxy.mjs` serves `https://localhost:<port>` so the
 * browser tests exercise the same origin check, cookie flags and CSRF path that
 * production does. That needs a key pair, and the pair is deliberately NOT in
 * git (`scripts/dev/.certs/` is ignored — committing a private key is a bad
 * habit even when it is a throwaway).
 *
 * The consequence was invisible for a long time: the files existed on the
 * machine where the tests were written, so the browser suite passed locally and
 * failed in CI with `ERR_CONNECTION_REFUSED`, because the proxy died on
 * `ENOENT: .certs/dev-key.pem` before it bound a port.
 *
 * This makes the pair if — and only if — it is missing, so a fresh clone and CI
 * can run the browser suite with no setup step, and a developer who already has
 * certs keeps them.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const DIR = path.join(process.cwd(), "scripts", "dev", ".certs");
export const KEY = path.join(DIR, "dev-key.pem");
export const CERT = path.join(DIR, "dev-cert.pem");

/** Paths to the pair, generating it first when absent. */
export function ensureDevCerts({ quiet = false } = {}) {
  if (existsSync(KEY) && existsSync(CERT)) return { key: KEY, cert: CERT, created: false };

  mkdirSync(DIR, { recursive: true });

  /* openssl when present: it produces a real X.509 certificate with a SAN,
   * which some TLS stacks require. Without it we refuse loudly rather than
   * serve a broken endpoint that fails in a way nobody can diagnose. */
  let made = false;
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", KEY, "-out", CERT,
        "-days", "3650",
        "-subj", "/CN=localhost",
        "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    made = existsSync(KEY) && existsSync(CERT);
  } catch {
    made = false;
  }

  if (!made) {
    throw new Error(
      "scripts/dev/.certs is missing and openssl could not create it.\n" +
        "The browser tests need a local TLS certificate for https://localhost.\n" +
        "Install openssl, or run:\n" +
        "  openssl req -x509 -newkey rsa:2048 -nodes \\\n" +
        "    -keyout scripts/dev/.certs/dev-key.pem \\\n" +
        "    -out scripts/dev/.certs/dev-cert.pem \\\n" +
        "    -days 3650 -subj /CN=localhost -addext subjectAltName=DNS:localhost",
    );
  }

  if (!quiet) {
    console.log(`dev-certs: created a self-signed certificate for localhost in ${DIR}`);
    console.log("dev-certs: it is git-ignored on purpose — never commit a private key.");
  }
  return { key: KEY, cert: CERT, created: true };
}

/* `node scripts/dev/dev-certs.mjs` also works as a one-shot command. */
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  ensureDevCerts();
}
