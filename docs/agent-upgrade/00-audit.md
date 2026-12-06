# Phase 0 — Audit: upgrading the chat to a local, no-LLM assistant

Date: 2026-12-06 · Commit at time of audit: `a3262ec` · Reporter: build agent
Scope rule for this phase: **report only — no code changes.**

---

## 1. Project layout

| Aspect | Finding |
|---|---|
| Language | TypeScript (strict), plus one plain-JS dev script (`scripts/fake-llm-server.mjs`) |
| Framework | Next.js 15.5 (App Router), React 19 |
| Backend | Next.js route handlers (`src/app/api/**`) + pure modules in `src/server/**` (no separate server) |
| Database | PostgreSQL 16 + pgvector 0.8.7, Drizzle ORM 0.44, `postgres` (postgres.js) driver |
| Validation | Zod 3 · Streaming: SSE (`text/event-stream`) |
| Package manager | npm (`package-lock.json`) · Runtime: Node 20.20.2 |
| Run | `npm run dev` → http://localhost:3000 (chat), `/admin` (documents) |
| Tests | `npm test` (Vitest), `npm run typecheck` (tsc --noEmit), `npm run build` |
| DB | `npx drizzle-kit migrate`, `npm run db:seed` (11 SAMPLE docs, idempotent) |
| Layout | `src/app` (thin routes/pages), `src/components` (chat UI), `src/server/assistant` (orchestrator, providers, prompts, understand), `src/server/ingest`, `src/db`, `tests/` |

Dependencies are minimal: `drizzle-orm mammoth next postgres react react-dom unpdf zod`
(dev: `drizzle-kit tsx typescript vitest dotenv @types/*`). **No LLM SDK is installed** —
the adapters from the previous workstream call `fetch` directly.

## 2. The provider abstraction

- **Interface** — `src/server/assistant/providers/types.ts`:
  `LLMProvider { name, model, stream(request, signal), generateStructured(request, schema, signal), getLastUsage?() }`;
  `EmbeddingProvider { embed(texts) }`; typed `ProviderError` (codes:
  `provider_not_configured | provider_auth | provider_timeout | provider_rate_limited | provider_unavailable | provider_bad_response`).
- **Mock lives** — `src/server/assistant/providers/llm/mock.ts`
  (`MockLLMProvider`). It is *category-aware* since the previous Phase 1:
  `classifyMockInput()` buckets a message into
  `greeting | name | goodnight | thanks | frustration | general` and picks one of
  ~16 canned lines by FNV-1a hash (deterministic, input-sensitive, but still
  canned — it answers small talk and never answers domain questions).
  Embeddings mock: `providers/embedding/mock.ts` (hash-based, non-semantic).
- **Selection** — `src/server/assistant/providers/index.ts` → `getLLMProvider()`
  → `resolveLLMKind()`:
  `LLM_PROVIDER=mock` → mock (explicit, logged);
  `openai-compatible` / `anthropic` → real adapter (throws `provider_not_configured`
  if `LLM_API_KEY` missing — **no silent mock fallback**);
  `auto` (default) → real if `LLM_API_KEY` set (`claude*` model → anthropic),
  else mock (logged once as `provider.mock_active`).
- **Why the mock is chosen right now** — `.env` has `LLM_PROVIDER=auto` and
  **`LLM_API_KEY` empty** → `auto` resolves to mock. Health endpoint confirms:
  `providers.llm = { name: "mock", model: "gpt-4o-mini" }`.
- **Note:** real adapters (`openai-compatible.ts`, `anthropic.ts`) exist from the
  previous workstream and are unit-tested, but per the new program they are
  out of scope / unused. They are *not* selected without a key, so they do not
  affect the no-LLM path.

## 3. Chat pipeline, end to end (files + functions)

1. **UI send** — `src/components/chat.tsx`
   `send(text)` → optimistic user + empty assistant bubbles →
   `fetch POST /api/chat` `{message, conversationId?, locale}` → reads
   `response.body` with a `ReadableStream` reader, splits on `\n\n`, each block
   parsed by `parseSseBlock()` and dispatched by the inline `handleEvent()`
   (`meta` stores conversationId in localStorage; `token` appends to the last
   bubble; `replace` swaps text (groundedness hook, unused so far); `done`
   finishes; `error` → banner + failed bubble + Retry). After `done` it
   re-fetches history (`loadHistory`) to pick up server message ids.
2. **API route** — `src/app/api/chat/route.ts` → `POST(req)`
   Zod `BodySchema` (message ≤ 1000 chars), session cookie
   (`readSessionCookie`/`newSessionCookie` from orchestrator), builds a
   `ReadableStream` that forwards each `AssistantEvent` as
   `event: <type>\ndata: <json>\n\n`; sets `text/event-stream` headers.
3. **Orchestrator** — `src/server/assistant/orchestrator.ts` →
   `async function* runAssistant(input)`
   `assertValid` → `detectLanguage` → `redactPii` → `findOrCreateConversation`
   → yields `meta` → `loadHistory()` (full history, loaded *before* persisting
   the current turn) → insert user message → `getLLMProvider()` → builds
   `llmMessages = [system SYSTEM_PROMPT_V1, ...history, current]` →
   `provider.stream({messages, temperature})` → yields `token` chunks →
   inserts assistant message (tokens, latency, model) → yields `done`;
   `catch` maps `AssistantError`/`ProviderError` to `error` events.
4. **Provider** — mock: `MockLLMProvider.stream()` classifies the last user
   message and yields its canned reply word-by-word (12 ms delay for stream feel).
5. **Streaming → UI** — route `send()` → SSE → `handleEvent` token append →
   re-render (ARIA live region in `chat.tsx`).

SSE event vocabulary (typed in `orchestrator.ts`):
`meta | token | citations | replace | done | error`.
**`citations` is defined but never emitted and never handled in the UI** (gap).

## 4. History and per-conversation session state

- **Storage** — Postgres via Drizzle (`src/db/schema.ts`):
  - `conversations`: `id, session_id (from cookie), locale, summary (text),
    topic_trail (jsonb, default []), created_at`.
  - `messages`: `id, conversation_id (FK cascade), role (user|assistant),
    content (PII-redacted), mode (9-value enum), language, model,
    prompt/completion tokens, latency_ms, metadata (jsonb), created_at`.
  - Indexes: btree on `conversation_id`, `session_id`.
- **Reads/writes today** — `runAssistant` inserts both message rows;
  `GET /api/conversations/:id` returns the full transcript; `loadHistory()`
  feeds the last turn's context. `summary` and `topic_trail` are **never
  written** (only initialized to `[]` at conversation creation).
- **Can session state (e.g. a booking in progress) be stored per conversation?**
  **Yes, with no schema change, via `conversations.topic_trail` (jsonb)** —
  it is a free JSON slot read/writable through existing Drizzle code. The
  spec's intent for it is "list of topics, not data", so a booking draft would
  either stretch that field (ASSUMPTION to declare) **or** we add a dedicated
  `conversations.state` jsonb column via a one-step Drizzle migration
  (preferred for reviewability; `drizzle-kit generate` + `migrate` is already
  routine). Nothing in the schema blocks a state machine.

## 5. Existing booking / interpreter / language / availability / user code

**None. Honest inventory of what exists:**

- No `bookings`, `interpreters`, `availability`, or `users` tables (11 tables:
  documents, chunks, conversations, messages, retrieval_logs, safety_events,
  handoffs, feedback, glossary_terms, eval_cases, eval_runs).
- No booking API, no availability logic, no interpreter roster.
- Auth/users are explicitly out of scope (host app owns them, per spec).
- Adjacent surface only:
  - starter chip "How do I book an interpreter?" (chat UI, currently gets a canned reply);
  - seed doc `src/db/seed-docs/booking-basics.md` + `cancellation-policy.md` (SAMPLE prose, not logic);
  - `handoffs` table + `POST /api/handoff` (human handoff, not booking);
  - admin document CRUD (knowledge base management, not bookings).
- **Any booking flow must be built new** (state machine + storage + tools),
  and all operational facts (fees, hours, availability) must be
  `[TODO: confirm with owner]` or clearly-labelled SAMPLE — never invented.

## 6. Content that can feed a knowledge base

| Source | State |
|---|---|
| `src/db/seed-docs/*.md` (11 files) | SAMPLE-labelled: booking, cancellation, languages, pricing, ethics, modes, glossary, escalation, medical terminology, hospital workflow, conversation phrases |
| `sources/source-registry.json` | provenance (id, file, category, phase, license) for every seed doc |
| `chunks` table | **Already populated**: 11 active docs → chunks with `content`, `tsv` (generated tsvector, GIN index), `content_for_embedding`, mock embeddings (non-semantic) |
| `README.md` | setup + provider env docs |
| Admin UI `/admin` | upload/list/reindex/delete; upload path ready for owner-supplied docs |
| Not present | real VoxRelay policy docs, marketing copy, `eval/` corpus (spec §16 not built yet) |

Retrieval building blocks already exist but are **not wired into chat**:
hybrid SQL skeleton (vector + `websearch_to_tsquery('simple', …)` + RRF) was
specified but the search module itself is **not yet implemented** (M3 never
ran); what exists is the schema/indexes and the ingest side.

## 7. What "Talk to a human" does today

`src/components/chat.tsx` → `sendHandoff()` → `POST /api/handoff`
`{conversationId?, reason: "user_requested"}` → creates a conversation if
needed → inserts a row in `handoffs` (`status: "open"`, `contact` only if the
user volunteers it) → button flips to **"Ticket raised ✓"**.
It is a DB row only: no notification, no email, no admin view reads it yet
(`GET /api/admin/unanswered` etc. were never built). Structured log:
`{"event":"handoff.created", …}`.

## 8. Existing tests

`npm test` → **79 tests / 8 files, all passing** (last run at `a3262ec`):

| File | # | What |
|---|---|---|
| `tests/llm-providers.test.ts` | 18 | adapters (stubbed fetch): SSE parse, full-history payload, 401/503/ retry, selection rules, mock categories |
| `tests/chunk.test.ts` | 13 | chunking: heading_path, table/list atomicity, 500–800 tokens, 10–15% overlap, cleaning |
| `tests/understand.test.ts` | 11 | PII redaction, over-strip trap, language detection (en/bn/ar) |
| `tests/parse.test.ts` | 9 | file allow-list, md/txt/empty/garbage-pdf, generated DOCX fixture |
| `tests/providers.test.ts` | 9 | mock determinism, no-platform-fact check, embeddings |
| `tests/config.test.ts` | 7 | thresholds/limits live in config, calibration honesty |
| `tests/db.test.ts` | 6 | live DB: pgvector, tables, HNSW/GIN indexes |
| `tests/pipeline.test.ts` | 6 | live DB: ingest, idempotency, versioning/supersede, re-index |

Coverage gaps: no HTTP-level tests of `/api/chat`, no UI tests, no eval set,
no tests for `citations`/`replace` events, no booking (doesn't exist).

## 9. Milestone markers and related TODOs

- Git history: `M0 baseline → M1 chat → M2 ingestion → Phase 1 real providers`.
- **The "milestone M4" string no longer exists in code** — it lived in the old
  provider stubs ("lands in milestone M4") and was replaced when the real
  adapters were added. Grep confirms: no `M4` in `src/`.
- Remaining markers: `README.md` mentions **M8** (rate limiting + retention
  purge not built); spec milestones not yet run: **M3 (retrieval), M5 (router/safety/social),
  M6 (groundedness), M7 (eval)** — the eval tables exist, `eval/` does not.
- **Stale copy risk:** mock `general` replies still say *"Add an LLM API key…"*
  / *"Real answering power switches on with an API key"* — contradicts the new
  no-LLM program; must be reworded when Phase 1 lands.
- `ASSUMPTION` markers live in `src/server/assistant/config.ts`
  (gate/router thresholds `uncalibrated` until an eval set exists).

---

## Plan for Phases 1–6 (provisional — owner issues phases one at a time)

| Phase | Goal (as understood) | Likely files | Risks |
|---|---|---|---|
| **1. Local reply engine for the chat log** | Deterministic intent detection (rules + fuzzy matching) + template banks answer "how are you / your name / bro / what'up / good night / you are dumb" with distinct, relevant, non-canned-per-input replies | **new** `src/server/assistant/router/rules.ts` (or `persona/templates.ts` per spec §14); `providers/llm/mock.ts` (retire/absorb `classifyMockInput`); `orchestrator.ts` (route before provider) | Overlap with existing `classifyMockInput` — must consolidate, not duplicate; keep mock as last-resort fallback only |
| **2. Tone & frustration rules** | Personality/behavior rules as templates: answer-first, ≤1 follow-up, no menus, apology-once for insults, typo tolerance (fuzzy match) | template bank files; `config.ts` (thresholds) | Fuzzy matching false-positives on short strings ("bro"); multilingual (bn/ar) greetings need script-aware rules |
| **3. Knowledge answering with citations** | Local keyword retrieval (BM25/TF-IDF over existing `chunks.tsv` + JS scoring) → template answer built **only** from top chunks with `[S1]`-style citations; none → handoff offer | **new** `src/server/assistant/retrieval/search.ts`; `orchestrator.ts`; `chat.tsx` (citation chips — `citations` event is defined but unhandled); maybe `config.ts` thresholds | Mock embeddings are non-semantic → lexical path must carry quality; Postgres FTS is `simple` config (no stemming); must never state uncited facts (spec truth model) |
| **4. Multi-step booking agent** | State machine per conversation (collect language → date/time → type → contact → confirm), tools behind a clean interface (create booking, check availability, handoff), step logging, max-step guard | **new** `src/server/assistant/agent/*` (steps, tools); **migration** for `conversations.state` (or `bookings` table); `orchestrator.ts`; `chat.tsx` (inline prompts) | **No booking backend exists** — availability/fees must be `[TODO: confirm with owner]` or SAMPLE-labelled; where to persist draft (topic_trail vs new column) needs an ASSUMPTION call |
| **5. Evaluation** | Chat-log messages + booking/frustration/typos/off-topic → regression tests: relevance, no repeated canned text, no invented facts, handoff when stuck | **new** `eval/` JSONL or `tests/agent-eval.test.ts`; `npm run eval` script | "Relevance" assertions without an LLM are heuristic — thresholds must be conservative and honest |
| **6. (TBD by owner)** | Likely hardening/polish: rate limits, retention purge, a11y pass, README finalization (spec M8), remove stale "API key" copy | `config.ts`, route handlers, `README.md`, `chat.tsx` | Scope depends on owner's phase text |

Cross-cutting risks: (a) previous workstream added real-LLM adapters — this
program must **not** activate them (they already stay inactive without a key;
decide later whether to leave, quarantine, or remove them); (b) all thresholds
must land in `config.ts`, never inline; (c) every operational fact stays
`[TODO: confirm with owner]` until the owner supplies it.

Files most likely to change overall: `orchestrator.ts`, `providers/llm/mock.ts`,
`components/chat.tsx`, `config.ts`, plus new `router/`+`retrieval/`+`agent/`
modules and one possible migration.
