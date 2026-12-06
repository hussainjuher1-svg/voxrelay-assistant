/**
 * All thresholds, limits and tunables for the assistant live here (§7, §10).
 * Never hard-code a threshold in a module.
 *
 * CALIBRATION: values under `gate` and `router.minConfidence` are initial
 * placeholders. They MUST be calibrated on the dev set (§16) at M7 and the
 * `calibration` block updated with the dev-set version and date. Shipping
 * gates are reported honestly even if failing.
 */

/** Embedding vector width; fixed by migration (chunks.embedding vector(dim)). */
export const EMBEDDING_DIM = Number(process.env.EMBEDDING_DIM ?? 1536);

export type CalibrationState = {
  status: "uncalibrated" | "calibrated";
  calibratedAt: string | null;
  devSet: string | null;
};

const uncalibrated = (): CalibrationState => ({
  status: "uncalibrated",
  calibratedAt: null,
  devSet: null,
});

export const assistantConfig = {
  /** §12: cap on user message length. */
  maxMessageLength: 1000,
  /** §15: turns kept verbatim + turns per rolling summary. */
  memory: {
    historyTurns: 4,
    summaryEveryTurns: 4,
  },
  retrieval: {
    /** §6.3: Reciprocal Rank Fusion constant. */
    rrfK: 60,
    vectorLimit: 40,
    ftsLimit: 40,
    fusedLimit: 20,
    /** §6.4: rerank top-N and MMR lambda (0 = max diversity, 1 = max relevance). */
    rerankTopK: 8,
    mmrLambda: 0.7,
    /** §6.6: evidence packing budget in tokens. */
    evidenceBudgetTokens: 3500,
    /** §6.2: max expansion queries (standalone, keyword, cross-language). */
    expansionMaxQueries: 3,
    /** §6.5: evidence gate thresholds — PLACEHOLDER, calibrate at M7. */
    gate: {
      strongMinCosine: 0.75,
      weakMinCosine: 0.55,
      calibration: uncalibrated(),
    },
  },
  router: {
    /** §11: below this confidence we ask one clarifying question. */
    minConfidence: 0.72, // PLACEHOLDER, calibrate at M7
    calibration: uncalibrated(),
  },
  /** §12: rate limits (per minute, per session / per IP). */
  rateLimit: {
    chatPerMinute: 20,
    adminPerMinute: 60,
  },
  /** §17: message retention. */
  retentionDays: Number(process.env.RETENTION_DAYS ?? 90),
  /** §9: upload size limit. */
  upload: {
    maxBytes: 10 * 1024 * 1024,
  },
  /** §9: chunking and embedding pipeline. */
  ingest: {
    chunkTargetMinTokens: 500,
    chunkTargetMaxTokens: 800,
    chunkOverlapPct: 12,
    embedBatchSize: 32,
    embedMaxAttempts: 3,
  },
  /** §13: per-mode sampling temperature. */
  temperature: {
    platform_fact: 0.2,
    domain: 0.2,
    social: 0.6,
    general: 0.6,
    refuse_live: 0.2,
    refuse_advice: 0.2,
    phi_risk: 0.2,
    handoff: 0.6,
    correction: 0.2,
  } as Record<string, number>,
  /** §11: provider timeouts and retry policy. */
  timeouts: {
    llmMs: 60_000,
    embeddingMs: 30_000,
    judgeMs: 60_000,
  },
  retries: {
    maxAttempts: 3,
    baseDelayMs: 500,
  },
  /** LLM output cap per request. */
  llm: {
    maxOutputTokens: 1024,
  },
} as const;

export type AssistantConfig = typeof assistantConfig;
