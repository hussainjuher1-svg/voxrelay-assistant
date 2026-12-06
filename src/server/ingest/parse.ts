import mammoth from "mammoth";
import { getDocumentProxy, extractText } from "unpdf";

/**
 * File parsing (§9): PDF (pdfjs via unpdf), DOCX (mammoth), MD/TXT direct.
 * Empty extracted text (e.g. scanned PDF) is an error — never index nothing.
 */

export const ALLOWED_EXTENSIONS = [".pdf", ".docx", ".md", ".txt"] as const;
export const ALLOWED_MIME_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/markdown",
  "text/plain",
  "application/octet-stream", // some browsers send this for .md/.txt
] as const;

export type ParseResult = {
  text: string;
  format: "pdf" | "docx" | "md" | "txt";
  error?: string;
};

export function extensionOf(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i >= 0 ? filename.slice(i).toLowerCase() : "";
}

export function isAllowedFile(filename: string, mime: string): {
  ok: boolean;
  reason?: string;
} {
  const ext = extensionOf(filename);
  if (!(ALLOWED_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, reason: `Extension not allowed: ${ext || "(none)"}` };
  }
  const allowedExt = {
    ".pdf": ["application/pdf"],
    ".docx": [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    ".md": [
      "text/markdown",
      "text/plain",
      "text/x-markdown",
      "application/octet-stream",
    ],
    ".txt": ["text/plain", "application/octet-stream"],
  }[ext as (typeof ALLOWED_EXTENSIONS)[number]]!;
  // Browsers sometimes omit MIME for .md/.txt — fall back to extension check.
  if (mime !== "" && !allowedExt.includes(mime)) {
    return {
      ok: false,
      reason: `MIME type "${mime}" does not match extension ${ext}`,
    };
  }
  return { ok: true };
}

export async function parseFile(
  filename: string,
  mime: string,
  bytes: Uint8Array,
): Promise<ParseResult> {
  const ext = extensionOf(filename);
  try {
    if (ext === ".pdf") {
      const pdf = await getDocumentProxy(bytes);
      const { text } = await extractText(pdf, { mergePages: true });
      const trimmed = (text ?? "").trim();
      if (!trimmed) {
        return {
          text: "",
          format: "pdf",
          error:
            "No extractable text found (scanned PDF?). OCR is out of scope; upload a text-based PDF, DOCX, MD or TXT.",
        };
      }
      return { text: trimmed, format: "pdf" };
    }
    if (ext === ".docx") {
      const result = await mammoth.extractRawText({
        buffer: Buffer.from(bytes),
      });
      const trimmed = (result.value ?? "").trim();
      if (!trimmed) {
        return {
          text: "",
          format: "docx",
          error: "DOCX contained no extractable text.",
        };
      }
      return { text: trimmed, format: "docx" };
    }
    const text = new TextDecoder("utf-8").decode(bytes).trim();
    if (!text) {
      return {
        text: "",
        format: ext === ".md" ? "md" : "txt",
        error: "File is empty.",
      };
    }
    return { text, format: ext === ".md" ? "md" : "txt" };
  } catch (e) {
    return {
      text: "",
      format:
        ext === ".pdf" ? "pdf" : ext === ".docx" ? "docx" : ext === ".md" ? "md" : "txt",
      error: `Failed to parse ${ext}: ${e instanceof Error ? e.message : "unknown error"}`,
    };
  }
}
