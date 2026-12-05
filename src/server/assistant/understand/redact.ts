/**
 * §12: stored message text is PII-redacted before persisting or logging.
 * The assistant never asks for patient identifiers; if volunteered, they are
 * redacted and never echoed back.
 *
 * ASSUMPTION (M1): initial pattern set = email addresses, phone numbers
 * (10+ digits), and explicit "patient name is ..." phrases. M5 extends and
 * hardens this with the full §12 pattern set (DOB, MRN, national IDs) plus
 * trilingual keyword sets, with regression tests.
 */

export const REDACTED_EMAIL = "[REDACTED-EMAIL]";
export const REDACTED_PHONE = "[REDACTED-PHONE]";
export const REDACTED_NAME = "[REDACTED-NAME]";
export const REDACTED_ID = "[REDACTED-ID]";

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
// Phone: sequences of 10+ digits with common separators
const PHONE_RE = /(?:\+?\d[\d\s().-]{8,}\d)/g;
// Explicit volunteered names
const PATIENT_NAME_RE =
  /\b(?:patient|client|resident)\s*(?:'s)?\s*name\s*(?:is|:)\s*[\w][\w\s.'-]{0,60}/gi;
// Date of birth phrasing
const DOB_RE =
  /\b(?:dob|date\s+of\s+birth|born\s+on)\s*(?:is|:)?\s*[\d]{1,2}[/-][\d]{1,2}[/-][\d]{2,4}\b/gi;
// Common ID phrasings (medical record number, national ID)
const ID_RE =
  /\b(?:mrn|medical\s+record\s*(?:number|no\.?|#)?|national\s+id|nid|ssn|social\s+security\s*(?:number|no\.?|#)?)\s*(?:is|:)?\s*[\w-]{3,}/gi;

export function redactPii(text: string): string {
  return text
    .replace(PATIENT_NAME_RE, REDACTED_NAME)
    .replace(DOB_RE, (m) => m.replace(/[\d/-]+$/, REDACTED_ID))
    .replace(ID_RE, (m) => m.replace(/[\w-]{3,}$/, REDACTED_ID))
    .replace(EMAIL_RE, REDACTED_EMAIL)
    .replace(PHONE_RE, (m) => {
      const digits = m.replace(/\D/g, "");
      // Avoid eating plain numbers/years: only redact 10+ digit runs
      return digits.length >= 10 ? REDACTED_PHONE : m;
    });
}

/** True when redaction changed the text (useful for logging/tests). */
export function redactPiiChanged(original: string, redacted: string): boolean {
  return original !== redacted;
}
