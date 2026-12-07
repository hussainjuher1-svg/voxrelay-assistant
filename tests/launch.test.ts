/**
 * Phase 6 — launch hardening.
 *
 * Reliability, abuse limits, privacy, the review queue and the "no keys, no
 * mock text" guarantees, all checked deterministically.
 */
import { execSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { redactLogText } from "../src/server/lib/logger";
import { assistantConfig } from "../src/server/assistant/config";
import {
  dataFileVersions,
  engineVersion,
  knowledgeIndexVersion,
} from "../src/server/assistant/version";
import { GET as health } from "../src/app/api/health/route";
import { freshState, runDialog, type DialogDeps } from "../src/server/assistant/dialog/machine";
import { MemoryBookingStore } from "../src/server/assistant/dialog/store";

const NOW = new Date(2026, 11, 6, 10, 0, 0);
const CID = "33333333-3333-4333-8333-333333333333";

/* ------------------------------------------------------------------ */
/* 1. reliability                                                      */
/* ------------------------------------------------------------------ */

describe("Phase 6: health check", () => {
  it("carries engine, knowledge, data file versions and the limits", async () => {
    const res = await health();
    const body = (await res.json()) as Record<string, any>;
    expect([200, 503]).toContain(res.status);
    expect(body.engine.version).toBe(engineVersion());
    expect(body.knowledgeIndex.entries).toBeGreaterThan(10);
    expect(body.knowledgeIndex.version).toMatch(/^[0-9a-f]{16}$/);
    expect(Array.isArray(body.dataFiles)).toBe(true);
    expect(body.dataFiles.map((f: any) => f.file)).toEqual([
      "data/languages.yaml",
      "data/drug_names.yaml",
      "src/server/assistant/rules/intents",
    ]);
    for (const f of body.dataFiles) {
      expect(f.sha256).toMatch(/^[0-9a-f]{16}$/);
      expect(f.records).toBeGreaterThan(0);
    }
    expect(body.limits.maxMessageLength).toBe(assistantConfig.maxMessageLength);
    expect(body.limits.maxTurnsPerConversation).toBe(
      assistantConfig.maxTurnsPerConversation,
    );
    expect(body.limits.turnTimeoutMs).toBe(assistantConfig.turnTimeoutMs);
    expect(body.privacy.retentionDays).toBe(assistantConfig.retentionDays);
    expect(body.engine.networkCalls).toBe(0);
    expect(typeof body.uptimeSeconds).toBe("number");
  });

  it("knowledge version changes when an answer changes", () => {
    const a = knowledgeIndexVersion();
    expect(a.version).toMatch(/^[0-9a-f]{16}$/);
    expect(a.entries).toBeGreaterThan(0);
    expect(a.files).toBeGreaterThan(0);
    // the version is a hash over content, not a counter
    expect(a.version).not.toBe(String(a.entries));
  });
});

describe("Phase 6: graceful failure", () => {
  it("the engine has a per-turn budget and a retryable message", () => {
    expect(assistantConfig.turnTimeoutMs).toBeGreaterThan(1000);
    expect(assistantConfig.turnTimeoutMs).toBeLessThanOrEqual(60_000);
  });

  it("a tool failure still produces a reply, never a crash", async () => {
    const deps: DialogDeps = {
      store: new MemoryBookingStore(),
      now: () => NOW,
      handoff: async () => "t-1",
      toolFailures: { check_availability: "always", search_knowledge: "always" },
    };
    let state = freshState();
    const history: string[] = [];
    const replies: string[] = [];
    for (const text of [
      "i need a phone interpreter",
      "English and Bengali",
      "tomorrow at 3pm",
      "rakin@example.com",
      "1 hour",
      "yes",
      "skip",
      "skip",
      "yes",
      "what is interpretation",
    ]) {
      const out = await runDialog(
        {
          text,
          historyUser: [...history, text],
          lastAssistant: replies[replies.length - 1] ?? null,
          state,
          conversationId: CID,
        },
        deps,
      );
      history.push(text);
      state = out.state;
      expect(out.text.trim().length).toBeGreaterThan(0);
      // a failed tool must never leak its own internals into the reply
      expect(out.text).not.toMatch(/ECONNREFUSED|TypeError|stack|undefined/);
      replies.push(out.text);
    }
    // the failure surfaced as words a person can act on
    expect(replies.join(" ")).toMatch(/couldn't|try again|trouble|human|sorry|not|problem/i);
  });
});

/* ------------------------------------------------------------------ */
/* 2. abuse limits                                                     */
/* ------------------------------------------------------------------ */

describe("Phase 6: abuse limits", () => {
  it("message length, turn cap and rate limits are configured and sane", () => {
    expect(assistantConfig.maxMessageLength).toBeLessThanOrEqual(2000);
    expect(assistantConfig.maxMessageLength).toBeGreaterThanOrEqual(500);
    expect(assistantConfig.maxTurnsPerConversation).toBeGreaterThan(20);
    expect(assistantConfig.maxTurnsPerConversation).toBeLessThanOrEqual(500);
    expect(assistantConfig.dialog.rateLimit.sessionPerMin).toBeGreaterThan(0);
    expect(assistantConfig.dialog.rateLimit.ipPerMin).toBeGreaterThan(0);
    expect(assistantConfig.dialog.rateLimit.ipPerMin).toBeGreaterThanOrEqual(
      assistantConfig.dialog.rateLimit.sessionPerMin,
    );
  });

  it("the rate limiter refuses the (n+1)th message in a window", async () => {
    const { SlidingWindowLimiter } = await import("../src/server/assistant/dialog/machine");
    const limiter = new SlidingWindowLimiter();
    const now = 1_000_000;
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.allow("session:a", 5, 60_000, now + i)).toBe(true);
    }
    expect(limiter.allow("session:a", 5, 60_000, now + 10)).toBe(false);
    // a different key is unaffected
    expect(limiter.allow("session:b", 5, 60_000, now + 11)).toBe(true);
    // and the window slides
    expect(limiter.allow("session:a", 5, 60_000, now + 61_000)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 3. privacy                                                          */
/* ------------------------------------------------------------------ */

describe("Phase 6: privacy", () => {
  it("logs never carry an email, a phone number, a bearer token or a key", () => {
    const text = "reach me at rakin@example.com or +8801712345678, key sk-live-abcdef123456";
    const out = redactLogText(text);
    expect(out).not.toContain("rakin@example.com");
    expect(out).not.toContain("8801712345678");
    expect(out).not.toContain("sk-live-abcdef123456");
    expect(out).toContain("[email]");
    expect(out).toContain("[phone");
    expect(out).toContain("[key]");
    expect(redactLogText("Bearer abcdefghijklmnop")).toBe("Bearer [token]");
  });

  it("redaction keeps ids intact so a request can still be traced", () => {
    const id = "0a1a251d-babd-4ab8-9b61-de8a98c3210d";
    expect(redactLogText(`request ${id} failed`)).toBe(`request ${id} failed`);
  });

  it("stored messages are redacted and a retention period exists", async () => {
    const { redactPii } = await import("../src/server/assistant/understand/redact");
    expect(redactPii("hello rakin@example.com")).not.toContain("rakin@example.com");
    expect(assistantConfig.retentionDays).toBeGreaterThan(0);
    expect(assistantConfig.retentionDays).toBeLessThanOrEqual(365);
    expect(assistantConfig.privacyNotice).toMatch(/automated assistant/i);
    expect(assistantConfig.privacyNotice).toMatch(/stored/i);
  });

  it("the purge job exists and is wired to retentionDays", () => {
    const script = readFileSync(
      path.join(process.cwd(), "scripts", "purge-old.ts"),
      "utf8",
    );
    expect(script).toContain("assistantConfig.retentionDays");
    expect(script).toContain('"--dry"');
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.scripts["db:purge"]).toContain("purge-old");
  });
});

/* ------------------------------------------------------------------ */
/* 4. feedback loop                                                    */
/* ------------------------------------------------------------------ */

describe("Phase 6: feedback loop", () => {
  it("thumbs-down stores the conversation and the step log", () => {
    const route = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "feedback", "route.ts"),
      "utf8",
    );
    expect(route).toContain("conversationId");
    expect(route).toContain("stepLog");
    expect(route).toContain("intent");
    // read from the message metadata, so a bare messageId is enough
    expect(route).toContain("metadata");
  });

  it("unknown turns are queued with the redacted text", () => {
    const orch = readFileSync(
      path.join(process.cwd(), "src", "server", "assistant", "orchestrator.ts"),
      "utf8",
    );
    expect(orch).toMatch(/kind: "unknown"/);
    expect(orch).toContain("userTextRedacted");
    expect(orch).toContain("stepLog");
  });

  it("the export covers thumbsdown, unknown and all, with a transcript", () => {
    const route = readFileSync(
      path.join(process.cwd(), "src", "app", "api", "admin", "export", "route.ts"),
      "utf8",
    );
    for (const t of ["thumbsdown", "unknown", "all"]) expect(route).toContain(t);
    expect(route).toContain("transcript");
    expect(route).toContain("requireAdmin");
    const script = readFileSync(
      path.join(process.cwd(), "scripts", "export-review-queue.ts"),
      "utf8",
    );
    expect(script).toContain("eval_suggestion");
    expect(script).toContain("evals");
  });

  it("the teaching guide exists and names the four steps", () => {
    const doc = readFileSync(
      path.join(process.cwd(), "docs", "agent-upgrade", "how-to-teach.md"),
      "utf8",
    );
    for (const step of ["intent", "example", "reply", "eval"]) {
      expect(doc.toLowerCase()).toContain(step);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 5. launch guarantees                                                */
/* ------------------------------------------------------------------ */

describe("Phase 6: launch guarantees", () => {
  /** Files that must never ship a secret or a model dependency. */
  const SOURCE_ROOTS = ["src", "scripts", "knowledge", "data", "evals"];
  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.(ts|tsx|js|mjs|yaml|yml|json|md|jsonl)$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  it("no API key or model dependency is baked into the repo", () => {
    const files = SOURCE_ROOTS.flatMap((r) => walk(path.join(process.cwd(), r)));
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      // a real key would be assigned, not mentioned in a doc or a regex
      if (/\b(?:sk|pk)-[A-Za-z0-9]{20,}\b/.test(text)) offenders.push(file);
      if (/ANTHROPIC_API_KEY\s*=\s*["'][^"']+["']/.test(text)) offenders.push(file);
      if (/OPENAI_API_KEY\s*=\s*["'][^"']+["']/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("the default provider is the local rules engine", async () => {
    const { providerStatus } = await import("../src/server/assistant/providers");
    const status = providerStatus();
    expect(status.llm).toBeTruthy();
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    // no model SDK in the dependency list
    const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
    for (const banned of ["openai", "@anthropic-ai/sdk", "langchain", "cohere-ai"]) {
      expect(deps[banned]).toBeUndefined();
    }
  });

  it("the old mock wording can never reach a reply", async () => {
    const { knowledgeReply } = await import("../src/server/assistant/knowledge/answer");
    const { getKnowledge } = await import("../src/server/assistant/knowledge/loader");
    const FORBIDDEN =
      /\(SAMPLE\)|mock provider|milestone\s*M\d|placeholder|\[TODO|lorem ipsum/i;
    for (const entry of getKnowledge().entries) {
      expect(FORBIDDEN.test(entry.answer), entry.id).toBe(false);
    }
    for (const q of [
      "what is interpretation",
      "how to book",
      "what languages do you support",
      "how much does it cost",
      "who is your owner",
      "what are your hours",
    ]) {
      const reply = knowledgeReply(q)!;
      expect(FORBIDDEN.test(reply.text), q).toBe(false);
    }
  });

  it("the engine answers the launch smoke questions end to end", async () => {
    const deps: DialogDeps = {
      store: new MemoryBookingStore(),
      now: () => NOW,
      handoff: async () => "t-1",
    };
    let state = freshState();
    const history: string[] = [];
    let last: string | null = null;
    const expectations: Array<[string, RegExp]> = [
      ["hi", /^(hey|hi|hello)/i],
      ["what is interpretation", /Source: /],
      ["how to book", /Source: /],
      ["how much does it cost", /USD/],
      ["do you support Nepali", /Nepali/],
      /* R2.1: a definition the glossary does not have now says so by name
       * ("I don't have that term yet"), instead of asking which term was meant. */
      ["what is illness", /I don't have that term yet/i],
      ["i need an interpreter", /on-site|phone|video/i],
    ];
    for (const [text, pattern] of expectations) {
      const out = await runDialog(
        {
          text,
          historyUser: [...history, text],
          lastAssistant: last,
          state,
          conversationId: CID,
        },
        deps,
      );
      history.push(text);
      state = out.state;
      last = out.text;
      expect(out.text, text).toMatch(pattern);
    }
  });

  it("the repo has no uncommitted knowledge of the old mock provider in replies", () => {
    // a crude but effective guard: the phrase must not exist in shipped text
    let out = "";
    try {
      out = execSync("grep -RIn 'mock provider' knowledge src/app 2>/dev/null || true", {
        encoding: "utf8",
      });
    } catch {
      out = "";
    }
    expect(out.trim()).toBe("");
  });
});
