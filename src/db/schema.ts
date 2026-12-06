import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { EMBEDDING_DIM } from "../server/assistant/config";

// ---------------------------------------------------------------------------
// Enums (§8 — names are normative)
// ---------------------------------------------------------------------------

export const documentCategoryEnum = pgEnum("document_category", [
  "platform_policy",
  "pricing",
  "booking",
  "interpreter_guide",
  "ethics",
  "glossary",
  "faq",
  "legal_terms",
  "other",
]);

export const documentVisibilityEnum = pgEnum("document_visibility", [
  "public",
  "internal",
]);

export const documentStatusEnum = pgEnum("document_status", [
  "draft",
  "processing",
  "active",
  "superseded",
  "failed",
]);

export const messageRoleEnum = pgEnum("message_role", ["user", "assistant"]);

export const messageModeEnum = pgEnum("message_mode", [
  "social",
  "platform_fact",
  "domain",
  "general",
  "refuse_live",
  "refuse_advice",
  "phi_risk",
  "handoff",
  "correction",
]);

export const evidenceGateEnum = pgEnum("evidence_gate", [
  "strong",
  "weak",
  "none",
]);

// ---------------------------------------------------------------------------
// Custom column types
// ---------------------------------------------------------------------------

/** PostgreSQL tsvector (full-text search vector). */
const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => "tsvector",
});

// ---------------------------------------------------------------------------
// Tables (§8)
// ---------------------------------------------------------------------------

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    title: text("title").notNull(),
    category: documentCategoryEnum("category").notNull(),
    language: text("language").notNull(),
    visibility: documentVisibilityEnum("visibility").notNull().default("public"),
    version: integer("version").notNull().default(1),
    status: documentStatusEnum("status").notNull().default("draft"),
    supersedesId: uuid("supersedes_id").references(
      (): AnyPgColumn => documents.id,
    ),
    sourceUrl: text("source_url"),
    contentHash: text("content_hash"),
    effectiveDate: timestamp("effective_date", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("documents_status_visibility_language_idx").on(
      t.status,
      t.visibility,
      t.language,
    ),
  ],
);

export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    headingPath: text("heading_path"),
    content: text("content").notNull(),
    contentForEmbedding: text("content_for_embedding").notNull(),
    tokenCount: integer("token_count"),
    language: text("language"),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
    /** Generated tsvector over content; FTS configuration is 'simple' (§6.3). */
    tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector('simple', content)`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("chunks_embedding_idx").using(
      "hnsw",
      t.embedding.op("vector_cosine_ops"),
    ),
    index("chunks_tsv_idx").using("gin", t.tsv),
    index("chunks_document_id_idx").on(t.documentId),
  ],
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sessionId: text("session_id").notNull(),
    locale: text("locale"),
    summary: text("summary"),
    topicTrail: jsonb("topic_trail").default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("conversations_session_id_idx").on(t.sessionId)],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: messageRoleEnum("role").notNull(),
    /** PII-redacted content (§12). */
    content: text("content").notNull(),
    mode: messageModeEnum("mode"),
    language: text("language"),
    model: text("model"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    latencyMs: integer("latency_ms"),
    /** e.g. groundedness verification result (§10). */
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("messages_conversation_id_idx").on(t.conversationId)],
);

export const retrievalLogs = pgTable(
  "retrieval_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    originalQuery: text("original_query").notNull(),
    rewrittenQueries: jsonb("rewritten_queries").default(sql`'[]'::jsonb`),
    chunkIds: jsonb("chunk_ids").default(sql`'[]'::jsonb`),
    scores: jsonb("scores").default(sql`'[]'::jsonb`),
    gate: evidenceGateEnum("gate"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("retrieval_logs_message_id_idx").on(t.messageId)],
);

export const safetyEvents = pgTable(
  "safety_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    category: text("category").notNull(),
    action: text("action").notNull(),
    matchedRule: text("matched_rule"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("safety_events_message_id_idx").on(t.messageId)],
);

export const handoffs = pgTable(
  "handoffs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("open"),
    /** Volunteered by the user only (§12). */
    contact: text("contact"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("handoffs_conversation_id_idx").on(t.conversationId)],
);

export const feedbackKindEnum = pgEnum("feedback_kind", ["rating", "unknown"]);

export const feedback = pgTable(
  "feedback",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** Phase 6: the conversation the rating belongs to (export groups by it). */
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "cascade",
    }),
    /** 'rating' = thumbs up/down · 'unknown' = the assistant did not understand */
    kind: feedbackKindEnum("kind").notNull().default("rating"),
    /** null for kind='unknown' */
    rating: integer("rating"),
    comment: text("comment"),
    /** intent the engine chose, when there was one */
    intent: text("intent"),
    /** PII-redacted copy of the user message, for the review queue */
    userTextRedacted: text("user_text_redacted"),
    /** dialog step log at the time of the reply (tool calls, decisions) */
    stepLog: jsonb("step_log"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("feedback_conversation_id_idx").on(t.conversationId),
    index("feedback_kind_idx").on(t.kind),
    index("feedback_created_at_idx").on(t.createdAt),
  ],
);

export const glossaryTerms = pgTable(
  "glossary_terms",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    term: text("term").notNull(),
    language: text("language").notNull(),
    translations: jsonb("translations").default(sql`'{}'::jsonb`),
    definition: text("definition"),
    sourceDocumentId: uuid("source_document_id").references(
      () => documents.id,
      { onDelete: "set null" },
    ),
  },
  (t) => [index("glossary_terms_term_idx").on(t.term)],
);

// --- Evaluation (§16: cases live as JSONL in eval/cases; runs recorded here) -

export const evalCases = pgTable("eval_cases", {
  id: text("id").primaryKey(),
  language: text("language").notNull(),
  category: text("category").notNull(),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const evalRuns = pgTable("eval_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  caseSet: text("case_set").notNull(),
  provider: text("provider").notNull(),
  model: text("model"),
  metrics: jsonb("metrics"),
  gates: jsonb("gates"),
  passed: integer("passed").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// ---------------------------------------------------------------------------
// Convenience types
// ---------------------------------------------------------------------------

export type Document = typeof documents.$inferSelect;
export type NewDocument = typeof documents.$inferInsert;
export type Chunk = typeof chunks.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type Feedback = typeof feedback.$inferSelect;
export type EvalRun = typeof evalRuns.$inferSelect;
