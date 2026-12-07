/**
 * Dialog session state (Phase 3, task 2).
 * Persisted per conversation in conversations.topicTrail (jsonb) so a page
 * refresh resumes an in-progress flow.
 */
import type { BookingFields } from "./slots";

export const DIALOG_STATE_VERSION = 1;

export type Flow = "none" | "booking" | "cancel_lookup" | "lookup";

export type AwaitTarget =
  | "none"
  | "service"
  | "language"
  | "date"
  | "time"
  | "contact"
  | "confirm"
  | "alternative"
  | "cancel_id"
  | "cancel_contact"
  | "cancel_confirm"
  | "name"
  | "duration"
  | "setting"
  | "timezone"
  | "specialty"
  | "notes"
  | "urgent"
  | "urgent_later"
  | "lookup_id"
  | "lookup_contact"
  | "lookup_change"
  /** Phase 3E: "I don't have X interpreters confirmed yet … Want that?" */
  | "language_on_request"
  /** Phase 3E: third consecutive miss — offer a human (no ticket yet) */
  | "human_offer";

export type StepLog = {
  step:
    | "normalize"
    | "detect_intent"
    /** R2: the fixed precedence ran — see src/server/assistant/rules/precedence.ts */
    | "route_precedence"
    | "update_session_state"
    | "choose_action"
    | "execute"
    | "check_result"
    | "build_reply";
  intent?: string;
  action?: string;
  tool?: string;
  durationMs: number;
  success: boolean;
  note?: string;
};

export type DialogState = {
  version: number;
  flow: Flow;
  fields: BookingFields;
  /** last classified intent */
  lastIntent: string;
  /** trailing consecutive insult messages (mirrors escalation rule) */
  frustrationCount: number;
  /** trailing consecutive unknown messages */
  unknownCount: number;
  /** assistant reply of the previous turn (for off-topic returns) */
  lastReply: string | null;
  /** Phase 5: rotation counter for anti-repeat lead-ins. */
  repeatLeads?: number;
  /** R2.6 (4B): a correction was applied this turn — the re-ask lead-in changes. */
  correctionApplied?: boolean;
  /** R6.4 (4B): the sustained-frustration offer of a human was made (once). */
  escalated?: boolean;
  /** R6.4 (4B): the last few things the conversation was about, newest last —
   *  what "what about phone?" / "and that?" resolve against. */
  topicStack?: string[];
  /** R4: the language this conversation is being answered in ("bn"/"hi"),
   *  remembered so a bare "video" mid-flow keeps the flow's language. */
  replyLocale?: "bn" | "hi";
  awaiting: AwaitTarget;
  /** snapshot of fields awaiting explicit yes/no */
  pendingConfirm: BookingFields | null;
  /** booking id created this conversation (for double-yes idempotency) */
  lastBookingId: string | null;
  /** how many times the current field was re-asked after an invalid value */
  fieldAttempts: Partial<Record<string, number>>;
  /** index into the booking field order for "back" navigation */
  askedIndex: number;
  /** pending "off-topic, then return" question text */
  pendingQuestion: string | null;
  /** last knowledge offer awaiting a yes/no ("start a booking?") */
  knowledgeOffer: boolean;
  /** cold-start language answer awaiting a yes/no; the languages are already
   * filled into `fields.languages` so a yes goes straight to the next slot */
  languageOffer: string[] | null;
  /** last alternatives offered for an unavailable slot */
  offeredAlternatives: string[];
  /** cancel-flow booking snapshot after a successful lookup */
  cancelTarget: { id: string; service: string; date: string; time: string; contact: string } | null;
  /** R9: topics this session has already been offered or has dead-ended on —
   * a topic that could not be answered is never offered twice. */
  seenTopics: string[];
  /** R9: the last menu shown ("groups" | "topics" | "group:<id>"), so the next
   * one can differ — the same six buttons twice in a row is a dead end. */
  lastMenu: string | null;
  /** last few step logs for the debug endpoint */
  lastSteps: StepLog[];
  /** Phase 3B: topics excluded for the next N turns (negation handling) */
  excluded: Array<{ topic: string; untilTurn: number }>;
  /** monotonic turn counter (one per runDialog call) */
  turn: number;
  /** Phase 3B: last offers made to the user (offer-following) */
  lastOffers: Array<{ label: string; query: string }> | null;
  /** Phase 3B: last full knowledge answer (for style re-answers) */
  lastKnowledge: { query: string; text: string; turn: number } | null;
  /** Phase 3B: knowledge continuation pointer (file + entry index) */
  continuation: { fileId: string; index: number } | null;
  /** Phase 3B: chosen reply style (concise | steps | simple) */
  style: "concise" | "steps" | "simple" | "details" | null;
  /** Phase 3B: pending "which term?" follow-up after a terminology ask */
  awaitingTerm: boolean;
  /** Phase 3B: recent knowledge/intent answers for repeat detection */
  recentAnswers: Array<{ kind: string; id: string; turn: number }>;
  /** consecutive UNKNOWN turns that produced no knowledge answer */
  unansweredUnknowns: number;
  /** Phase 3C: handoff lifecycle — one open ticket per conversation */
  handoffState: "open" | "user_resumed" | null;
  /** Phase 3C: ticket id of the conversation's (single) open handoff */
  handoffTicket: string | null;
  /** Phase 3C: last turn a gibberish input counted toward unknownCount */
  lastGibberishCountedTurn: number | null;
  /** Phase 3C: ISO timestamp of last activity — state expires after TTL */
  lastActiveAt: string | null;
  /** R2: an emergency phrase was seen — the dialog stops chatting about it */
  emergency?: boolean;
  /** Phase 3D: timezone asked once, remembered for the whole conversation */
  timezone: string | null;
  /** Phase 3D (change 7): "my booking" lookup session (id/found/change field) */
  lookup: {
    id?: string;
    found?: {
      id: string;
      service: string;
      language: string;
      date: string;
      time: string;
      contact: string;
      status: string;
    };
    changeField?: string;
  } | null;
};

export function freshState(): DialogState {
  return {
    version: DIALOG_STATE_VERSION,
    flow: "none",
    fields: {},
    lastIntent: "unknown",
    frustrationCount: 0,
    unknownCount: 0,
    lastReply: null,
    repeatLeads: 0,
    correctionApplied: false,
    awaiting: "none",
    pendingConfirm: null,
    lastBookingId: null,
    fieldAttempts: {},
    askedIndex: 0,
    pendingQuestion: null,
    knowledgeOffer: false,
    languageOffer: null,
    offeredAlternatives: [],
    cancelTarget: null,
    lastSteps: [],
    excluded: [],
    turn: 0,
    lastOffers: null,
    seenTopics: [],
    lastMenu: null,
    lastKnowledge: null,
    continuation: null,
    style: null,
    awaitingTerm: false,
    recentAnswers: [],
    unansweredUnknowns: 0,
    handoffState: null,
    handoffTicket: null,
    lastGibberishCountedTurn: null,
    lastActiveAt: null,
    emergency: false,
    timezone: null,
    lookup: null,
  };
}

/**
 * Accept whatever is in topicTrail: fresh (missing/array/corrupt) -> freshState;
 * a v1 object -> normalized copy (unknown keys dropped, defaults filled).
 */
export function normalizeState(raw: unknown): DialogState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return freshState();
  const r = raw as Partial<DialogState>;
  if (r.version !== DIALOG_STATE_VERSION) return freshState();
  const base = freshState();
  const fields =
    r.fields && typeof r.fields === "object" ? { ...(r.fields as BookingFields) } : {};
  return {
    ...base,
    flow:
      r.flow === "booking" || r.flow === "cancel_lookup" || r.flow === "lookup"
        ? r.flow
        : "none",
    fields,
    lastIntent: typeof r.lastIntent === "string" ? r.lastIntent : base.lastIntent,
    frustrationCount: Number.isFinite(r.frustrationCount) ? Number(r.frustrationCount) : 0,
    unknownCount: Number.isFinite(r.unknownCount) ? Number(r.unknownCount) : 0,
    lastReply: typeof r.lastReply === "string" ? r.lastReply : null,
    repeatLeads: typeof r.repeatLeads === "number" ? r.repeatLeads : 0,
    correctionApplied: r.correctionApplied === true,
    escalated: r.escalated === true,
    topicStack: Array.isArray(r.topicStack)
      ? r.topicStack.filter((t): t is string => typeof t === "string").slice(-3)
      : [],
    ...(r.replyLocale === "bn" || r.replyLocale === "hi"
      ? { replyLocale: r.replyLocale }
      : {}),
    awaiting: typeof r.awaiting === "string" ? (r.awaiting as AwaitTarget) : "none",
    pendingConfirm:
      r.pendingConfirm && typeof r.pendingConfirm === "object"
        ? { ...(r.pendingConfirm as BookingFields) }
        : null,
    lastBookingId: typeof r.lastBookingId === "string" ? r.lastBookingId : null,
    fieldAttempts:
      r.fieldAttempts && typeof r.fieldAttempts === "object" ? { ...r.fieldAttempts } : {},
    askedIndex: Number.isFinite(r.askedIndex) ? Number(r.askedIndex) : 0,
    pendingQuestion: typeof r.pendingQuestion === "string" ? r.pendingQuestion : null,
    knowledgeOffer: Boolean(r.knowledgeOffer),
    languageOffer: Array.isArray(r.languageOffer)
      ? r.languageOffer.filter((x): x is string => typeof x === "string").slice(0, 2)
      : null,
    offeredAlternatives: Array.isArray(r.offeredAlternatives)
      ? r.offeredAlternatives.filter((x): x is string => typeof x === "string")
      : [],
    cancelTarget:
      r.cancelTarget && typeof r.cancelTarget === "object"
        ? { ...(r.cancelTarget as DialogState["cancelTarget"])! }
        : null,
    seenTopics: Array.isArray(r.seenTopics)
      ? r.seenTopics.filter((t): t is string => typeof t === "string").slice(-40)
      : [],
    lastMenu: typeof r.lastMenu === "string" ? r.lastMenu : null,
    lastSteps: Array.isArray(r.lastSteps)
      ? r.lastSteps.filter((s): s is StepLog => Boolean(s && typeof s === "object")).slice(-40)
      : [],
    excluded: Array.isArray(r.excluded)
      ? r.excluded.filter(
          (e): e is { topic: string; untilTurn: number } =>
            Boolean(e && typeof e === "object" && typeof e.topic === "string"),
        )
      : [],
    turn: Number.isFinite(r.turn) ? Number(r.turn) : 0,
    lastOffers: Array.isArray(r.lastOffers)
      ? r.lastOffers.filter(
          (o): o is { label: string; query: string } =>
            Boolean(o && typeof o.label === "string" && typeof o.query === "string"),
        )
      : null,
    lastKnowledge:
      r.lastKnowledge && typeof r.lastKnowledge === "object"
        ? { ...(r.lastKnowledge as DialogState["lastKnowledge"])! }
        : null,
    continuation:
      r.continuation && typeof r.continuation === "object"
        ? { ...(r.continuation as DialogState["continuation"])! }
        : null,
    style:
      r.style === "concise" || r.style === "steps" || r.style === "simple"
        ? r.style
        : null,
    awaitingTerm: Boolean(r.awaitingTerm),
    recentAnswers: Array.isArray(r.recentAnswers)
      ? r.recentAnswers.filter(
          (a): a is { kind: string; id: string; turn: number } =>
            Boolean(a && typeof a === "object" && typeof a.kind === "string" && typeof a.id === "string"),
        )
      : [],
    unansweredUnknowns: Number.isFinite(r.unansweredUnknowns)
      ? Number(r.unansweredUnknowns)
      : 0,
    handoffState:
      r.handoffState === "open" || r.handoffState === "user_resumed"
        ? r.handoffState
        : null,
    handoffTicket: typeof r.handoffTicket === "string" ? r.handoffTicket : null,
    lastGibberishCountedTurn: Number.isFinite(r.lastGibberishCountedTurn)
      ? Number(r.lastGibberishCountedTurn)
      : null,
    lastActiveAt: typeof r.lastActiveAt === "string" ? r.lastActiveAt : null,
    timezone: typeof r.timezone === "string" ? r.timezone : null,
    lookup:
      r.lookup && typeof r.lookup === "object"
        ? {
            id: typeof r.lookup.id === "string" ? r.lookup.id : undefined,
            found:
              r.lookup.found && typeof r.lookup.found === "object"
                ? r.lookup.found
                : undefined,
            changeField:
              typeof r.lookup.changeField === "string"
                ? r.lookup.changeField
                : undefined,
          }
        : null,
  };
}

/** Booking field order — ONE missing field at a time, in this order. */
export const REQUIRED_FIELDS = [
  "service",
  "language",
  "date",
  "time",
  "contact",
  "duration",
  "setting",
  "timezone",
] as const;

export type RequiredField = (typeof REQUIRED_FIELDS)[number];

export function firstMissingField(fields: BookingFields): RequiredField | "none" {
  if (!fields.service) return "service";
  // Phase 3E: an on_request language IS a language (the manager asks whether
  // to send a request); only "unsupported" counts as missing.
  if (!fields.language || fields.languageStatus === "unsupported") return "language";
  if (!fields.date) return "date";
  if (!fields.time) return "time";
  if (!fields.email && !fields.phone) return "contact";
  // Phase 3D (change 5): fields from the real booking form
  if (fields.durationMinutes === undefined) return "duration";
  // setting: only when the service type doesn't already answer it
  if (fields.service === "on-site" && !fields.setting) return "setting";
  if (!fields.timezone) return "timezone";
  return "none";
}

export function appendSteps(state: DialogState, steps: StepLog[]): DialogState {
  const lastSteps = [...state.lastSteps, ...steps].slice(-40);
  return { ...state, lastSteps };
}
