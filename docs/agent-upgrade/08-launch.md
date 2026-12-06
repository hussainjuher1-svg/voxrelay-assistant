# Phase 6 — hardening and launch checklist

Everything below was run on this tree (commit `HEAD` at the time of writing),
with a local Postgres 16 and the default rules engine. No API key, no network
call, no model.

```
npx tsc --noEmit              clean
npm test                      427 passed (22 files)
npm run eval                  260/260 turns, 100 %, 0 must-never failures
npm run eval -- --self-test    3/3 control cases rejected  → PASS
npm run build                 compiled successfully
```

---

## 1. Reliability

| Item | State | Evidence |
|---|---|---|
| Per-turn timeout | 20 s budget (`TURN_TIMEOUT_MS`); a stalled provider yields "That took longer than expected. Please try again." with `retryable: true` | `orchestrator.ts`, `config.turnTimeoutMs` |
| Graceful failure in the chat | every failure path emits an `error` event with a plain sentence + Retry in the UI (provider, timeout, internal, tool) | `src/app/api/chat/route.ts`, `chat.tsx` |
| Failed tool | retried once, then an apology + offer of a human — never an exception into the reply | `tests/launch.test.ts` "a tool failure still produces a reply" |
| Health check | `GET /api/health` → engine version, knowledge index version (sha256 over all 25 entries), data file versions + record counts (languages 74, drugs 40, intents 23), limits, retention, DB + pgvector, warnings, uptime | live: `status: ok` |
| Provider crash resilience | `providerStatus()` never throws; unknown provider falls back to rules | `providers/index.ts` |

Health payload, live:

```json
{"status":"ok",
 "engine":{"version":"0.1.0","provider":{"name":"rules","model":"rules-v1"},"networkCalls":0},
 "knowledgeIndex":{"version":"a7dacda8b9d6c007","entries":25,"files":8},
 "dataFiles":[{"file":"data/languages.yaml","records":74}, …],
 "limits":{"maxMessageLength":1000,"maxTurnsPerConversation":80,
           "perSessionPerMinute":30,"perIpPerMinute":120,"turnTimeoutMs":20000},
 "privacy":{"retentionDays":90,"storedMessagesRedacted":true,"logsRedactEmailsAndPhones":true},
 "warnings":["25 knowledge entries are still marked sample (owner review pending)"]}
```

## 2. Abuse limits

| Limit | Value | Enforced in |
|---|---|---|
| Max message length | 1000 characters | `assertValid` (400 `message_too_long`) + composer `maxLength` |
| Max turns per conversation | 80 assistant turns, then a polite stop + human route | `orchestrator.ts` |
| Per session | 30 messages / minute | `SlidingWindowLimiter` |
| Per IP | 120 messages / minute | `SlidingWindowLimiter` |
| Tool retries | 1 | `config.dialog.toolRetries` |

Live check: 34 rapid messages on one session → 3 rate-limited replies with the
"let's pause for a minute" sentence and the human button hint.

## 3. Privacy

| Item | State |
|---|---|
| Stored chats | PII-redacted before insert (`understand/redact.ts`); raw text is in memory only |
| Logs | redacted on the way out: emails → `[email]`, phones → `[phone …78]`, bearer → `Bearer [token]`, keys → `[key]`; UUIDs preserved so a request stays traceable |
| Retention | `RETENTION_DAYS` (default 90) + `npm run db:purge` (with `-- --dry`); messages, feedback and handoffs cascade |
| UI notice | under the composer: "Automated assistant — replies come from a bot, not a person. This chat is stored… deleted after N days. Do not paste patient names or record numbers." N is read from `/api/health` |
| Admin surfaces | `/admin` and `/api/admin/*` require `ADMIN_TOKEN`; export returns 401 without it |

## 4. UX

| Item | State |
|---|---|
| Typing indicator | three-dot `aria-label="Assistant is typing"` while the first token is pending |
| Retry on failure | per-message "Reply failed. [Retry]" and a banner Retry for stream errors |
| Source line | every knowledge answer carries `Source: <file title>` as a chip |
| Quick replies only when useful | chips only for closed sets (did-you-mean, on-request confirm, safety offer); greetings and acknowledgements return none — enforced by the eval "no unprompted menu" rule |
| Thumbs up/down | stored in `feedback` with `conversationId`, `intent` and the full **step log** (snapshotted server-side from the message metadata, so a bare message id is enough) |

Example stored thumbs-down (from a live request):

```
rating=-1 intent=unknown conversationId=6a951cdb… comment="wrong term"
stepLog: normalize → detect_intent(unknown) → update_session_state →
         choose_action(search_knowledge) → execute → check_result → build_reply
```

## 5. Feedback loop

| Item | Command |
|---|---|
| Export both queues | `npm run review:export` → `evals/review/{thumbsdown,unknown}-<date>.jsonl` |
| Unknown only | `npm run review:export -- --type=unknown` |
| Over HTTP | `GET /api/admin/export?type=thumbsdown\|unknown\|all[&format=json]` |
| Row shape | `{ user, reply, intent, stepLog, transcript, eval_suggestion }` — ready to become an intent, a knowledge entry or an eval case |
| Unknown capture | every `intent === "unknown"` turn is queued automatically with the redacted text and its step log |

Teaching guide: `docs/agent-upgrade/how-to-teach.md` — add an intent, add example
messages, add a reply, re-run the evals.

## 6. Documentation

- `docs/agent-upgrade/README.md` — architecture (normalizer → intents → classifier
  → retrieval → dialog manager → tools → reply), how to run, how to edit
  knowledge / intents / replies, how to add a tool, how to add an eval case,
  data model, privacy, phase history.
- `docs/agent-upgrade/how-to-teach.md` — the five-minute loop.
- `README.md` — quick start + evaluation section.

---

## 7. Remaining `[TODO: confirm …]` — 14 owner decisions

Nothing below is a code gap; each one is a fact only the owner can confirm, and
each already has an honest stand-in answer (no invented facts).

| # | Item | Where | What the assistant says today |
|---|---|---|---|
| 1 | Pricing figures not signed off | `knowledge/pricing-and-payment.md` | quotes the figures **and** adds "These figures are not confirmed, so ask a human for current pricing." |
| 2 | Opening hours missing | `knowledge/faq.md` | "Opening hours and service windows aren't confirmed here yet… use the Talk to a human button" |
| 3 | Who owns / runs VoxRelay | `knowledge/faq.md` | "I'm the VoxRelay chat bot…; a human team looks after interpreter supply, scheduling and accounts." |
| 4 | Drug list (generic names only) | `rules/intents/medicine_question.yaml` | never advises; routes to a pharmacist or doctor + offers an interpreter |
| 5 | Bengali replies | `greeting`, `how_are_you`, `thanks`, `smalltalk_slang`, `goodbye_goodnight` (5 intent files) | English reply + "(Answering in English for now.)" |
| 6 | Hindi replies | the same 5 intent files | same |
| 14 | UI paths for "where is my booking / my invoice" | `rules/data/ui-paths.yaml` | "No bookings page exists in the app yet — use Talk to a human" |

Also pending owner review, tracked in the health payload rather than in code:
**all 74 language registry rows** carry `reviewed: false` (3 confirmed:
English, Bengali, Arabic; 71 request-only), and **25 knowledge entries** still
carry `status: sample`.

## 8. Key and dependency audit

```
git ls-files | grep '^\.env$'          → none (.env is ignored)
grep -rE "sk-[A-Za-z0-9]{20,}" src/     → none
grep -E "OPENAI_API_KEY=|ANTHROPIC_API_KEY=" → none
dependencies: next, react, drizzle-orm, postgres, zod, yaml, libphonenumber-js,
              mammoth, unpdf, dotenv, tsx, typescript, vitest, playwright
              → no openai, no @anthropic-ai/sdk, no langchain, no cohere-ai
```

The real-model adapters exist but are inert without an explicit
`LLM_PROVIDER` **and** `LLM_API_KEY`; the default is the local rules engine and
the health payload reports `networkCalls: 0`.

## 9. Old mock text cannot appear

Checked by `tests/launch.test.ts`:

- every loaded knowledge answer is free of `(SAMPLE)`, `mock provider`,
  `milestone M*`, `placeholder`, `[TODO`, `lorem ipsum`;
- six canonical questions produce replies free of the same;
- the eval suite applies the same must-never rules to all 260 turns;
- a source grep over the reply surfaces (`knowledge/`, `rules/intents/`,
  `rules/data/`) returns nothing.

The `(SAMPLE)` string survives only in comments that document the guard.

---

## LAUNCH READINESS

**Verdict: READY FOR A PILOT — not yet ready to state policy as VoxRelay's own.**

Green: 427 tests, 260/260 eval turns with 0 must-never failures (and a self-test
proving the harness bites), typecheck, production build, health check, per-turn
timeout, per-session and per-IP limits, message and turn caps, redacted storage,
redacted logs, retention + purge job, UI notice, typing/retry/source/quick-reply
behaviour, feedback with step logs, and a working review-queue export. No keys,
no model SDK, no network dependency.

### Blockers before a public launch

1. **Owner sign-off on the 14 TODOs above** — above all pricing (the assistant
   quotes figures it also flags as unconfirmed) and opening hours.
2. **Language registry review** — 74 rows at `reviewed: false`; only English,
   Bengali and Arabic are confirmed. Publishing the other 71 as bookable would
   promise coverage that has not been confirmed.
3. **Bengali and Hindi reply variants** — the chat answers in English today, and
   says so; the locale switcher therefore over-promises until those replies land.
4. **Knowledge sample status** — all 25 entries are `status: sample`; they need a
   read-through by the owner (health reports it as a warning).
5. **Retention/DPA confirmation** — 90 days is a reasonable default, but the
   privacy notice must match whatever the client's data agreement says.
6. **Admin auth** — `ADMIN_TOKEN` bearer is a stopgap; the host app supplies real
   authentication before `/admin` is exposed.
7. **Handoff delivery** — a handoff records a ticket in the database; there is no
   outbound notification (email/Slack/webhook) yet. "Talk to a human" must reach
   a person, not just a table row.
8. **Postgres-only features in production** — the Docker/CI path assumes
   pgvector; verify the managed database has it before enabling admin uploads.

None of these are silent: the assistant already routes around each of them with
an honest sentence and an offer of a human.
