/**
 * Phase R1 — contact encryption at rest.
 *
 * A booking's contact (email or phone) is personal data and the only piece of
 * a booking that must never be readable in a database dump or a backup.
 *
 *   stored form:  v1:<base64 iv>:<base64 tag>:<base64 ciphertext>
 *   algorithm:    aes-256-gcm (authenticated — a tampered ciphertext throws)
 *   lookup form:  contact_hash = HMAC-SHA256(normalised contact)
 *
 * Keys (see README "Rotating the contact keys"):
 *   BOOKING_ENCRYPTION_KEY  base64 or hex, 32 bytes — encrypts/decrypts
 *   BOOKING_HASH_KEY        base64 or hex, 32 bytes — hashes for lookup
 *   BOOKING_ENCRYPTION_KEY_PREVIOUS  optional, decrypt-only (rotation window)
 *
 * The version prefix means a re-encryption can be rolled forward without a
 * schema change: new writes use the current key, reads try current then the
 * previous key, and a script (scripts/rotate-contact-key.ts) rewrites rows.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const VERSION = "v1";
const ALGO = "aes-256-gcm";
const DEV_ENCRYPTION_KEY = Buffer.from(
  "9f2c1e5d7b3a4c6e8f0a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcde",
  "hex",
);
const DEV_HASH_KEY = Buffer.from(
  "0f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0",
  "hex",
);

export type ContactCryptoStatus = {
  encryption: "env" | "dev" | "missing";
  hash: "env" | "dev" | "missing";
  canWrite: boolean;
  canRead: boolean;
};

function parseKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length === 32) return buf;
  } catch {
    /* fall through */
  }
  return null;
}

function isProd(): boolean {
  return process.env.NODE_ENV === "production";
}

function encryptionKey(kind: "current" | "previous" = "current"): {
  key: Buffer;
  source: "env" | "dev" | "missing";
} {
  const name =
    kind === "current" ? "BOOKING_ENCRYPTION_KEY" : "BOOKING_ENCRYPTION_KEY_PREVIOUS";
  const parsed = parseKey(process.env[name]);
  if (parsed) return { key: parsed, source: "env" };
  if (!isProd()) return { key: DEV_ENCRYPTION_KEY, source: "dev" };
  return { key: Buffer.alloc(0), source: "missing" };
}

function hashKey(): { key: Buffer; source: "env" | "dev" | "missing" } {
  const parsed = parseKey(process.env.BOOKING_HASH_KEY);
  if (parsed) return { key: parsed, source: "env" };
  if (!isProd()) return { key: DEV_HASH_KEY, source: "dev" };
  return { key: Buffer.alloc(0), source: "missing" };
}

export function contactCryptoStatus(): ContactCryptoStatus {
  const enc = encryptionKey("current");
  const hash = hashKey();
  const canWrite = enc.source !== "missing" && hash.source !== "missing";
  const canRead = canWrite || encryptionKey("previous").source === "env";
  return {
    encryption: enc.source,
    hash: hash.source,
    canWrite,
    canRead,
  };
}

/** Normalised contact (lowercase, no spaces) — what both hash and match use. */
export function normaliseContact(contact: string): string {
  return contact.replace(/\s+/g, "").trim().toLowerCase();
}

export function hashContact(contact: string): string {
  const { key, source } = hashKey();
  if (source === "missing") {
    throw new Error("contact_hash_key_missing");
  }
  return createHmac("sha256", key)
    .update(normaliseContact(contact))
    .digest("hex");
}

export function contactsMatch(a: string, b: string): boolean {
  const left = Buffer.from(normaliseContact(a));
  const right = Buffer.from(normaliseContact(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function encryptContact(contact: string): string {
  const { key, source } = encryptionKey("current");
  if (source === "missing") throw new Error("contact_encryption_key_missing");
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(contact, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64"),
    tag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

export function decryptContact(stored: string): string {
  const parts = stored.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("contact_ciphertext_malformed");
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64!, "base64");
  const tag = Buffer.from(tagB64!, "base64");
  const data = Buffer.from(dataB64!, "base64");

  const candidates = [encryptionKey("current")];
  const previous = encryptionKey("previous");
  if (previous.source === "env") candidates.push(previous);

  let lastError: unknown = null;
  for (const { key, source } of candidates) {
    if (source === "missing") continue;
    try {
      const decipher = createDecipheriv(ALGO, key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString(
        "utf8",
      );
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `contact_decrypt_failed:${lastError instanceof Error ? lastError.message : "unknown"}`,
  );
}
