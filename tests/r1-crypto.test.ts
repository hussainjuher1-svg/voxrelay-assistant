/**
 * R1 — contact encryption (task 2).
 *
 * No database: this is the crypto contract itself.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  contactCryptoStatus,
  contactsMatch,
  decryptContact,
  encryptContact,
  hashContact,
  normaliseContact,
} from "../src/server/crypto/contact";

const env = process.env as Record<string, string | undefined>;

describe("R1.2 — contact encryption at rest", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {
      BOOKING_ENCRYPTION_KEY: env.BOOKING_ENCRYPTION_KEY,
      BOOKING_ENCRYPTION_KEY_PREVIOUS: env.BOOKING_ENCRYPTION_KEY_PREVIOUS,
      BOOKING_HASH_KEY: env.BOOKING_HASH_KEY,
      NODE_ENV: env.NODE_ENV,
    };
    env.BOOKING_ENCRYPTION_KEY = "a".repeat(64);
    env.BOOKING_HASH_KEY = "b".repeat(64);
    delete env.BOOKING_ENCRYPTION_KEY_PREVIOUS;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  });

  it("round-trips an email and a phone number", () => {
    for (const contact of ["user@example.com", "+8801712345678"]) {
      const stored = encryptContact(contact);
      expect(stored).not.toContain(contact);
      expect(stored.startsWith("v1:")).toBe(true);
      expect(decryptContact(stored)).toBe(contact);
    }
  });

  it("uses a fresh IV, so two encryptions of the same contact differ", () => {
    const a = encryptContact("user@example.com");
    const b = encryptContact("user@example.com");
    expect(a).not.toBe(b);
    expect(decryptContact(a)).toBe("user@example.com");
    expect(decryptContact(b)).toBe("user@example.com");
  });

  it("rejects tampered ciphertext (GCM authentication)", () => {
    const stored = encryptContact("user@example.com");
    const parts = stored.split(":");
    const data = Buffer.from(parts[3]!, "base64");
    data[0] = data[0]! ^ 0xff;
    const tampered = [parts[0], parts[1], parts[2], data.toString("base64")].join(":");
    expect(() => decryptContact(tampered)).toThrow(/contact_decrypt_failed/);
  });

  it("hashes for lookup: same contact → same hash, different → different", () => {
    expect(hashContact("User@Example.com ")).toBe(hashContact("user@example.com"));
    expect(hashContact("user@example.com")).not.toBe(hashContact("other@example.com"));
    // the hash is not the contact, and not the ciphertext
    expect(hashContact("user@example.com")).not.toContain("user");
    expect(normaliseContact(" +880 1712 345678 ")).toBe("+8801712345678");
    expect(contactsMatch("User@Example.com", "user@example.com")).toBe(true);
    expect(contactsMatch("user@example.com", "user@sample.org")).toBe(false);
  });

  it("decrypts with the previous key during a rotation window", () => {
    const oldKey = "c".repeat(64);
    env.BOOKING_ENCRYPTION_KEY = oldKey;
    const stored = encryptContact("user@example.com");

    env.BOOKING_ENCRYPTION_KEY = "a".repeat(64); // rotated
    env.BOOKING_ENCRYPTION_KEY_PREVIOUS = oldKey;
    expect(decryptContact(stored)).toBe("user@example.com");

    // new writes use the new key
    const fresh = encryptContact("student@example.org");
    delete env.BOOKING_ENCRYPTION_KEY_PREVIOUS;
    expect(decryptContact(fresh)).toBe("student@example.org");
    expect(() => decryptContact(stored)).toThrow(/contact_decrypt_failed/);
  });

  it("refuses to write in production without a key", () => {
    env.NODE_ENV = "production";
    delete env.BOOKING_ENCRYPTION_KEY;
    delete env.BOOKING_HASH_KEY;
    const status = contactCryptoStatus();
    expect(status.canWrite).toBe(false);
    expect(status.encryption).toBe("missing");
    expect(() => encryptContact("user@example.com")).toThrow(/contact_encryption_key_missing/);
  });
});
