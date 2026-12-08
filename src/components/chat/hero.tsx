"use client";

/**
 * The hero — the first thing a person sees.
 *
 * The brief: "Large serif greeting that changes by time of day and language, a
 * one-line value statement, and a prominent composer centered under it. Under
 * the composer: suggestion cards… a quiet row for primary entry points…
 * Background: soft gradient wash plus grain, with a very slow ambient motion
 * that stops under prefers-reduced-motion."
 *
 * Deliberate decisions:
 *
 *  - The greeting is computed from the CLIENT clock, but rendered as a stable
 *    server placeholder first and swapped after mount. Rendering the local hour
 *    during SSR would either bake the server's timezone into the HTML or
 *    produce a hydration mismatch; a placeholder that is *not* one of the four
 *    greetings avoids both.
 *  - Cards are driven by the topic registry through hero-suggestions.ts, ranked
 *    by answerability and rotated by day. Nothing here invents a topic.
 *  - The composer is NOT duplicated: the page passes in the real composer as
 *    `composer`, so the hero and the chat share one textarea, one focus state,
 *    one character counter. A second composer would be a second set of bugs.
 *  - Entry points are data (ENTRY_POINTS), and the "Talk to a human" one calls
 *    back into the existing handler instead of faking a message.
 */

import { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  CalendarDays,
  GraduationCap,
  Languages,
  MessageCircleQuestion,
  NotebookPen,
  Stethoscope,
  UserRound,
} from "lucide-react";
import { LogoMark, Wordmark } from "@/components/brand/logo";
import { ENTRY_POINTS, greetingKey, heroCards, type HeroTopic } from "./hero-suggestions";

const ICONS = {
  calendar: CalendarDays,
  "book-open": BookOpen,
  "graduation-cap": GraduationCap,
  languages: Languages,
  stethoscope: Stethoscope,
  notes: NotebookPen,
  general: MessageCircleQuestion,
  "user-round": UserRound,
} as const;

type LucideLike = (typeof ICONS)[keyof typeof ICONS];

function iconFor(group: string): LucideLike {
  if (group in ICONS) return ICONS[group as keyof typeof ICONS];
  return ICONS.general;
}

/**
 * The two numbers behind "74 languages". `confirmed` is the honest qualifier:
 * the registry lists 74 languages, three of which have interpreters confirmed
 * today and 71 of which are available on request. Printing the big number
 * without that distinction would be a claim the service does not meet, so the
 * split lives in the tooltip and in the screen-reader text, and the numbers are
 * counted from the YAML on every request.
 */
export type HeroFacts = { languages: number; confirmed: number; engine: string };

export type HeroProps = {
  /** the real composer, docked under the greeting */
  composer: React.ReactNode;
  topics: HeroTopic[];
  /** send a message (the card's `ask`) */
  onAsk: (text: string) => void;
  /** the "Talk to a human" entry point, handled by the page */
  onHuman: () => void;
  /** localised strings; the page owns i18n */
  copy: {
    greeting: Record<"morning" | "afternoon" | "evening" | "night", string>;
    value: string;
    sample: string;
    suggestionsLabel: string;
    entriesLabel: string;
  };
  /** true while content is sample; the badge disappears when config flips it */
  showSample: boolean;
  /**
   * Facts for the strip under the value line: how many languages the registry
   * lists, and which engine is answering. Both are counted on the server from
   * `data/languages.yaml` and the live provider — not typed into a string — so
   * the strip cannot claim something the deployment is not doing.
   */
  /** null when the registry or provider could not be read: then no strip at
   *  all, because a guessed number is worse than a missing one */
  facts: HeroFacts | null;
  disabled?: boolean;
};

export function Hero({
  composer,
  topics,
  onAsk,
  onHuman,
  copy,
  showSample,
  facts,
  disabled,
}: HeroProps) {
  const [greeting, setGreeting] = useState<keyof typeof copy.greeting | null>(null);

  /* After mount only: the user's clock, not the server's. */
  useEffect(() => {
    setGreeting(greetingKey(new Date()));
  }, []);

  /* six, not five: five cards leave a ragged 3+2 second row, and the brief
   * asks for 4-6. Six fills two clean rows at desktop width. */
  const cards = useMemo(() => heroCards(topics, { count: 6 }), [topics]);

  return (
    <section className="hero" aria-labelledby="hero-greeting">
      {/* the wash sits behind the whole hero and never behind body text */}
      <div className="hero-wash" aria-hidden="true" />

      <div className="hero-inner">
        <div className="hero-brand">
          <LogoMark size={30} />
          <Wordmark size="sm" />
        </div>

        {/* `key` on the h1 makes the greeting re-run its entrance when it
            changes, and keeps the text node stable when it does not. */}
        <h1 className="hero-greeting" id="hero-greeting">
          {greeting ? (
            <span key={greeting} className="hero-greeting-line">
              {copy.greeting[greeting]}
            </span>
          ) : (
            /* placeholder: NOT one of the four greetings, so it can never be
               mistaken for the real one nor mismatch it on hydration */
            <span className="hero-greeting-line hero-greeting-placeholder">&nbsp;</span>
          )}
        </h1>

        <p className="hero-value">{copy.value}</p>

        {/* The old badge said "SAMPLE CONTENT" — a warning about the product
            printed on the product's own front door. This says what the thing
            actually is, in the same space, at the same size.
            While the deployment is in sample mode a small qualifier stays
            attached to it, because both statements are true at once and the
            config flag still governs it. */}
        {facts && (
        <p className="fact-strip">
          <span
            className="fact"
            title={
              facts.confirmed
                ? `${facts.confirmed} confirmed now · ${facts.languages - facts.confirmed} more available on request`
                : undefined
            }
          >
            <span className="fact-num">{facts.languages}</span> Languages
            {facts.confirmed > 0 && (
              <span className="visually-hidden">
                {` (${facts.confirmed} confirmed now, ${facts.languages - facts.confirmed} available on request)`}
              </span>
            )}
          </span>
          <span className="fact-sep" aria-hidden="true">
            ·
          </span>
          <span className="fact">{facts.engine}</span>
          {showSample && (
            <span className="fact-sample" title={copy.sample}>
              {copy.sample}
            </span>
          )}
        </p>
        )}

        <div className="hero-composer">{composer}</div>

        {cards.length > 0 && (
          <div className="hero-suggestions" role="group" aria-label={copy.suggestionsLabel}>
            {cards.map((card, i) => {
              const Icon = iconFor(card.group);
              return (
                <button
                  key={card.id}
                  type="button"
                  className="suggestion-tile"
                  style={{ "--i": i } as React.CSSProperties}
                  onClick={() => onAsk(card.ask)}
                  disabled={disabled}
                >
                  <span className="suggestion-tile-icon" aria-hidden="true">
                    <Icon size={17} strokeWidth={1.75} />
                  </span>
                  <span className="suggestion-tile-title">{card.title}</span>
                  <span className="suggestion-tile-hint">{card.hint}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="hero-entries" role="group" aria-label={copy.entriesLabel}>
          {ENTRY_POINTS.map((entry) => {
            const Icon = iconFor(entry.icon);
            return (
              <button
                key={entry.id}
                type="button"
                className="entry-point"
                onClick={() => (entry.ask === "__human__" ? onHuman() : onAsk(entry.ask))}
                disabled={disabled}
              >
                <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                <span>{entry.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
