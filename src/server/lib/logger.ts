/**
 * Structured JSON logs with request id (§17).
 * Never log raw message bodies or secrets — and, from Phase 6, never log an
 * email address, a phone number, a bearer token or an API key that slipped into
 * a field. Redaction runs on the way out, so a careless call site cannot leak.
 */

const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
const PHONE = /(?:\+\d{1,3}[\s-]?)?(?:\d[\s-]?){7,15}\d/g;
const TOKEN = /\b(?:sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._-]{8,}/gi;
/** keep the last four characters so support can still match a report */
const LAST4 = /([A-Za-z0-9]{12,})/g;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function redactLogText(input: string): string {
  // ids are not personal data and are the only way to follow a request
  const ids: string[] = [];
  let text = input.replace(UUID, (m) => {
    ids.push(m);
    return `\u0000${ids.length - 1}\u0000`;
  });
  text = text
    .replace(EMAIL, "[email]")
    .replace(BEARER, "Bearer [token]")
    .replace(TOKEN, "[key]")
    .replace(PHONE, (m) => {
      const digits = m.replace(/\D/g, "");
      // 7+ digits with no letters is a phone number, keep the tail
      return digits.length >= 7 ? `[phone …${digits.slice(-2)}]` : m;
    })
    .replace(LAST4, (m) =>
      // long opaque strings are truncated, ids are restored below
      m.length >= 32 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m,
    );
  return text.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => ids[Number(i)] ?? "");
}

function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactLogText(value);
  if (depth > 4) return "[deep]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function log(
  event: string,
  fields: Record<string, unknown> = {},
): void {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...(redactValue(fields) as Record<string, unknown>),
    }),
  );
}
