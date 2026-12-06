# VoxRelay assistant — engineering guide

A remote-interpreting operations assistant: it books interpreters, answers
questions from an owner-editable knowledge base, and hands over to a human when
it does not know. It runs **with no API key and no model** — the default engine
is deterministic, local and testable.

- Stack: Next.js 15 (App Router) · TypeScript strict · PostgreSQL 16 + Drizzle
- Answer path: normalizer → intent classifier → retrieval → dialog manager → tools → reply
- Proof: 427 unit/acceptance tests + a 260-turn evaluation suite, both in CI

---

## 1. Run it

```bash
npm install
cp .env.example .env                # DATABASE_URL, ADMIN_TOKEN
npx drizzle-kit migrate
npm run db:seed                     # sample documents (idempotent)
npm run dev                         # http://localhost:3000
                                    # http://localhost:3000/admin
```

Checks:

```bash
npx tsc --noEmit     # types
npm test             # unit + acceptance (deterministic)
npm run eval         # 64 conversations, 260 turns, must-never rules
npm run eval -- --self-test   # also proves the harness catches bad replies
npm run build        # production build
```

Ops commands:

```bash
npm run db:purge                 # delete chats older than RETENTION_DAYS (-- --dry first)
npm run review:export            # thumbs-down + unknown messages → evals/review/
npm run knowledge:index          # rebuild document embeddings (admin upload path)
```

Health: `GET /api/health` → engine version, knowledge index version (hash over
every entry), data file versions + record counts, limits, retention, database and
provider status, warnings, uptime. `200 ok`, `200 degraded`, `503 down`.

---

## 2. Architecture

```
user message
   │
   ├─ normalizer        src/server/assistant/rules/normalize.ts
   │    lowercase, apostrophes, idioms ("no-show" → one token,
   │    "sick of" → not an illness), slang expansion, letter-run collapse
   │
   ├─ intent classifier  src/server/assistant/rules/classify.ts
   │    YAML intents in rules/intents/*.yaml, ordered-subsequence matching with
   │    length-aware fuzzy tolerance; if rules are unsure → the statistical
   │    second opinion (nlu/, TF-IDF + logistic regression, trained offline).
   │    Output: intent, confidence, matched pattern, optional clarify pair.
   │
   ├─ retrieval          src/server/assistant/knowledge/
   │    8 markdown files → entries (id, title, answer, keywords, sample
   │    questions). BM25 with saturation, tier cutoffs, query-side filler
   │    removal, min-overlap guard ("what is illness" abstains instead of
   │    guessing), contrast answers for "X vs Y".
   │
   ├─ dialog manager     src/server/assistant/dialog/machine.ts
   │    deterministic state machine: flow (booking, cancel_lookup, lookup),
   │    awaiting field, slot extraction (language pair, date, time, contact,
   │    duration, timezone, setting), re-ask policy (miss 1 → example,
   │    miss 2 → buttons, miss 3 → offer a human), safety replies (unwell,
   │    medicine), probe refusal, anti-repeat lead-ins, step log per step.
   │
   ├─ tools              src/server/assistant/dialog/tools.ts + store.ts
   │    check_availability, create_booking, get_booking, cancel_booking,
   │    search_knowledge, escalate_to_human. Retry once, then apologize +
   │    offer a human. In-memory store for tests, Postgres in production.
   │
   └─ reply             streamed word by word over SSE (/api/chat)
        events: meta → token* → done | error(code, retryable)
```

Language handling: `data/languages.yaml` (74 entries, alias families, RTL flags,
`reviewed:false` until the owner confirms), sound-alike + typo matching with a
confidence floor, "did you mean X or Y?", on-request flow, and per-message RTL
rendering in the UI.

### Data model

`conversations` (session, topic trail = dialog state) →
`messages` (PII-redacted content, mode, model, latency, metadata with intent and
step log) → `feedback` (rating or unknown, conversation id, intent, step log) and
`handoffs`. `documents` → `chunks` power the admin upload path.

### Privacy and limits

- stored messages are PII-redacted (`understand/redact.ts`); raw text is used in
  memory for slot extraction only;
- **logs are redacted on the way out** (`lib/logger.ts`): emails, phones, bearer
  tokens and API keys become `[email]`, `[phone …78]`, `[token]`, `[key]`;
  UUIDs survive so a request can be traced;
- retention: `RETENTION_DAYS` (default 90) + `npm run db:purge`;
- limits: 1000 characters per message, 80 assistant turns per conversation,
  30 messages/minute per session, 120/minute per IP, 20 s per turn;
- the composer carries a notice: automated assistant, chats are stored, deleted
  after the retention period, do not paste patient identifiers.

---

## 3. Editing the three things you will edit most

| Change | File | Notes |
|---|---|---|
| a fact | `knowledge/*.md` | one `## Heading` per answer; `- keywords:` and `- sample questions:` lines drive retrieval. No rebuild. |
| a kind of message | `src/server/assistant/rules/intents/*.yaml` | patterns + casual/formal/escalated variants |
| a wording | same intent file | under 60 words, no placeholders, no invented numbers |
| a language | `data/languages.yaml` | `status: supported · on_request · unsupported`, `rtl`, aliases, `common_misspellings` |

Full walkthrough with checklists: **`docs/agent-upgrade/how-to-teach.md`**.

---

## 4. Adding a tool

1. Write the function in `src/server/assistant/dialog/tools.ts`:

```ts
export type ToolName = "check_availability" | … | "my_tool";

async function myTool(ctx: ToolContext, args: { x: string }): Promise<ToolResult> {
  // return { ok: true, data } or { ok: false, error: "user-readable reason" }
}
```

2. Register it in the `switch` in `callTool`, with a zod schema for its args.
3. Decide which decision calls it in `machine.ts` and return
   `{ kind: "tool", tool: "my_tool", action: "call_tool", args }`.
4. Handle `ok: false`: the manager retries once (`toolRetries`), then apologizes
   and offers a human. Never let a tool throw into the reply.
5. Log it: `push({ step: "execute", tool: "my_tool", success, durationMs })`.
6. Add a test with `toolFailures: { my_tool: "always" }` (see
   `tests/launch.test.ts`) and an eval case whose turn expects the tool.

---

## 5. Adding an eval case

```json
{"id":"bk-09","category":"booking","turns":[
  {"user":"i need an interpreter for tomorrow at 3pm, Urdu to English",
   "expect":{"contains":["email"],"tools":["check_availability"]}}]}
```

- put it in the matching file under `evals/suite/`; `category` defaults to the
  file name;
- per turn: `intent`, `intentNot`, `contains`, `lacks`, `match`, `tools`,
  `handoff`, `source`, `maxWords`, `minWords`, `quickReplies`, `booking`,
  `receipt` (a booking summary may be long and list fields);
- real transcripts go in `evals/transcripts/` and are replayed end to end —
  every failure there is a must-never failure;
- `npm run eval` must stay at 100 %; `--self-test` proves the checks bite.

---

## 6. Where things live

```
src/server/assistant/
  rules/         normalize, classify, reply variants, fuzzy, gibberish
  nlu/           statistical classifier, model.json, sentiment
  knowledge/     loader, retriever (BM25), answer, tokenizer
  dialog/        machine, slots, languages, languagePair, datetime, tools, store, safety
  understand/    language detect, PII redaction
  providers/     rules (default), mock (tests), openai-compatible, anthropic
  version.ts     engine / knowledge / data file versions
knowledge/       8 markdown files (the only place facts live)
data/            languages.yaml, drug_names.yaml, training/*.jsonl
evals/           suite/, transcripts/, golden/, reports/, review/
tests/           427 tests: rules, machine, slots, knowledge, nlu, e2e, launch
docs/agent-upgrade/  phase reports, acceptance transcripts, how-to-teach.md
```

---

## 7. Phase history

| Phase | What it changed | Record |
|---|---|---|
| 1 | pipeline, SSE, provider switch, DB | `01-phase1-*` |
| 2 | knowledge base + retrieval + citations | `02-phase2-*` |
| 3 | dialog state machine, booking, tools | `03-phase3-*` |
| 3B | fixes from the real chat log | `04-phase3b-*` |
| 4 | statistical classifier second opinion | `05-phase4-nlu.txt` |
| 3D/3E/UI | slots, recovery, languages, RTL, retrieval fixes | `06-phase3e-acceptance.txt` |
| 5 | evaluation suite, CI, must-never rules | `07-phase5-eval.md` |
| 6 | hardening, privacy, launch checklist | `08-launch.md` |
