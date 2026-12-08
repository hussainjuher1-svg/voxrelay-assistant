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
  /**
   * §3 — bounded RAG synthesis.
   *
   * Only used when an LLM provider is explicitly enabled. The bound is the
   * safety property: a model handed thirty chunks uses thirty and stops citing
   * them accurately, so the call is capped at five and floored at three. With
   * fewer than `minChunks` grounded chunks the synthesizer abstains rather than
   * answering from the model's own memory.
   */
  rag: {
    /** hard ceiling on chunks sent to the model */
    maxChunks: 5,
    /** below this many chunks, abstain instead of synthesizing */
    minChunks: 1,
    /** characters of a chunk's span kept for the prompt */
    maxChunkChars: 700,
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
  /**
   * R0: X-Forwarded-For is attacker-controlled unless a proxy sets it.
   * Set TRUST_PROXY=1 only when the deployment sits behind a proxy/CDN that
   * overwrites the header.
   */
  trustProxy: process.env.TRUST_PROXY === "1",
  /**
   * Phase 6 (launch hardening): one user turn must answer inside this budget
   * or the chat gets a clear, retryable message instead of a spinner.
   */
  turnTimeoutMs: Number(process.env.TURN_TIMEOUT_MS ?? 20_000),
  /** Phase 6: a conversation stops accepting turns after this many replies. */
  maxTurnsPerConversation: Number(process.env.MAX_TURNS ?? 80),
  /** Phase 6: user-visible notice shown under the composer. */
  privacyNotice:
    "Automated assistant — not a person. Chats are stored for quality and deleted after the retention period.",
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
  /**
   * Phase 3D booking flow hardening.
   * All [TODO] values need owner confirmation before launch.
   */
  booking: {
    /** Second language when the user names only one ("English" -> pair). */
    // [TODO: confirm default language]
    defaultLanguage: "Bengali",
    /** ISO 3166-1 alpha-2 region for parsing local phone numbers. */
    // [TODO: confirm default region]
    defaultRegion: "BD",
    /** Offered as the default timezone when the user says "yes". */
    // [TODO: confirm default timezone]
    defaultTimezone: "Asia/Dhaka",
    /** A known-valid number in the default region, shown as an example. */
    // [TODO: confirm example number]
    examplePhone: "01712345678",
    /**
     * Phase 3E (E.1): quoted when someone says they are unwell and it sounds
     * urgent. Never a substitute for local advice.
     */
    // [TODO: confirm emergency number]
    emergencyNumber: "999",
  },
  /**
   * Rules engine (Phase 1) — all thresholds for the no-LLM path.
   * Tuned against tests/rules.test.ts false-positive probes.
   */
  rules: {
    /** Minimum pattern score for an intent to win (fuzzy-only = 0.6). */
    minScore: 0.6,
    exactPatternScore: 1.0,
    fuzzyPatternScore: 0.6,
    /** Fuzzy matching tiers (see rules/fuzzy.ts). */
    fuzzy: {
      minWordLength: 3,
      maxDistanceShort: 1,
      maxDistanceLong: 2,
      maxRatio: 0.3,
    },
    /** After N frustrations/unknowns in a row, offer the human handoff. */
    escalateAfter: 2,
    /** Phase 3C: consecutive unknowns (with no knowledge answer) before handoff. */
    handoffAfter: 3,
    /** Phase 3C: gibberish inputs count toward unknown_count only every Nth turn. */
    gibberishCountEvery: 3,
    /**
     * Phase 4: statistical second opinion (TF-IDF + logistic regression).
     * The classifier is consulted only when the rules produce `unknown`.
     * minProb        — promote the classifier's top intent at/above this.
     * clarifyMinProb — both top-2 at/above this (and unknown-class low)
     *                  -> clarifying question "Did you mean X or Y?"
     * maxUnknownProb — unknown-class probability above this -> plain unknown.
     */
    nluMinProb: 0.6,
    nluClarifyMinProb: 0.2,
    nluMaxUnknownProb: 0.35,
    /** Word-by-word simulated stream delay (ms); env override for tests. */
    streamDelayMs: Number(process.env.RULES_STREAM_DELAY_MS ?? 12),
  },
  /**
   * Knowledge retrieval (Phase 2): BM25 saturation + tier cutoffs on the
   * normalized confidence raw / (raw + saturationK).
   */
  knowledge: {
    k1: 1.2,
    b: 0.75,
    saturationK: 1.5,
    high: 0.5,
    medium: 0.25,
    /** query term also in the entry title -> small relevance bonus */
    titleBonus: 1.25,
    /** previous-turn context boost */
    contextOverlapBonus: 0.25,
    contextTopBonus: 1.25,
    maxContextBoost: 1.6,
  },
  /**
   * Dialog manager (Phase 3): deterministic multi-step state machine.
   * Env overrides exist for the acceptance harness only.
   */
  dialog: {
    /** hard cap of engine iterations per user message */
    maxSteps: 6,
    /** a failing tool retries once before apologizing + handoff */
    toolRetries: 1,
    /** an invalid field value is re-asked once, then handoff */
    invalidFieldReasks: 1,
    /** Phase 3C: dialog state expires after this many minutes of inactivity. */
    stateTtlMinutes: 30,
    rateLimit: {
      /** per session (signed cookie) — unchanged by R0 */
      sessionPerMin: Number(process.env.DIALOG_RATE_LIMIT_SESSION ?? 30),
      /**
       * per client IP. R0: raised from 120 and made configurable, because a
       * whole office/NAT behind one address shares it. Only applied when the
       * deployment declares a trusted proxy (TRUST_PROXY=1); otherwise the
       * real client IP is unknowable and the IP limit is not enforced.
       */
      ipPerMin: Number(process.env.DIALOG_RATE_LIMIT_IP ?? 240),
    },
  },
} as const;

export type AssistantConfig = typeof assistantConfig;
