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
npm run eval                  # deterministic evaluation suite (Phase 5)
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

## Knowledge base (Phase 2)

The assistant answers VoxRelay questions ("what is interpretation",
"how to book") from plain Markdown files in `knowledge/` — local BM25
retrieval with fuzzy typo matching and a synonym map, no LLM and no
network calls.

### How to edit the knowledge base

1. Edit or add a file in `knowledge/` — one topic per file, `.md`.
2. Front matter (required): `id` (must match the file name), `title`
   (shown as the `Source:` line), `tags`, `keywords`, `last_reviewed`.
3. Each `## Heading` section is one answer entry: 1–4 short sentences
   written as the final reply the user sees, then a `- keywords:` line
   and a `- sample questions:` line (both required, comma-separated).
4. Only write facts that already exist in this repository; anything
   unconfirmed must say `[TODO: confirm with owner]`.
5. Save — the server re-indexes automatically whenever the files change
   (mtime check on every request). To validate and print the index:
   `npm run knowledge:index`.
6. Synonyms live in `knowledge/synonyms.yaml`: one group per line, every
   word maps to the first word of its group (booking/book/reserve/…).

Retrieval replies always end with `Source: <title>`. High confidence
answers directly; medium adds "Is that what you meant?"; low answers
"I don't have that information" plus the Talk-to-a-human offer (only for
question-like input — otherwise the intent engine replies). Greetings and
small talk never trigger retrieval.

## Dialog state machine (Phase 3)

Every reply is produced by a deterministic state machine
(`src/server/assistant/dialog/`) — no LLM anywhere:

- **Flows**: booking (service → language → date → time → contact, one
  question at a time, availability check, explicit `yes` to confirm) and
  cancellation (id + contact → confirm). Mid-flow commands: `start over`,
  `back`, `change <field>`, `continue`, bare `cancel`.
- **Session state** persists per conversation in `conversations.topicTrail`
  (JSON) — a page refresh resumes an in-progress flow.
- **Tools** (one interface, zod-validated server-side): `search_knowledge`,
  `check_availability`, `create_booking`, `get_booking`, `cancel_booking`,
  `handoff_to_human` (writes the same `handoffs` table as the Talk-to-a-human
  button).
- **Bookings** are stored in a local JSON file (`data/bookings.json`,
  gitignored) behind the `BookingStore` interface — the Phase 0 audit found
  no booking code in this repo. This is a booking *record*, not a calendar
  event: nothing here talks to Google Calendar or any external service.
  Swap in a DB table later by implementing `BookingStore` only.
- **Guardrails**: server-side arg validation, id + contact required to look
  up/cancel, rate limits per session and per IP (`DIALOG_RATE_LIMIT_SESSION`,
  `DIALOG_RATE_LIMIT_IP` env overrides, default 30/120 per minute), user text
  sanitized and treated as data.
- **Failure handling**: a failing tool retries once, then apologizes and
  hands off (raw errors are never shown); hard cap of 6 engine steps per
  message with handoff at the cap; 2 frustrations or 2 unrecognized messages
  in a row hand off with a conversation summary.
- **Debug (dev only)**: `GET /api/debug/dialog?conversationId=<uuid>` returns
  the session state and the step log (intent, action, tool, duration,
  success) of the last reply. In production this endpoint returns 404.

## Phase 3B: real-log fixes

`evals/transcripts/log-001.jsonl` (38 turns) is replayed by
`npx tsx scripts/phase3b-acceptance.ts` — it asserts intent, forbidden
text, no identical consecutive replies, and no booking mentions while
booking is excluded, printing each reply before/after
(`docs/agent-upgrade/04-phase3b-acceptance.txt`).

Behaviour fixes: the `(SAMPLE)` marker moved to the `status: sample`
front-matter flag (visible only in `/api/health` and `/api/debug/dialog`
as "N sample entries need owner review"); negation messages
("no booking", "don't need languages") exclude a topic for 4 turns;
complaint cues (profanity, "answer me", "be serious") map to a complaint
intent with an ownership + fix-question reply; repeated answers switch to
numbered steps, then a start/hand-off offer; "next/more/continue" continue
multi-part answers; capabilities offers are matched on the next message;
"i can't find it" routes to help-locating with UI paths
(`rules/data/ui-paths.yaml`); style feedback ("shorter", "step by step")
sets `session.style` and re-answers immediately; terminology requests go
to the glossary; casual/lowercase messages get casual replies; "good
night" gets a casual goodnight.

## Evaluation (Phase 5, no LLM judge)

```bash
npm run eval                  # 64 cases, 260 turns, deterministic
npm run eval -- --self-test   # adds 3 control cases that MUST fail
```

The suite replays real conversations through the real dialog machine with a
frozen clock and a seeded store. Each turn can assert the intent, required and
forbidden phrases, tool calls, handoff, the `Source:` line, length, quick
replies and whether a booking exists. On top of that, every reply must pass the
"must never" rules: no placeholder or `[TODO]` markers, no mock/provider
wording, no invented prices (every figure must exist in the knowledge base), no
prompt or configuration leaks, under 60 words, no identical consecutive reply,
no unprompted menu.

Datasets live in `evals/suite/*.jsonl` (six or more cases per category:
smalltalk, typos, faq, unknown, frustration, booking, injection,
mixed_language, long_conversation). Real transcripts live in
`evals/transcripts/*.jsonl` and are replayed end to end as regression cases —
**any failure there is a must-never failure**. Drop a new transcript in that
folder and it becomes a permanent guard on the next run.

The runner prints a per-category table, writes
`evals/reports/eval-<timestamp>.json` plus `evals/reports/latest.json`, and
exits non-zero below a 90 % pass rate or on any must-never failure. CI
(`.github/workflows/ci.yml`) runs typecheck, tests and the eval on every push.
See `docs/agent-upgrade/07-phase5-eval.md` for the before/after record.


## Bookings, notifications and admin (Phase R1)

Bookings are rows in Postgres (`bookings`), not a JSON file. `data/bookings.json`
was imported once and deleted:

```bash
npm run bookings:import            # dry run, prints what would happen
npm run bookings:import -- --apply # writes; re-running is safe (skips known references)
```

### Contacts are encrypted at rest

A booking or ticket stores a contact as three columns:

| column | content |
|---|---|
| `contact_encrypted` | `v1:<iv>:<tag>:<ciphertext>` — AES-256-GCM |
| `contact_hash` | HMAC-SHA256 of the normalised contact (lookup only) |
| `contact_masked` | `u•••@example.com` / `+880 17•• ••• 5678` — what lists and logs show |

The API and the admin page only ever see the masked value; the plaintext exists
in memory for the length of a request.

### Rotating the contact keys

`BOOKING_ENCRYPTION_KEY` can be rotated without downtime; `BOOKING_HASH_KEY`
cannot be rotated without breaking lookups (a lookup is a hash comparison), so
treat it as permanent — changing it means nobody can find an existing booking by
contact until the rows are re-hashed.

```bash
# 1. keep the old key as the decrypt fallback and add a new one
BOOKING_ENCRYPTION_KEY=<new 32 bytes>
BOOKING_ENCRYPTION_KEY_PREVIOUS=<old key>
# 2. restart, then re-encrypt every row with the new key
npm run bookings:rotate-key -- --apply     # script rewrites contact_encrypted
# 3. verify (dry run prints unmigrated rows), then drop the previous key
```

The `v1:` prefix is the algorithm version, so a future change can add `v2:` and
read both.

### Notifications (optional)

The assistant never promises a message it cannot send. With no channel
configured, a booking is saved, an `outbox` row is queued, `/api/health` says
`"status": "NOT CONFIGURED"`, and the bot says the request is “saved for the
team”.

Set either channel and the outbox worker delivers it:

```bash
# webhook
NOTIFY_WEBHOOK_URL=https://example.com/hooks/voxrelay
NOTIFY_WEBHOOK_SECRET=...            # optional, adds x-voxrelay-signature
# email
SMTP_HOST=smtp.example.com SMTP_PORT=587 SMTP_USER=... SMTP_PASS=...
NOTIFY_EMAIL_FROM=assistant@example.com NOTIFY_EMAIL_TO=team@example.com

npm run outbox:send     # one drain pass
npm run outbox:watch    # loop (cron/daemon)
```

The payload contains the **masked** contact only. Failures retry with
exponential backoff (30 s, 60 s, … max 1 h), then stay `failed` with the error
visible in the queue depth.

### Admin

```bash
npm run admin:create -- --email=you@example.com --password='a long passphrase'
```

`/admin` = login (email + password, scrypt, 8-hour HttpOnly session, rate
limited) → tickets, bookings, unknown queue, feedback and the audit log.
`/admin/documents` is the Phase 2 document manager behind the same session.
Every admin action writes an `audit_log` row with the actor’s email.
Production answers `404` to unauthenticated admin routes instead of `401`.

### Retention and “delete my data”

```bash
npm run db:purge             # dry run: per-table counts
npm run db:purge -- --apply  # delete
```

One job covers `conversations` (messages, feedback, handoffs, unknown queue and
retrieval logs cascade), `bookings`, `outbox` and `audit_log` (kept 4× longer,
`AUDIT_RETENTION_DAYS`).

A visitor can delete their own booking and chat at `/delete-my-data` with the
booking reference plus the contact they booked with — no account needed.

## Layout

See §18 of the Master Engineering Specification: `src/app` (thin routes),
`src/server/assistant` (orchestrator, providers, prompts, …),
`src/server/ingest` (parse/chunk/embed), `src/db` (schema, seed),
`tests/` (Vitest).

## Sample content

Placeholder knowledge content carries `status: sample` in its front
matter (Phase 3B) — the `(SAMPLE)` marker no longer appears in chat
replies. `/api/health` reports "N sample entries need owner review", and
the staff admin upload form still suggests titling new docs "(SAMPLE)".

## Known limitations

- Gate/router thresholds are placeholders until calibrated on the dev set.
- Embeddings run on the deterministic mock (non-semantic) until a real
  embedding provider is configured.
- No rate limiting / retention purge yet (milestone M8).
