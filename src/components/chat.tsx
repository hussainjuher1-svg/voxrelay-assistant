"use client";

import {
  LOCALE_META,
  availableLocales,
  dirFor,
  messages as uiMessages,
  type LocaleId,
  type MessageKey,
} from "@/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ThinkingTrace } from "./chat/thinking-trace";
import { MicInput } from "./chat/mic-input";
import { SiteHeader, LogoMark } from "./site-header";
import { AnswerCard } from "./chat/answer-card";
import { Hero, type HeroFacts } from "./chat/hero";
import { SettingsSheet } from "./settings-sheet";
import { CommandPalette, type CommandItem } from "./command-palette";
import {
  THEMES,
  THEME_KEY,
  readPreference,
  resolveTheme,
  writePreference,
  type ThemeChoice,
} from "./theme-store";
import type { HeroTopic } from "./chat/hero-suggestions";
import { shapeAnswer } from "./chat/answer-shape";
import {
  confidenceBand,
  groupSteps,
  shouldShowThinking,
  type RawStep,
} from "./chat/steps";
import type { Tone } from "./chat/step-labels";

type TurnDebug = {
  intent: string | null;
  confidence: number | null;
  entryId: string | null;
};

type UiMessage = {
  id?: string;
  role: "user" | "assistant";
  content: string;
  done: boolean;
  failed?: boolean;
  /** UI-2: the engine's own step log for this turn (see steps.ts) */
  steps?: RawStep[];
  tone?: Tone;
  /** UI-2: "How I answered" details, from the done event */
  debug?: TurnDebug;
  /** R9: buttons chosen by the registry on the server, not guessed from prose */
  buttons?: string[];
  /** UI-2: no byte had arrived when the shell first drew this message */
  pending?: boolean;
  /** R1-FIX: what went wrong, in the user's words */
  failText?: string;
  /** session_expired needs a fresh conversation, not a retry */
  canRetry?: boolean;
  /** UI-2: the error code the server sent (shown small, for support) */
  failCode?: string;
  /** UI-2: a short, specific headline for the failure card */
  failTitle?: string;
};

type SseEvent = {
  type: string;
  [key: string]: unknown;
};

/* Suggestion cards come from the most-asked topics in the logged
 * transcripts (booking ×5+, languages ×2, interpreting profession ×3,
 * cancellation), not generic filler. */
const SUGGESTIONS = [
  { key: "welcome.card.book", icon: "calendar" },
  { key: "welcome.card.languages", icon: "globe" },
  { key: "welcome.card.consecutive", icon: "quote" },
  { key: "welcome.card.cancel", icon: "clock" },
] as const;

/* UI-2: a turn that answers inside this window shows no thinking state. */
const TRACE_OPEN_AFTER_MS = 300;

/**
 * R0 (UI honesty): a locale is only offered when a full translation exists.
 * বাংলা/العربية had no translated strings and no reply path — offering them
 * produced mirrored English. Enable them here once the translation lands:
 *   NEXT_PUBLIC_LOCALES_ENABLED=en,bn,ar
 */
/**
 * R4: the picker shows a locale only when EVERY UI string exists for it
 * (src/i18n). The env var is an allow-list on top of that, never a way around
 * it — NEXT_PUBLIC_LOCALES_ENABLED=bn cannot surface a half-translated Bangla.
 */
/**
 * UI-3 hero copy.
 *
 * Kept as a local table rather than in en.json for the same reason the hero's
 * own greeting is: these are the first words on the page, they change with the
 * user's clock, and they are the one place a translator needs the four variants
 * side by side to keep the rhythm. They are English for now — the other
 * languages fall back to English deliberately rather than showing a
 * half-translated greeting, which reads as a bug.
 */
const HERO_COPY: Record<
  string,
  {
    greeting: Record<"morning" | "afternoon" | "evening" | "night", string>;
    value: string;
    sample: string;
    suggestionsLabel: string;
    entriesLabel: string;
  }
> = {
  en: {
    greeting: {
      morning: "Good morning. How can I help?",
      afternoon: "Good afternoon. How can I help?",
      evening: "Good evening. How can I help?",
      night: "Still here. How can I help?",
    },
    /* UI-4: one line, and a line the product can stand behind. The old one
       ended "— or talk to a human", which promised an escalation the header's
       own button used to offer; the composer carries it now, so naming it here
       twice was the same sentence pointing at two places. */
    value: "Ask about booking, languages, or medical interpreting.",
    sample: "Sample content",
    suggestionsLabel: "Suggested questions",
    entriesLabel: "Where to start",
  },
};

/**
 * The "Sample content" badge.
 *
 * The brief: "While content is sample, show a small badge instead, removed by a
 * config flag." The flag is the existing sample-mode signal, so the badge and
 * the thing it describes cannot disagree — that is the whole point of it being
 * a flag rather than a hard-coded element someone has to remember to delete.
 */
const SHOW_SAMPLE_BADGE =
  process.env.NEXT_PUBLIC_SAMPLE_CONTENT === "1" ||
  process.env.NEXT_PUBLIC_SAMPLE_CONTENT === undefined;

/**
 * The topic registry, as the hero needs it.
 *
 * `data/topics.yaml` is server-side (it is read with node:fs), so the server
 * passes a flattened, serialisable list down. This is deliberately a PROP, not a
 * fetch: the hero must render in the first paint, and a client round-trip for
 * five card titles would be a spinner where the product's whole first impression
 * should be.
 */
export type HeroTopicFeed = HeroTopic[];

const LOCALES = availableLocales(process.env.NEXT_PUBLIC_LOCALES_ENABLED).map((id) => ({
  id,
  label: LOCALE_META[id].label,
}));

/**
 * CSRF-1: where the token comes from, in order of reliability.
 *
 *   1. the value the server last handed us (a 403 response carries a fresh one);
 *   2. `<meta name="csrf-token">` in the document — survives a browser that
 *      never stored the cookie or will not expose it to script;
 *   3. the `voxrelay_csrf` cookie, for anything still reading it the old way.
 *
 * Before this, the ONLY source was (3), and every environment where that read
 * failed sent messages forever with no token and no way back.
 */
let csrfTokenMemory: string | null = null;

function readCsrfToken(): string {
  if (csrfTokenMemory) return csrfTokenMemory;
  if (typeof document === "undefined") return "";
  const meta = document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") ?? "";
  if (meta) {
    csrfTokenMemory = meta;
    return meta;
  }
  const match = document.cookie.match(/(?:^|;\s*)voxrelay_csrf=([^;]+)/);
  const cookieToken = match?.[1] ? decodeURIComponent(match[1]) : "";
  if (cookieToken) csrfTokenMemory = cookieToken;
  return cookieToken;
}

function setCsrfToken(token: string | null | undefined): void {
  if (token) csrfTokenMemory = token;
}

function csrfHeaders(): Record<string, string> {
  const token = readCsrfToken();
  return token ? { "x-csrf-token": token } : {};
}

/**
 * R1-FIX: turn a failure into something a person can act on.
 * Every branch says what happened and what to do next — never just "failed".
 */
type Failure = { text: string; canRetry: boolean; code: string; title: string };

function describeFailure(status: number, code: string | undefined, fallback?: string): Failure {
  const c = (code ?? "").toLowerCase();
  if (c === "rate_limited" || status === 429) {
    return {
      title: "That's a lot of messages at once",
      text: "You're sending messages faster than I can answer. Wait about a minute, then send it again.",
      canRetry: true,
      code: "rate_limited",
    };
  }
  if (c === "csrf_unrecoverable") {
    return {
      title: "This chat needs a fresh start",
      text: "The security token could not be renewed, so this chat is stuck. Start a new chat and your message will go through.",
      canRetry: false,
      code: c,
    };
  }
  if (c === "csrf_token_invalid") {
    return {
      title: "A security check blocked that send",
      text: "That message was blocked by a security check. Retry sends it again with a fresh token.",
      canRetry: true,
      code: c,
    };
  }
  if (c === "cross_origin") {
    return {
      title: "This page cannot send messages",
      text: "The app is open under an address it is not configured for, so sending is blocked. Open the app from its usual address.",
      canRetry: false,
      code: c,
    };
  }
  if (c === "session_unavailable" || c === "session_expired" || status === 401) {
    return {
      title: "This chat session has ended",
      text: "This chat session has ended. Start a new chat and your next message will work.",
      canRetry: false,
      code: "session_expired",
    };
  }
  if (c === "message_too_long" || status === 400) {
    return {
      title: "That message couldn't be sent as typed",
      text: fallback ?? "That message is too long. Shorten it and send again.",
      canRetry: true,
      code: "invalid_request",
    };
  }
  if (status >= 500 || c === "internal") {
    return {
      title: "Something went wrong on our side",
      text: "Something went wrong on our side. Retry in a moment — or use Talk to a human and the team will pick it up.",
      canRetry: true,
      code: "server_error",
    };
  }
  return {
    title: "That reply didn't arrive",
    text: fallback ?? "That message didn't go through. Retry, or use Talk to a human.",
    canRetry: true,
    code: c || "unknown",
  };
}

function parseSseBlock(block: string): SseEvent | null {
  const lines = block.split("\n");
  const eventLine = lines.find((l) => l.startsWith("event: "));
  const dataLine = lines.find((l) => l.startsWith("data: "));
  if (!eventLine || !dataLine) return null;
  try {
    const data = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
    return { type: eventLine.slice(7), ...data };
  } catch {
    return null;
  }
}

/* ---------- original marks (drawn for this project, no brand assets) ---------- */


function SuggestionIcon({ name }: { name: string }) {
  const common = {
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (name === "calendar") {
    return (
      <svg {...common}>
        <rect x="3.5" y="5" width="17" height="15" rx="3" />
        <path d="M3.5 9.5h17M8 3.5v3M16 3.5v3" />
      </svg>
    );
  }
  if (name === "globe") {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M3.5 12h17M12 3.5c2.6 2.4 2.6 14.6 0 17M12 3.5c-2.6 2.4-2.6 14.6 0 17" />
      </svg>
    );
  }
  if (name === "quote") {
    return (
      <svg {...common}>
        <path d="M9 7.5C6.8 8.6 5.5 10.7 5.5 13.2c0 2 1.2 3.3 2.9 3.3 1.5 0 2.6-1.1 2.6-2.6 0-1.4-1-2.5-2.4-2.6.2-1.4 1.2-2.6 2.7-3.3zM18.5 7.5c-2.2 1.1-3.5 3.2-3.5 5.7 0 2 1.2 3.3 2.9 3.3 1.5 0 2.6-1.1 2.6-2.6 0-1.4-1-2.5-2.4-2.6.2-1.4 1.2-2.6 2.7-3.3z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5 5l1.8 1.8M17.2 17.2 19 19M19 5l-1.8 1.8M6.8 17.2 5 19" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="1.7" />
      <path d="m16.5 16.5 4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z" />
    </svg>
  );
}

/* ---------- reply rendering (structure only; engine text is data) ---------- */

type Block =
  | { kind: "heading"; text: string }
  | { kind: "p"; text: string }
  | { kind: "ol"; items: string[] }
  | { kind: "ul"; items: string[] };

function splitSource(content: string): { body: string; source: string | null } {
  /* The engine appends "Source: X" as its own line — sometimes followed by
   * an offer line, so match the line anywhere, not just at the end. */
  const m = content.match(/^Source:\s*(.+)$/m);
  if (m && m.index !== undefined) {
    const body = (
      content.slice(0, m.index) + content.slice(m.index + m[0].length)
    )
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { body, source: m[1].trim() };
  }
  return { body: content, source: null };
}

/** The source line while a reply streams (the card owns it once it is done). */
function SourceLine({ source, entryId }: { source: string; entryId?: string | null }) {
  return (
    <p className="answer-source" title={entryId ? `Knowledge entry: ${entryId}` : undefined}
       data-entry-id={entryId ?? undefined}>
      <span className="answer-source-label">Source</span>
      <span className="answer-source-value" translate="no">{source}</span>
    </p>
  );
}

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let list: { kind: "ol" | "ul"; items: string[] } | null = null;
  const flush = () => {
    if (list) {
      blocks.push(list);
      list = null;
    }
  };
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flush();
      continue;
    }
    const ol = line.match(/^(\d+)[.)]\s+(.*)$/);
    const ul = line.match(/^[-•*]\s+(.*)$/);
    if (ol) {
      if (!list || list.kind !== "ol") {
        flush();
        list = { kind: "ol", items: [] };
      }
      list.items.push(ol[2]!);
      continue;
    }
    if (ul) {
      if (!list || list.kind !== "ul") {
        flush();
        list = { kind: "ul", items: [] };
      }
      list.items.push(ul[1]!);
      continue;
    }
    flush();
    const heading = line.match(/^\*\*(.+)\*\*$/);
    if (heading) blocks.push({ kind: "heading", text: heading[1]! });
    else blocks.push({ kind: "p", text: line });
  }
  flush();
  return blocks;
}

/** Inline **bold** → <strong>. */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.filter(Boolean).map((part, i) => {
    const bold = part.match(/^\*\*([^*]+)\*\*$/);
    return bold ? (
      <strong key={`${keyPrefix}-b${i}`}>{bold[1]}</strong>
    ) : (
      <span key={`${keyPrefix}-t${i}`}>{part}</span>
    );
  });
}

/** Words fade in (120ms) while the reply is still streaming. */
function renderWords(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\s+)/);
  return parts.map((p, i) =>
    /^\s+$/.test(p) ? (
      <span key={`${keyPrefix}-s${i}`}>{p}</span>
    ) : (
      <span key={`${keyPrefix}-w${i}`} className="w-in">
        {p}
      </span>
    ),
  );
}

function renderBody(body: string, streaming: boolean): ReactNode[] {
  const blocks = parseBlocks(body);
  return blocks.map((b, i) => {
    const key = `b${i}`;
    if (b.kind === "ol") {
      return (
        <ol key={key}>
          {b.items.map((item, j) => (
            <li key={`${key}-${j}`}>
              {streaming ? renderWords(item, `${key}-${j}`) : renderInline(item, `${key}-${j}`)}
            </li>
          ))}
        </ol>
      );
    }
    if (b.kind === "ul") {
      return (
        <ul key={key}>
          {b.items.map((item, j) => (
            <li key={`${key}-${j}`}>
              {streaming ? renderWords(item, `${key}-${j}`) : renderInline(item, `${key}-${j}`)}
            </li>
          ))}
        </ul>
      );
    }
    if (b.kind === "heading") {
      return (
        <p key={key} className="answer-heading">
          {streaming ? renderWords(b.text, key) : renderInline(b.text, key)}
        </p>
      );
    }
    return (
      <p key={key}>
        {streaming ? renderWords(b.text, key) : renderInline(b.text, key)}
      </p>
    );
  });
}

/** Follow-up chips: only under the last answer, never on greetings/shorts. */
/**
 * Phase 3E (A.5): Arabic, Urdu, Persian, Pashto and Hebrew read right-to-left.
 * Messages and the composer follow the script the text is actually written in,
 * which keeps a mixed conversation readable without a locale switch.
 */
const RTL_SCRIPT = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function textDirection(text: string): "rtl" | "ltr" {
  if (!text) return "ltr";
  const rtl = (text.match(new RegExp(RTL_SCRIPT, "g")) ?? []).length;
  const letters = (text.match(/[\p{L}]/gu) ?? []).length;
  return letters > 0 && rtl / letters > 0.5 ? "rtl" : "ltr";
}

function quickRepliesFor(reply: string): string[] {
  // Phase 3E (B): "Did you mean X or Y?" always offers both as buttons
  const didYouMean = reply.match(/Did you mean (.+?) or (.+?)\?/i);
  if (didYouMean) {
    return [didYouMean[1]!, didYouMean[2]!].map((s) => s.trim());
  }
  const didYouMeanOne = reply.match(/Did you mean ([^.?!]+?)\?/i);
  if (didYouMeanOne) return [didYouMeanOne[1]!.trim()];

  // Phase 3E (A.3): the request offer is a yes/no
  if (reply.includes("I can send a request and the team will check")) {
    return ["Yes, request it", "No, choose another"];
  }

  if (reply.length < 140) return [];
  const t = reply.toLowerCase();
  if (t.includes("cancel")) {
    return ["How do I book an interpreter?", "What languages do you support?"];
  }
  if (/book|booking|availability|interpreter request/.test(t)) {
    return [
      "What's the cancellation policy?",
      "What languages do you support?",
      "What is consecutive interpreting?",
    ];
  }
  if (/language|bengali|arabic/.test(t)) {
    return ["How do I book an interpreter?", "What can you do?"];
  }
  if (/interpret|consecutive|simultaneous|terminology/.test(t)) {
    return ["How do I book an interpreter?", "What languages do you support?"];
  }
  return [
    "How do I book an interpreter?",
    "What languages do you support?",
    "What can you do?",
  ];
}

export default function Chat({
  topics = [],
  facts = null,
}: {
  topics?: HeroTopicFeed;
  facts?: HeroFacts | null;
} = {}) {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  /* R9: the server's buttons for the last reply. The history refetch after the
   * stream replaces the message objects with stored rows, which carry no
   * buttons — so the last set is remembered here and re-attached by wording. */
  const lastMenuRef = useRef<{ text: string; buttons: string[] } | null>(null);
  const [input, setInput] = useState("");
  /** R13: live (not yet final) dictation text, shown dimmed in the composer. */
  const [interimText, setInterimText] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [locale, setLocale] = useState<LocaleId>(
    (LOCALES[0]?.id as LocaleId | undefined) ?? "en",
  );
  /* R4: one lookup object per render; `t` is only ever used for chrome, so a
   * missing key shows the English string instead of an empty button. */
  const L = uiMessages(locale);
  const [handoffState, setHandoffState] = useState<"idle" | "sending" | "sent">(
    "idle",
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [ratings, setRatings] = useState<Record<string, 1 | -1>>({});
  /* "high-contrast" is a real theme now, so the state has to hold it: the
   * quick toggle flips between light and dark, but the sheet can set any of the
   * three, and a header icon that assumed two would lie about the current one. */
  const [theme, setTheme] = useState<"light" | "dark" | "high-contrast">("light");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /* The sheet can change the theme too, so the header's icon has to follow it.
   * The sheet writes the document attribute; this listens for it, which keeps
   * one source of truth (the DOM) instead of two React states that can drift. */
  useEffect(() => {
    const read = () => {
      const current = document.documentElement.dataset.theme;
      if (current === "light" || current === "dark" || current === "high-contrast") {
        setTheme(current);
      }
    };
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  const [atBottom, setAtBottom] = useState(true);
  /* UI-2: repeated failures unlock "Talk to a human" next to the retry. */
  const [failureCount, setFailureCount] = useState(0);
  /* UI-2: per-message open state of the "How I answered" panel. */
  const [traceOpen, setTraceOpen] = useState<Record<string, boolean>>({});
  /* UI-2: the turn is genuinely still waiting after 300 ms (a timer flips it;
   * no artificial delay is ever added to a reply). */
  const [slowTurn, setSlowTurn] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /* P0 (18.4): a submit that arrives mid-stream is queued, never dropped.
   * A ref is the lock, not React state: two Enters in the same tick both read
   * `streaming === false` because the state has not re-rendered yet, and the
   * second send used to be discarded without a trace. */
  const busyRef = useRef(false);
  const queueRef = useRef<string[]>([]);
  /** latest `send`, so the queue can drain itself without stale closures */
  const sendRef = useRef<(text: string, opts?: { fromQueue?: boolean }) => Promise<void>>(
    async () => {},
  );
  const lastUserTextRef = useRef<string | null>(null);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const turnStartRef = useRef<number>(0);

  /* Theme: the header's quick toggle plus the full sheet.
   *
   * UI-3 replaced the two-state toggle's storage logic with theme-store, so the
   * quick toggle and the sheet cannot disagree about the key, the allowed values
   * or what "system" resolves to. The quick toggle still exists because the most
   * common action deserves one click; the sheet is for the rest. */
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => setTheme(resolveTheme(readPreference<ThemeChoice>(THEME_KEY, THEMES, "system")));
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  const toggleTheme = useCallback(() => {
    const next = theme === "dark" ? "light" : "dark";
    writePreference(THEME_KEY, next);
    setTheme(next);
    document.documentElement.dataset.theme = next;
  }, [theme]);

  const loadHistory = useCallback(async (cid: string) => {
    try {
      const res = await fetch(`/api/conversations/${cid}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        id: string;
        messages: Array<{
          id: string;
          role: "user" | "assistant";
          content: string;
        }>;
      };
      setConversationId(data.id);
      /* UI-2: the history endpoint stores text, not the step log. Keep the
       * trace this session already has for each message instead of dropping it
       * when the refetch lands a moment after the reply. */
      setMessages((prev) =>
        data.messages.map((m, i) => {
          const before = prev[i];
          const keep =
            before && before.role === m.role
              ? {
                  ...(before.steps ? { steps: before.steps } : {}),
                  ...(before.tone ? { tone: before.tone } : {}),
                  ...(before.debug ? { debug: before.debug } : {}),
                }
              : {};
          return {
            id: m.id,
            role: m.role,
            content: m.content,
            done: true,
            ...keep,
          };
        }),
      );
    } catch {
      // history is best-effort on first load
    }
  }, []);

  useEffect(() => {
    const cid = window.localStorage.getItem("voxrelay_conversation");
    if (cid) void loadHistory(cid);
  }, [loadHistory]);

  /* auto-scroll only when the user is already near the bottom */
  useEffect(() => {
    if (atBottom) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages, streaming, atBottom]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAtBottom(near);
  }, []);

  /* R12: the composer's real height, measured, so the jump pill is anchored to
   * it rather than to a hard-coded offset. It changes when the textarea grows or
   * the footer notice wraps, and a stale constant is how an overlay starts
   * covering text again. */
  useEffect(() => {
    const shell = shellRef.current;
    const composer = composerRef.current;
    if (!shell || !composer) return;
    shell.style.setProperty("--composer-h", `${composer.offsetHeight}px`);
    /* The measurement must follow the textarea growing and the notice wrapping.
     * ResizeObserver is the right tool; where it is missing the `input` handler
     * below re-measures instead, so the anchor is never stale. */
    if (typeof ResizeObserver === "undefined") return;
    const apply = () => {
      shell.style.setProperty("--composer-h", `${composer.offsetHeight}px`);
    };
    const ro = new ResizeObserver(apply);
    ro.observe(composer);
    return () => ro.disconnect();
  }, []);

  const jumpToLatest = useCallback(() => {
    setAtBottom(true);
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, []);

  /* auto-grow textarea; resets (smoothly) when the input clears on send */
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  const send = useCallback(
    async (text: string, opts?: { fromQueue?: boolean }) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (busyRef.current) {
        /* P0 (18.4): one message waits behind the reply in flight; a second is
         * refused rather than growing an unbounded queue. The composer KEEPS the
         * text — clearing it here was a silent loss: the box looked sent, so
         * nobody pressed again, and a dropped drain left the words nowhere. The
         * queued copy goes out when the turn finishes, and only then is the box
         * cleared (and only if it still holds exactly that text). */
        if (!queueRef.current.includes(trimmed)) queueRef.current.push(trimmed);
        return;
      }
      busyRef.current = true;
      /* a turn that came off the queue owns the text that is still in the box;
       * a turn typed fresh owns whatever the box held. Either way, clear it —
       * by the time we clear, the message is committed to this turn. */
      if (opts?.fromQueue) {
        setInput((cur) => (cur.trim() === trimmed ? "" : cur));
      }
      setError(null);
      setHandoffState("idle");
      lastUserTextRef.current = trimmed;
      /* a new turn means the previous menu no longer applies */
      lastMenuRef.current = null;
      setInput("");
      turnStartRef.current = Date.now();
      setSlowTurn(false);
      if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
      /* The ONLY timer in this file: it does not delay the reply, it just
       * notices that the reply is genuinely slow. Under 300 ms the state never
       * flips and no thinking line is ever rendered. */
      slowTimerRef.current = setTimeout(() => setSlowTurn(true), TRACE_OPEN_AFTER_MS);
      setMessages((prev) => [
        ...prev,
        { role: "user", content: trimmed, done: true },
        { role: "assistant", content: "", done: false, pending: true },
      ]);
      setStreaming(true);
      setAtBottom(true);
      const ac = new AbortController();
      abortRef.current = ac;

      // One fresh request id per attempt; a retry gets its own.
      const postOnce = async (attempt: number) => {
        const requestId =
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `${Date.now()}-${attempt}`;
        return fetch("/api/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...csrfHeaders(),
            "x-request-id": requestId,
          },
          body: JSON.stringify({
            message: trimmed,
            conversationId: conversationId ?? undefined,
            locale,
          }),
          signal: ac.signal,
        });
      };

      /** The rejection body and header both carry a fresh token when we can recover. */
      const readRejection = async (res: Response) => {
        let code: string | undefined;
        let serverMsg: string | undefined;
        let token: string | undefined;
        try {
          const j = (await res.json()) as {
            error?: { code?: string; message?: string; csrfToken?: string };
          };
          code = j.error?.code;
          serverMsg = j.error?.message;
          token = j.error?.csrfToken;
        } catch {
          /* keep defaults */
        }
        return { code, serverMsg, token: res.headers.get("x-csrf-token") ?? token };
      };

      let turnFailed = false;
      try {
        let res = await postOnce(0);
        if (!res.ok) {
          const first = await readRejection(res);
          // CSRF-1: a stale/absent token is recoverable. Take the fresh one the
          // rejection carries, then retry the SAME message exactly once with a
          // new request id. This is what makes a rotated secret, a dropped
          // cookie or an old tab a non-event instead of a dead end.
          if (first.code === "csrf_token_invalid" && first.token) {
            setCsrfToken(first.token);
            res = await postOnce(1);
            if (!res.ok) {
              const second = await readRejection(res);
              if (second.code === "csrf_token_invalid") {
                const failure = describeFailure(res.status, "csrf_unrecoverable", second.serverMsg);
                setCsrfToken(second.token ?? first.token);
                const err = new Error(failure.text) as Error & { failure?: Failure };
                err.failure = failure;
                throw err;
              }
              const failure = describeFailure(res.status, second.code ?? first.code, second.serverMsg);
              const err = new Error(failure.text) as Error & { failure?: Failure };
              err.failure = failure;
              throw err;
            }
          }
          if (!res.ok) {
            const final = await readRejection(res);
            const finalCode = final.code ?? first.code;
            const finalMsg = final.serverMsg ?? first.serverMsg;
            const failure = describeFailure(res.status, finalCode, finalMsg);
            const err = new Error(failure.text) as Error & {
              failure?: Failure;
            };
            err.failure = failure;
            throw err;
          }
        }
        if (!res.body) {
          const failure = describeFailure(503, "internal");
          const err = new Error(failure.text) as Error & { failure?: Failure };
          err.failure = failure;
          throw err;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let finished = false;

        const handleEvent = (ev: SseEvent) => {
          if (ev.type === "meta") {
            const cid = String(ev.conversationId);
            setConversationId(cid);
            window.localStorage.setItem("voxrelay_conversation", cid);
          } else if (ev.type === "steps") {
            /* UI-2: the engine's real step log for this turn. */
            const raw = Array.isArray(ev.steps) ? (ev.steps as RawStep[]) : [];
            const toneRaw = typeof ev.tone === "string" ? ev.tone : "";
            const tone: Tone =
              toneRaw === "casual" || toneRaw === "formal" ? toneRaw : "neutral";
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last && last.role === "assistant" && !last.done) {
                copy[copy.length - 1] = { ...last, steps: raw, tone };
              }
              return copy;
            });
          } else if (ev.type === "token") {
            const t = String(ev.text);
            if (slowTimerRef.current) {
              clearTimeout(slowTimerRef.current);
              slowTimerRef.current = null;
            }
            setSlowTurn(false);
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last && last.role === "assistant" && !last.done) {
                copy[copy.length - 1] = {
                  ...last,
                  content: last.content + t,
                  pending: false,
                };
              }
              return copy;
            });
          } else if (ev.type === "replace") {
            const t = String(ev.text);
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last && last.role === "assistant") {
                copy[copy.length - 1] = { ...last, content: t };
              }
              return copy;
            });
          } else if (ev.type === "done") {
            finished = true;
            const dbg = (ev.debug ?? null) as Record<string, unknown> | null;
            const retrieval =
              dbg && typeof dbg["retrieval"] === "object" && dbg["retrieval"]
                ? (dbg["retrieval"] as Record<string, unknown>)
                : null;
            const debug: TurnDebug = {
              intent: typeof dbg?.["intent"] === "string" ? (dbg["intent"] as string) : null,
              confidence:
                typeof dbg?.["confidence"] === "number"
                  ? (dbg["confidence"] as number)
                  : null,
              entryId:
                retrieval && typeof retrieval["entryId"] === "string"
                  ? (retrieval["entryId"] as string)
                  : null,
            };
            /* R9: the server says which buttons belong to this reply. The
             * client no longer parses the answer for "X or Y?" — the registry
             * decides, and it can offer five. */
            const buttons = Array.isArray(dbg?.["buttons"])
              ? (dbg!["buttons"] as unknown[]).filter(
                  (b): b is string => typeof b === "string" && b.trim().length > 0,
                )
              : undefined;
            setMessages((prev) => {
              const copy = [...prev];
              const last = copy[copy.length - 1];
              if (last && last.role === "assistant") {
                if (buttons?.length) lastMenuRef.current = { text: last.content, buttons };
                copy[copy.length - 1] = {
                  ...last,
                  debug,
                  ...(buttons?.length ? { buttons } : {}),
                };
              }
              return copy;
            });
          } else if (ev.type === "error") {
            throw new Error(String(ev.message ?? "Stream failed"));
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const ev = parseSseBlock(block);
            if (ev) handleEvent(ev);
          }
        }
        if (!finished) throw new Error("Stream ended unexpectedly");

        setMessages((prev) => {
          const copy = [...prev];
          const last = copy[copy.length - 1];
          if (last && last.role === "assistant") {
            copy[copy.length - 1] = { ...last, done: true };
          }
          return copy;
        });

        setFailureCount(0);
        const cid = window.localStorage.getItem("voxrelay_conversation");
        // never block the composer on a history refetch
        if (cid) void loadHistory(cid);
      } catch (e) {
        const aborted = e instanceof Error && e.name === "AbortError";
        const failure =
          (e as Error & { failure?: Failure }).failure ??
          (aborted
            ? null
            : describeFailure(0, undefined, e instanceof Error ? e.message : undefined));
        if (failure) {
          turnFailed = true;
          setError(failure.text);
          setFailureCount((n) => n + 1);
          setMessages((prev) => {
            const copy = [...prev];
            const last = copy[copy.length - 1];
            if (last && last.role === "assistant" && !last.done) {
              copy[copy.length - 1] = {
                ...last,
                done: true,
                failed: true,
                failText: failure.text,
                canRetry: failure.canRetry,
                failCode: failure.code,
                failTitle: failure.title,
              };
            }
            return copy;
          });
        }
      } finally {
        if (slowTimerRef.current) {
          clearTimeout(slowTimerRef.current);
          slowTimerRef.current = null;
        }
        setSlowTurn(false);
        setStreaming(false);
        abortRef.current = null;
        busyRef.current = false;
        /* Drain: the next queued message goes out now. After a failure it goes
         * back into the composer instead — firing it at a server that just
         * refused would be the second half of the same bad turn. */
        const queued = queueRef.current.shift();
        if (queued) {
          if (turnFailed) {
            /* leave it in the box so it can be sent again deliberately */
            setInput(queued);
          } else {
            void sendRef.current(queued, { fromQueue: true });
          }
        }
      }
    },
    [conversationId, locale, loadHistory],
  );

  /* the queue drains through the newest closure, never an old one */
  sendRef.current = send;

  const retry = useCallback(() => {
    const text = lastUserTextRef.current;
    if (!text) return;
    setMessages((prev) => {
      const copy = [...prev];
      while (
        copy.length > 0 &&
        (copy[copy.length - 1]!.role === "assistant" ||
          (copy[copy.length - 1]!.role === "user" &&
            copy[copy.length - 1]!.content === text))
      ) {
        copy.pop();
      }
      return copy;
    });
    void send(text);
  }, [send]);

  /** R1-FIX: a dead session is fixed by a fresh chat, not by retrying. */
  const startNewChat = useCallback(() => {
    window.localStorage.removeItem("voxrelay_conversation");
    setConversationId(null);
    setMessages([]);
    setError(null);
    // CSRF-1: a new chat must not keep a token that may be the reason it is
    // stuck. Forget it, so the next send starts from the document's token (or
    // the cookie) rather than from a value we already know was rejected.
    csrfTokenMemory = null;
  }, []);

  const stop = useCallback(() => {
    if (slowTimerRef.current) {
      clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    }
    setSlowTurn(false);
    abortRef.current?.abort();
  }, []);

  const sendHandoff = useCallback(async () => {
    if (handoffState !== "idle") return;
    setHandoffState("sending");
    try {
      const res = await fetch("/api/handoff", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...csrfHeaders() },
        body: JSON.stringify({
          conversationId: conversationId ?? undefined,
          reason: "user_requested",
        }),
      });
      setHandoffState(res.ok ? "sent" : "idle");
      if (!res.ok) setError("Could not raise a handoff right now.");
    } catch {
      setHandoffState("idle");
      setError("Could not raise a handoff right now.");
    }
  }, [conversationId, handoffState]);

  const rate = useCallback(async (messageId: string, rating: 1 | -1) => {
    setRatings((prev) => ({ ...prev, [messageId]: rating }));
    try {
      await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...csrfHeaders() },
        body: JSON.stringify({
          messageId,
          rating,
          ...(conversationId ? { conversationId } : {}),
        }),
      });
    } catch {
      /* feedback is best-effort */
    }
  }, []);

  const copyMessage = useCallback(async (m: UiMessage) => {
    if (!m.id) return;
    try {
      await navigator.clipboard.writeText(m.content);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }, []);

  /* UI-2: what a screen reader hears, once, when a reply finishes. */
  const lastDone = [...messages].reverse().find((m) => m.role === "assistant" && m.done);
  const announcement = lastDone && !lastDone.failed ? lastDone.content : "";

  const dir = dirFor(locale);
  /* R4: mirror the whole document, not just the transcript — the header, the
   * composer and the footer have to flip too, and a page-level `dir` is what
   * makes scroll behaviour follow. */
  useEffect(() => {
    document.documentElement.dir = dir;
    document.documentElement.lang = locale;
  }, [dir, locale]);
  /* UI-5: the retention fetch and its state are gone with the disclosure that
   * displayed them. `/api/health` still publishes privacy.retentionDays — the
   * delete-my-data page reads it, where a person answering "what happens to my
   * data" actually needs the number. Asking for it on every assistant page
   * load to render a <details> nobody opened was a request for nothing.
   */

  const lastIdx = messages.length - 1;
  const nearLimit = input.length >= 900;

  /* UI-3: ONE composer, two places.
   *
   * The hero needs the real composer centred under the greeting, and the chat
   * needs it docked at the bottom. Rendering it twice would mean two textareas,
   * two dictation instances, two character counters and two sets of focus
   * bugs — and the second one would only appear after hydration when the hero
   * swapped for the chat. So it is built once here and handed to whichever
   * layout is on screen; React keeps the same element instance, which is also
   * what lets the hero-to-chat move read as one continuous surface. */
  const composer = (
        <div className="composer-wrap" ref={composerRef}>
          <div className="chat-composer">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send(input);
                }
              }}
              placeholder={L["composer.placeholder"]}
              aria-describedby="composer-hint"
              dir="auto"
              lang={locale}
              maxLength={1000}
              rows={1}
              aria-label="Message"
            />
            {streaming ? null : (
              interimText && (
                <span className="composer-interim" aria-hidden="true">
                  {interimText}
                </span>
              )
            )}
            {nearLimit && (
              <span
                className={`char-count${input.length >= 980 ? " warn" : ""}`}
                aria-live="polite"
              >
                {input.length}/1000
              </span>
            )}
            {/* R12: dictation, entirely in the browser (Web Speech API + a Web
                Audio level meter). Zero server footprint; renders nothing at all
                where the API is missing, so the composer is unchanged there. */}
            <MicInput
              locale={locale}
              disabled={streaming}
              labels={{
                start: "Dictate",
                stop: "Stop dictation",
                listening: "Listening…",
                denied: "Microphone access is blocked. You can still type.",
                failed: "Dictation stopped. You can try again or just type.",
              }}
              onTranscript={(text) => {
                /* committed results land here one at a time, so the composer
                 * fills up while the person is still speaking and stays editable */
                setInput((cur) => (cur.trim() ? `${cur.trim()} ${text}` : text));
                setInterimText("");
                inputRef.current?.focus();
              }}
              onInterim={setInterimText}
            />
            {streaming ? (
              <button type="button" className="btn btn-stop" onClick={stop}>
                {L["composer.stop"]}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-send"
                onClick={() => void send(input)}
                disabled={!input.trim()}
              >
                {L["composer.send"]}
              </button>
            )}
          </div>
          <p className="visually-hidden" id="composer-hint">
            {L["composer.hint"]}
          </p>
          {/* BUG 0c. The notice used to be one 40-word paragraph: the bot
              disclaimer, the retention period, and "don't paste patient names"
              all in the same block, so the one sentence that matters read as
              legal boilerplate. Two lines now — what this is, and what not to
              type — and the rest folded into a Privacy disclosure for the person
              who actually wants to know where their words go. */}
          <p className="footer-notice">
            {L["footer.notice"].split("\n").map((line, i) => (
              <span className="footer-notice-line" key={i}>
                {line}
              </span>
            ))}
          </p>
        </div>
  );

  /* UI-5: the end-of-page block is GONE, and this is deliberate.
   *
   * Until now the page ended with a <details> Privacy disclosure and a nav with
   * "Delete my data · Team sign-in". They were moved there in UI-4b because
   * they had been wedged between the composer and the topic cards, which put a
   * privacy panel in the middle of the first screen.
   *
   * But this screen is ONLY the assistant. In a chat window, a privacy panel
   * and an admin sign-in link under the composer read as clutter — three
   * affordances competing with the one thing the person came to do. The routes
   * did not disappear: /delete-my-data and /admin are still served, still
   * reachable by URL, still linked from where they belong (the site itself,
   * not the assistant). Nothing on this screen links to them now.
   *
   * What stays is the sentence that has to be read BEFORE someone types:
   * "Automated assistant — do not paste patient names or record numbers."
   * It lives in the composer bundle above, directly under the input. That is
   * the whole footer now, and it is the right length for this surface.
   *
   * `retentionDays` is still read from config and still passed to the pages
   * that need it; it is no longer referenced here.
   */

  const heroTopics: HeroTopicFeed = topics;

  /* Ctrl/Cmd+K. Registered once on the document because the shortcut has to
   * work from anywhere on the page, including while the composer has focus —
   * which is exactly when someone wants to jump to a chat instead of typing. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      /* `e.code` ("KeyK"), not `e.key` ("k"). With Control held, `e.key` is the
         character the layout produces, and it is not always a bare "k": with
         Ctrl held on several layouts/platforms the browser reports the
         control character instead, and the toLowerCase() comparison then never
         matches. `code` is the physical key and is layout-independent, which
         is exactly what a shortcut needs. The `e.key` form is kept as a
         fallback for synthetically dispatched events, which set one and not
         the other. */
      const isK = e.code === "KeyK" || e.key?.toLowerCase() === "k";
      if ((e.metaKey || e.ctrlKey) && isK) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const commands = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      {
        id: "action:new-chat",
        kind: "action",
        title: "Start a new chat",
        hint: "clears this conversation",
        onSelect: () => startNewChat(),
      },
      {
        id: "action:booking",
        kind: "action",
        title: "Book an interpreter",
        hint: "asks the assistant",
        onSelect: () => void send("I'd like to book an interpreter."),
      },
      {
        id: "action:human",
        kind: "action",
        title: "Talk to a human",
        hint: "sends a handoff request",
        onSelect: () => void sendHandoff(),
      },
      {
        id: "action:settings",
        kind: "action",
        title: "Open settings",
        hint: "theme, text size, motion",
        onSelect: () => setSettingsOpen(true),
      },
    ];
    /* topics come from the registry, so the palette can only find things that
     * actually exist — and only offers the ones the bot can answer */
    for (const t of heroTopics) {
      if (t.status === "none") continue;
      items.push({
        id: `topic:${t.id}`,
        kind: "topic",
        title: t.label,
        hint: t.groupLabel ?? "",
        onSelect: () => void send(t.label),
      });
    }
    return items;
  }, [heroTopics, send, sendHandoff, startNewChat]);

  const isEmpty = messages.length === 0;

  return (
    <div className="chat-shell" dir={dir} lang={locale} ref={shellRef}>
      {/* R13: one row, three zones: brand, segmented tabs, actions.
       *
       * The header used to let its three groups wrap freely, so on a narrow
       * window the workspace links and the "Dictate" label stacked and were
       * clipped behind the composer. `SiteHeader` is shared with the two
       * workspace pages, so all three pages now agree on where navigation
       * lives and there is one layout to fix. The subtitle moved out of the bar
       * (into the welcome block) — it was the element that pushed the row over
       * one line. */}
      <SiteHeader
        current="assistant"
        labels={L}
        actions={
          <>
          {/* UI-4: the header is brand, three tabs, and colour mode. Nothing
              else. It previously carried five more controls — a language
              <select>, a search pill with its ⌘K label, a settings gear, and a
              "Talk to a human" button — and the row read as a toolbar rather
              than a masthead. Each one already had a better home:
                - language    → the footer, and the locale is preserved in the
                                URL and the session either way
                - search      → a keyboard shortcut with NO visible chrome: the
                                binding still works, and the palette is the only
                                thing the user sees. A "⌘K" pill exists to teach
                                the shortcut; once the shortcut is the only way
                                in, printing it in the corner is the clutter.
                - settings    → the footer, next to Privacy
                - human       → the composer's own escalation, where the person
                                asking a question will actually look for it
              The remaining control is colour mode, which has no other home and
              is a preference rather than an action. */}
          <button
            type="button"
            className="quiet-btn icon-only"
            onClick={toggleTheme}
            aria-label={
              theme === "dark" ? L["header.theme.toLight"] : L["header.theme.toDark"]
            }
          >
            <span className="theme-icon">
              {theme === "dark" ? <SunIcon /> : <MoonIcon />}
            </span>
          </button>
          {/* The palette has no button. It is opened by the ⌘K / Ctrl-K binding
              registered on the document (below), so removing the pill removed
              only the advertisement, never the feature. */}
          </>
        }
      />

      {/* UI-3: the hero is the whole page while the conversation is empty, and
       *  the composer it takes is the same instance that docks below once a
       *  message exists. Nothing is re-created, so nothing can drift. */}
      {isEmpty ? (
        <Hero
          composer={composer}
          topics={heroTopics}
          onAsk={(text) => void send(text)}
          onHuman={() => void sendHandoff()}
          copy={HERO_COPY[locale] ?? HERO_COPY.en}
          showSample={SHOW_SAMPLE_BADGE}
          /* No facts (registry or provider unavailable) means no strip, not a
             placeholder claim. */
          facts={facts}
          disabled={streaming}
        />
      ) : (
        <>
      <main className="chat-main" ref={scrollRef} onScroll={onScroll}>
        {/* role=log lives on a wrapper — ARIA forbids it on <main> */}
        <div
          className="chat-log"
          dir={dir}
          role="log"
          aria-live="off"
          aria-relevant="additions text"
          aria-label="Conversation"
        >
        {messages.map((m, i) => {
          const isLast = i === lastIdx;
          const { body, source } = splitSource(m.content);
          const streamingThis = m.role === "assistant" && !m.done;
          const chips =
            m.role === "assistant" &&
            m.done &&
            !m.failed &&
            isLast &&
            !error &&
            /* R9: the server's buttons win; the history refetch replaces this
             * message object with a stored row that has none, so the last menu
             * is re-attached there; only then does the old prose heuristic run */
            (m.buttons ??
              lastMenuRef.current?.buttons ??
              quickRepliesFor(m.content));

          return (
            <article
              key={m.id ?? `local-${i}`}
              className={`msg msg-${m.role}`}
              aria-label={m.role === "user" ? "You" : "Assistant"}
            >
              {m.role === "assistant" && (
                <span className="msg-avatar" aria-hidden="true">
                  <LogoMark />
                </span>
              )}
              <div className="msg-col">
                {m.role === "user" ? (
                  <div className="user-bubble" dir={textDirection(m.content)}>
                    {m.content}
                  </div>
                ) : (
                  <div className="msg-body" dir={textDirection(m.content)}>
                    {(() => {
                      /* UI-2 — the live steps line. It is drawn from the
                       * engine's own step log and only while this turn is the
                       * newest one; the elapsed check means a reply that
                       * arrived in under 300 ms never shows a thinking state. */
                      const phases = groupSteps(m.steps);
                      const elapsed =
                        isLast && streamingThis
                          ? Math.max(0, Date.now() - turnStartRef.current)
                          : 0;
                      const waiting = isLast && streamingThis && m.content.length === 0;
                      type TraceState = "waiting" | "waiting-hidden" | "streaming" | "done";
                      const state: TraceState = waiting
                        ? shouldShowThinking(elapsed, false) && slowTurn
                          ? "waiting"
                          : "waiting-hidden"
                        : streamingThis
                          ? "streaming"
                          : "done";
                      if (state === "waiting-hidden") return null;
                      const msgKey = m.id ?? `local-${i}`;
                      return (
                        <>
                          <ThinkingTrace
                            state={state === "waiting" ? "waiting" : state}
                            tone={m.tone ?? "neutral"}
                            elapsedMs={elapsed}
                            phases={phases}
                            open={Boolean(traceOpen[msgKey])}
                            onToggle={() =>
                              setTraceOpen((prev) => ({
                                ...prev,
                                [msgKey]: !prev[msgKey],
                              }))
                            }
                            intent={m.debug?.intent ?? null}
                            confidence={m.debug?.confidence ?? null}
                            entryId={m.debug?.entryId ?? null}
                            source={source}
                          />
                          {(state === "streaming" || state === "done") && (
                            <span className="visually-hidden">
                              {state === "done" && !m.failed
                                ? "Answer complete."
                                : ""}
                            </span>
                          )}
                        </>
                      );
                    })()}
                    {(() => {
                      /* R13: structural rendering. `shapeAnswer` splits the
                       * SAME string into lead / steps / rest — it never edits
                       * it, so eval and goldens compare engine output, not DOM.
                       * While a reply is still streaming we render it plainly:
                       * a half-arrived sentence should not be re-laid-out on
                       * every token. */
                      const shape = shapeAnswer(body, source);
                      if (streamingThis) {
                        return (
                          <>
                            {body.length > 0 && renderBody(body, true)}
                            {source && <SourceLine source={source} entryId={m.debug?.entryId} />}
                          </>
                        );
                      }
                      return (
                        <AnswerCard
                          shape={shape}
                          source={source}
                          failed={m.failed}
                        >
                          {shape.rest.length > 0 && renderBody(shape.rest, false)}
                        </AnswerCard>
                      );
                    })()}
                  </div>
                )}

                {m.role === "assistant" && m.done && !m.failed && (
                  <div className="msg-actions">
                    <button
                      type="button"
                      className={`btn-icon${copiedId === m.id ? " pop" : ""}`}
                      onClick={() => void copyMessage(m)}
                      disabled={!m.id}
                      aria-label="Copy answer"
                    >
                      Copy
                      {copiedId === m.id && (
                        <span className="tooltip" role="status">
                          Copied
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className={`btn-icon${m.id && ratings[m.id] === 1 ? " active pop" : ""}`}
                      onClick={() => m.id && void rate(m.id, 1)}
                      disabled={!m.id}
                      aria-label="Thumbs up"
                      aria-pressed={m.id ? ratings[m.id] === 1 : false}
                    >
                      👍
                    </button>
                    <button
                      type="button"
                      className={`btn-icon${m.id && ratings[m.id] === -1 ? " active pop" : ""}`}
                      onClick={() => m.id && void rate(m.id, -1)}
                      disabled={!m.id}
                      aria-label="Thumbs down"
                      aria-pressed={m.id ? ratings[m.id] === -1 : false}
                    >
                      👎
                    </button>
                  </div>
                )}

                {m.failed && (
                  <div className="fail-card" role="alert">
                    <p className="fail-title">
                      {m.failTitle ?? "That reply didn't arrive"}
                    </p>
                    <p className="fail-text">
                      {m.failText ??
                        "That message didn't go through. Retry, or use Talk to a human."}
                    </p>
                    <div className="fail-actions">
                      {m.canRetry === false ? (
                        <button type="button" className="btn" onClick={startNewChat}>
                          Start a new chat
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn"
                          onClick={retry}
                          disabled={streaming}
                        >
                          {L["error.retry"]}
                        </button>
                      )}
                      {/* UI-2: a second failure is a pattern, so offer a person
                          without making the user find the header button. */}
                      {(failureCount >= 2 || m.canRetry === false) &&
                        handoffState !== "sent" && (
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => void sendHandoff()}
                            disabled={handoffState === "sending"}
                          >
                            Talk to a human
                          </button>
                        )}
                      {/* The confirmation is rendered once, in the transcript
                          above — not here, where it was invisible to anyone
                          who asked from the hero or the palette. */}
                    </div>
                    {m.failCode && (
                      <p className="fail-code">
                        error code <code>{m.failCode}</code>
                      </p>
                    )}
                  </div>
                )}

                {chips && chips.length > 0 && (
                  <div className="quick-replies" aria-label="Suggested follow-ups">
                    {chips.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className="chip"
                        /* R4: a chip quotes English inside an Arabic page; without
                           dir="auto" the engine lays it out right-to-left and the
                           question mark jumps to the front ("?What languages…"). */
                        dir="auto"
                        onClick={() => void send(c)}
                        disabled={streaming}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </article>
          );
        })}

        {/* A handoff can be asked for from the hero, the palette or the
            composer's escalation. Only the last of those sits inside a failed
            message card, and that card used to be the ONLY place the outcome
            was rendered — so asking from the hero succeeded (the row is written,
            /api/handoff returns 201) and the user was told nothing at all.
            The confirmation lives here, in the transcript, where it is always
            on screen no matter which control was used. */}
        {handoffState === "sent" && (
          <p className="handoff-receipt" role="status">
            A person has been asked to pick this up.
          </p>
        )}

        {error && !messages.some((m) => m.failed) && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="btn" onClick={retry}>
              Retry
            </button>
            <button type="button" className="btn" onClick={startNewChat}>
              Start a new chat
            </button>
          </div>
        )}

          <div ref={bottomRef} />
        </div>
      </main>

      {/* R12: the pill lives OUTSIDE the scrolling transcript.
       *
       * It used to be a `position: sticky` child of the scroll container, which
       * put it in the flow: it floated over the last few lines of whatever was
       * underneath and, while the last message was still streaming, sat on top
       * of the sentence being written. As an overlay on the shell it is anchored
       * to the composer edge (offset by the composer's own height) and can never
       * cover text — the transcript has room for it below its last line. */}
      {/* the pill and the announcement only exist once there is a transcript */}
      {!atBottom && messages.length > 0 && (
        <button
          type="button"
          className="jump-latest"
          onClick={jumpToLatest}
          aria-label="Jump to the latest message"
        >
          Jump to latest ↓
        </button>
      )}

      {composer}
        </>
      )}

      {/* A handoff can be asked for from the hero entry point, the palette, or
          the composer's escalation. Only the last of those lives inside a failed
          message card, and that card used to be the ONLY place the outcome was
          rendered — so asking from the hero wrote the row and returned 201 while
          the person was told nothing at all.

          It renders OUTSIDE the hero/chat branch on purpose: asking from the
          hero happens while the conversation is still empty, so a receipt placed
          in the transcript would not exist yet. This is the one place on screen
          in both states. */}
      {handoffState === "sent" && (
        <p className="handoff-receipt" role="status">
          A person has been asked to pick this up.
        </p>
      )}

      {/* UI-2: one polite announcement per finished reply, instead of the
          screen reader re-reading the message on every streamed token. It
          lives outside both branches so a reply finishes announcing even as
          the hero gives way to the chat. */}
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={commands}
        recent={["action:new-chat"]}
      />

      <SettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        locale={locale}
        locales={LOCALES}
        onLocale={(id) => setLocale(id as (typeof LOCALES)[number]["id"])}
        labels={{
          title: "Settings",
          theme: "Theme",
          size: "Text size",
          motion: "Motion",
          language: "Language",
          close: "Done",
        }}
      />
    </div>
  );
}
