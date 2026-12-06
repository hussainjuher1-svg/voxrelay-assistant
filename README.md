# VoxRelay Assistant

Conversational assistant for the VoxRelay remote-interpreting operations
platform. Next.js (App Router) + TypeScript strict + PostgreSQL 16 (Drizzle,
pgvector) + SSE streaming. Mock-first providers: everything runs with **zero
paid keys**; real models switch on through environment variables only.

## Quick start

```bash
npm install
cp .env.example .env          # set DATABASE_URL, ADMIN_TOKEN
sudo pg_ctlcluster 16 main start   # or your Postgres service
npx drizzle-kit migrate
npm run db:seed               # 11 SAMPLE documents (idempotent)
npm test
npm run dev                   # http://localhost:3000  (chat)
                              # http://localhost:3000/admin (documents)
```

## Configuring a real model (Phase 1)

Everything lives in `.env` — never hardcode keys:

| Variable | Meaning |
|---|---|
| `LLM_PROVIDER` | `auto` (default → **rules**), `rules`, `mock` (tests only), `openai-compatible`, `anthropic` |
| `LLM_API_KEY` | only for the explicit real adapters; the default `rules` provider never needs a key |
| `LLM_MODEL` | e.g. `gpt-4o-mini`, `claude-sonnet-4-5`, `llama3.1` (Ollama) |
| `LLM_BASE_URL` | OpenAI-compatible endpoint (OpenRouter/Groq/vLLM/Ollama) |

Rules enforced in code (`src/server/assistant/providers/index.ts`):

- **Default = `rules`**: a local deterministic engine (YAML intents, fuzzy
  matching, template replies). No LLM, no API key, no network calls.
- `LLM_PROVIDER=mock` is the legacy canned mock, kept for tests.
- The real adapters (`openai-compatible`, `anthropic`) require an explicit
  `LLM_PROVIDER` value + `LLM_API_KEY`; a failed call surfaces as a visible
  chat error with Retry — never a silent fallback.

Test the adapter without paying for a model:

```bash
node scripts/fake-llm-server.mjs &          # TEST ONLY fake OpenAI server
# .env: LLM_PROVIDER=openai-compatible LLM_API_KEY=sk-test-123 LLM_BASE_URL=http://127.0.0.1:8787/v1
```

## Layout

See §18 of the Master Engineering Specification: `src/app` (thin routes),
`src/server/assistant` (orchestrator, providers, prompts, …),
`src/server/ingest` (parse/chunk/embed), `src/db` (schema, seed),
`tests/` (Vitest).

## Sample content

All seeded documents are clearly titled **(SAMPLE)** — placeholder text, not
VoxRelay policy. The chat header repeats this.

## Known limitations

- Gate/router thresholds are placeholders until calibrated on the dev set.
- Embeddings run on the deterministic mock (non-semantic) until a real
  embedding provider is configured.
- No rate limiting / retention purge yet (milestone M8).
