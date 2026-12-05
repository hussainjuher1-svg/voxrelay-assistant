/**
 * Structured JSON logs with request id (§17).
 * Never log raw message bodies or secrets.
 */
export function log(
  event: string,
  fields: Record<string, unknown> = {},
): void {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...fields,
    }),
  );
}
