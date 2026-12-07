import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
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
    /* P0: optimistic concurrency for topicTrail. Two tabs (or a retried turn)
     * that load the same conversation both write dialog state; without a
     * version the later write silently erases the earlier one — a booking slot
     * captured in one tab disappears when the other tab saves. Every state
     * write is `WHERE id = $1 AND state_version = $2` and bumps the version. */
    stateVersion: integer("state_version").notNull().default(0),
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
    /** Volunteered by the user only (§12). Never stored in the clear (R1). */
    contactEncrypted: text("contact_encrypted"),
    contactHash: text("contact_hash"),
    contactMasked: text("contact_masked"),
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
// Phase R1 — bookings (was data/bookings.json), notifications, admin, audit
// ---------------------------------------------------------------------------

export const bookingStatusEnum = pgEnum("booking_status", [
  "submitted",
  "assigned",
  "cancelled",
]);

/**
 * A booking request. `contact` is never stored in the clear:
 *   contactEncrypted — AES-256-GCM ciphertext (`v1:<iv>:<tag>:<data>`)
 *   contactHash      — HMAC-SHA256 of the normalised contact, for lookup
 * Double confirmation is impossible at the database level:
 *   - `reference` is unique
 *   - `idempotency_key` is unique (one key per conversation confirmation)
 *   - a partial unique index forbids two live bookings on the same slot
 */
export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** the public booking reference the user sees (BK-XXXX-1) */
    reference: text("reference").notNull(),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    service: text("service").notNull(),
    language: text("language").notNull(),
    languageOnRequest: boolean("language_on_request").notNull().default(false),
    date: text("date").notNull(),
    time: text("time").notNull(),
    durationMinutes: integer("duration_minutes"),
    contactEncrypted: text("contact_encrypted").notNull(),
    contactHash: text("contact_hash").notNull(),
    /** masked form for lists (r•••@example.com / 0•••678) */
    contactMasked: text("contact_masked").notNull(),
    name: text("name"),
    setting: text("setting"),
    specialty: text("specialty"),
    notes: text("notes"),
    timezone: text("timezone"),
    urgent: boolean("urgent").notNull().default(false),
    status: bookingStatusEnum("status").notNull().default("submitted"),
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("bookings_reference_uq").on(t.reference),
    uniqueIndex("bookings_idempotency_uq").on(t.idempotencyKey),
    uniqueIndex("bookings_live_slot_uq")
      .on(t.date, t.time)
      .where(sql`status <> 'cancelled'`),
    index("bookings_contact_hash_idx").on(t.contactHash),
    index("bookings_status_idx").on(t.status),
    index("bookings_created_at_idx").on(t.createdAt),
  ],
);

export const outboxKindEnum = pgEnum("outbox_kind", [
  "booking.created",
  "booking.cancelled",
  "handoff.created",
]);
export const outboxStatusEnum = pgEnum("outbox_status", [
  "pending",
  "sent",
  "failed",
]);

/** Transactional outbox: written in the same transaction as the row it announces. */
export const outbox = pgTable(
  "outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: outboxKindEnum("kind").notNull(),
    payload: jsonb("payload").notNull(),
    status: outboxStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    channel: text("channel"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    /* R6 watchdog: a claim is a LEASE, not a lock held for the whole pass. A
     * worker that dies mid-send leaves locked_at behind; the watchdog releases
     * the row when the lease is older than OUTBOX_LEASE_MS instead of letting
     * it sit claimed forever. */
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    lockedBy: text("locked_by"),
  },
  (t) => [
    index("outbox_status_next_idx").on(t.status, t.nextAttemptAt),
    index("outbox_created_at_idx").on(t.createdAt),
    index("outbox_locked_at_idx").on(t.lockedAt),
  ],
);

/**
 * R6 — one row per running worker, written every pass.
 *
 * Without it a dead worker is invisible: rows stay pending, nothing errors, and
 * the only symptom is mail that never arrives. `beat()` writes the row,
 * `staleWorkers()` reads the ones that stopped writing.
 */
export const workerHeartbeats = pgTable("worker_heartbeats", {
  worker: text("worker").primaryKey(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  beatAt: timestamp("beat_at", { withTimezone: true }).notNull(),
  drains: integer("drains").notNull().default(0),
  stuckReleased: integer("stuck_released").notNull().default(0),
  meta: jsonb("meta").default(sql`'{}'::jsonb`),
});

export const adminUsers = pgTable(
  "admin_users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role").notNull().default("admin"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("admin_users_email_uq").on(t.email)],
);

export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => adminUsers.id, { onDelete: "cascade" }),
    /** sha256 of the cookie token — the token itself is never stored */
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    ip: text("ip"),
  },
  (t) => [
    uniqueIndex("admin_sessions_token_uq").on(t.tokenHash),
    index("admin_sessions_expires_idx").on(t.expiresAt),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorType: text("actor_type").notNull(), // admin | system | user
    actorId: text("actor_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("audit_log_created_at_idx").on(t.createdAt),
    index("audit_log_action_idx").on(t.action),
  ],
);

export const unknownQueue = pgTable(
  "unknown_queue",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "cascade",
    }),
    userTextRedacted: text("user_text_redacted").notNull(),
    intent: text("intent"),
    confidence: integer("confidence"),
    status: text("status").notNull().default("open"), // open | closed
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("unknown_queue_status_idx").on(t.status),
    index("unknown_queue_created_at_idx").on(t.createdAt),
  ],
);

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
export type BookingRow = typeof bookings.$inferSelect;
export type NewBookingRow = typeof bookings.$inferInsert;
export type OutboxRow = typeof outbox.$inferSelect;
export type AdminUser = typeof adminUsers.$inferSelect;
