/**
 * Booking-flow text: field names, the flow's questions, and the summary.
 *
 * Extracted from `dialog/machine.ts` (Phase 2, §16.9).
 *
 * These are the parts of the booking flow that are PURE — they take a field
 * name or a `BookingFields` and return a string. The slot collection state
 * machine itself still lives in `runDialog`, because it is woven through the
 * generator's control flow and extracting it would mean threading a dozen
 * mutable locals through a rewrite, which is how behaviour changes by accident.
 * Everything here can be moved with mechanical certainty: same signature, same
 * body, same callers.
 *
 * `loadFlowQuestionsForTest` is re-exported from machine.ts so the existing test
 * hook keeps working.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { assistantConfig } from "../../config";
import { log } from "../../../lib/logger";
import {
  contactOf,
  maskContact,
  type BookingFields,
} from "../slots";
import { formatSlot } from "../datetime";
import { languageQuestion } from "../languagePair";

export function correctionTarget(text: string): string | null {
  const m = String(text ?? "")
    .trim()
    .match(
      /^(?:no[,.\s]+)?(?:sorry[,.]?\s+)?(?:i\s+(?:mean|meant)|i\s+was\s+asking\s+about|i\s+said)\s+(.{2,60})$/i,
    );
  if (!m || !m[1]) return null;
  const term = m[1]
    .replace(/^(?:the\s+)?(?:term|word)\s+/i, "")
    .replace(/[.?!,;:]+$/g, "")
    .replace(/^["'“”]|["'“”]$/g, "")
    .trim();
  if (!term || term.split(/\s+/).length > 4) return null;
  if (/^(?:it|that|this|you|yes|no|ok|okay)$/i.test(term)) return null;
  return term;
}

export function humanFieldName(field: string): string {
  switch (field) {
    case "service": return "service type";
    case "language": return "two languages";
    case "date": return "date";
    case "time": return "time";
    case "contact": return "contact details";
    case "duration": return "duration";
    case "setting": return "setting";
    case "timezone": return "timezone";
    default: return "detail";
  }
}
/** Phase 3D (change 7): "my booking" lookup triggers (never a cancel phrase). */
export const MY_BOOKING =
  /\b(?:my|the|check|show|find|look up|status(?:\s+of)?|where(?:'s|\s+is)|what(?:'s|\s+is))\s+(?:the\s+)?(?:my\s+)?booking\b|\bbooking status\b/i;

export function fieldFromWord(w: string): string | null {
  const t = w.trim().toLowerCase();
  if (/^(service|type|mode)$/.test(t)) return "service";
  if (/^(language|lang)$/.test(t)) return "language";
  if (/^(date|day)$/.test(t)) return "date";
  if (/^(time|when)$/.test(t)) return "time";
  if (/^(contact|email|phone|number|address)$/.test(t)) return "contact";
  if (/^(duration|length|long)$/.test(t)) return "duration";
  if (/^(setting|location|where)$/.test(t)) return "setting";
  if (/^(specialty|speciality|reason)$/.test(t)) return "specialty";
  if (/^(notes?|comments?)$/.test(t)) return "notes";
  if (/^(timezone|tz|zone)$/.test(t)) return "timezone";
  return null;
}

/* R4: translations of the flow's questions live in dialog/questions.yaml.
 * English stays in the switch below, so a data file can only ADD a language. */
let flowQuestions: Record<string, Record<string, string>> | null = null;
export function loadFlowQuestions(): Record<string, Record<string, string>> {
  if (flowQuestions) return flowQuestions;
  try {
    const raw = readFileSync(
      path.join(process.cwd(), "src", "server", "assistant", "dialog", "questions.yaml"),
      "utf8",
    );
    const doc = parse(raw) as Record<string, unknown>;
    const out: Record<string, Record<string, string>> = {};
    for (const loc of ["bn", "hi"]) {
      const table = doc[loc];
      if (table && typeof table === "object") {
        out[loc] = Object.fromEntries(
          Object.entries(table as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        );
      }
    }
    flowQuestions = out;
    return out;
  } catch (err) {
    /* Never silent: a broken translation file must not look like "no
     * translations exist" — it falls back to English AND says so in the log. */
    log("flow_questions_load_error", { name: err instanceof Error ? err.name : "unknown" });
    flowQuestions = {};
    return flowQuestions;
  }
}

/* R4: "Got it: X and Y." is built by the language-pair parser. Only the lead-in
 * is translated here — the language names stay exactly as the glossary writes
 * them, because a wrong language name is a booking error, not a typo. */
const ECHO_LEAD: Record<"bn" | "hi", string> = {
  bn: "বুঝেছি:",
  hi: "समझ गया:",
};
export function localizeEcho(echo: string, locale?: "bn" | "hi"): string {
  if (!locale) return echo;
  if (!echo.startsWith("Got it:")) return echo;
  return `${ECHO_LEAD[locale]}${echo.slice("Got it:".length)}`;
}

/** Test hook: the parsed translations, without re-reading the file. */
export function loadFlowQuestionsForTest(): Record<string, Record<string, string>> {
  return loadFlowQuestions();
}

export function askText(field: string, locale?: "bn" | "hi"): string {
  if (locale) {
    const translated = loadFlowQuestions()[locale]?.[field];
    if (translated) {
      return translated.replace(
        "{tz}",
        assistantConfig.booking.defaultTimezone,
      );
    }
  }
  switch (field) {
    case "service":
      return "What do you need — an on-site, phone, or video interpreter?";
    case "language":
      return languageQuestion();
    case "date":
      return "What date works for you? (for example: tomorrow, next Monday, or 12 Dec)";
    case "time":
      return "What time should it start? (for example: 3pm or 15:00)";
    case "contact":
    case "email":
    case "phone":
      return "What's the best email or phone number to reach you?";
    case "duration":
      return "About how long will it be? (say 30 minutes or 1 hour — or say yes for 1 hour)";
    case "setting":
      return "Where's that — a clinic or hospital?";
    case "timezone": {
      const def = assistantConfig.booking.defaultTimezone;
      return `What timezone should I use? (say yes for ${def}, or name your own)`;
    }
    case "specialty":
      return "Any broad specialty or visit reason? (for example cardiology — or say skip)";
    case "notes":
      return "Anything to add? Please don't include patient names or medical record numbers. (or say skip)";
    case "cancel_id":
      return "What's the booking id? (it looks like BK-…)";
    case "cancel_contact":
      return "And the contact email or phone number on the booking?";
    case "lookup_id":
      return "What's the booking reference? (it looks like BK-XXXXXXX-1)";
    case "lookup_contact":
      return "And the contact email or phone number on the booking?";
    default:
      return "What would you like to do?";
  }
}

export function fieldLines(f: BookingFields): string[] {
  const lines: string[] = [];
  if (f.service) lines.push(`Service: ${f.service}`);
  if (f.language) lines.push(`Language: ${f.language}`);
  if (f.date) lines.push(`Date: ${formatSlot(f.date, null)}`);
  if (f.time) {
    lines.push(
      f.timezone ? `Time: ${f.time} (${f.timezone})` : `Time: ${f.time}`,
    );
  }
  if (f.durationMinutes) lines.push(`Duration: ${f.durationMinutes} minutes`);
  if (f.setting) lines.push(`Setting: ${f.setting}`);
  const c = contactOf(f);
  if (c) lines.push(`Contact: ${maskContact(c)}`);
  if (f.name) lines.push(`Name: ${f.name}`);
  if (f.specialty !== undefined) {
    lines.push(`Specialty: ${f.specialty || "none"}`);
  }
  if (f.notes !== undefined) lines.push(`Notes: ${f.notes || "none"}`);
  if (f.timezone && !f.time) lines.push(`Timezone: ${f.timezone}`);
  if (f.urgent) lines.push("Urgent: yes");
  if (f.leadTimeException) {
    lines.push("Note: inside the standard lead time (not marked urgent)");
  }
  return lines;
}

export function summaryText(f: BookingFields): string {
  const lines = fieldLines(f)
    .map((l) => `• ${l}`)
    .join("\n");
  return `Here's your booking summary:\n${lines}\n\nDoes everything look right? Reply "yes" to confirm, or tell me what to change.`;
}

export function describeFields(f: BookingFields): string {
  // fieldLines already masks the contact — debug never shows full values
  const parts = fieldLines(f);
  return parts.length > 0 ? parts.join("; ") : "none yet";
}
