import { describe, expect, it } from "vitest";
import {
  isAllowedFile,
  parseFile,
  extensionOf,
  ALLOWED_EXTENSIONS,
} from "@/server/ingest/parse";

describe("file allow-list (§9)", () => {
  it("accepts the four allowed extensions", () => {
    expect([...ALLOWED_EXTENSIONS]).toEqual([".pdf", ".docx", ".md", ".txt"]);
    expect(isAllowedFile("a.md", "text/markdown").ok).toBe(true);
    expect(isAllowedFile("a.txt", "text/plain").ok).toBe(true);
    expect(
      isAllowedFile(
        "a.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ).ok,
    ).toBe(true);
    expect(isAllowedFile("a.pdf", "application/pdf").ok).toBe(true);
  });

  it("rejects executables and mismatched MIME", () => {
    expect(isAllowedFile("a.exe", "application/x-msdownload").ok).toBe(false);
    expect(isAllowedFile("a.md", "application/pdf").ok).toBe(false);
    expect(isAllowedFile("noext", "text/plain").ok).toBe(false);
  });

  it("tolerates empty MIME (browsers sometimes omit it)", () => {
    expect(isAllowedFile("a.md", "").ok).toBe(true);
  });

  it("extracts lowercase extensions", () => {
    expect(extensionOf("Policy.MD")).toBe(".md");
    expect(extensionOf("noext")).toBe("");
  });
});

describe("parseFile (§9)", () => {
  it("parses markdown as-is", async () => {
    const bytes = new TextEncoder().encode("# Hello\n\nWorld");
    const r = await parseFile("a.md", "text/markdown", bytes);
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("# Hello");
    expect(r.format).toBe("md");
  });

  it("parses plain text", async () => {
    const bytes = new TextEncoder().encode("plain content here");
    const r = await parseFile("a.txt", "text/plain", bytes);
    expect(r.text).toBe("plain content here");
    expect(r.format).toBe("txt");
  });

  it("returns an error for an empty file (never index nothing)", async () => {
    const r = await parseFile("a.txt", "text/plain", new Uint8Array());
    expect(r.text).toBe("");
    expect(r.error).toMatch(/empty/i);
  });

  it("returns a clear error for garbage PDF bytes", async () => {
    const bytes = new TextEncoder().encode("this is not a pdf at all");
    const r = await parseFile("a.pdf", "application/pdf", bytes);
    expect(r.text).toBe("");
    expect(r.error).toBeTruthy();
    expect(r.error).toMatch(/pdf/i);
  });

  it("parses a generated DOCX via mammoth", async () => {
    const { generateDocxFixture } = await import("./fixtures/docx");
    const bytes = generateDocxFixture("Hello from the DOCX fixture");
    const r = await parseFile(
      "a.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      bytes,
    );
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("Hello from the DOCX fixture");
    expect(r.format).toBe("docx");
  });
});
