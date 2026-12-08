"use client";

/**
 * The answer card — structural rendering, zero text changes.
 *
 * Same contract as `answer-shape.ts`: this component lays out a string it is
 * given and never produces or edits one. It exists because a wall of prose is
 * harder to read than a lead sentence, a numbered run, and a labelled source,
 * and because the four semantic tones need somewhere to live.
 *
 * Accessibility notes that are not optional:
 *   - the tone is conveyed by a text label (`Confirmed`, `Not confirmed`, …)
 *     and a border/weight change, not by hue alone;
 *   - an ordered run renders as <ol> so a screen reader announces "step 2 of 5";
 *   - the source is a real element inside the card, not a floating chip with a
 *     tooltip, so it survives a copy-paste and a print.
 */

import type { AnswerShape } from "./answer-shape";

export function AnswerCard({
  shape,
  source,
  children,
  failed,
}: {
  shape: AnswerShape;
  source: string | null;
  /** the already-rendered, unmodified body (links/bold applied by the caller) */
  children?: React.ReactNode;
  failed?: boolean;
}) {
  const tone = failed ? "risk" : shape.tone;
  return (
    <div className={`answer-card tone-${tone}`} data-tone={tone}>
      {shape.toneLabel && !failed && (
        <span className="answer-tone" data-tone={tone}>
          <span className="answer-tone-dot" aria-hidden="true" />
          {shape.toneLabel}
        </span>
      )}

      {shape.lead && <p className="answer-lead">{shape.lead}</p>}

      {shape.steps.length > 0 && (
        <ol className="answer-steps">
          {shape.steps.map((step, i) => (
            <li key={i}>
              <span className="answer-step-num" aria-hidden="true">
                {i + 1}
              </span>
              <span className="answer-step-text">{step}</span>
            </li>
          ))}
        </ol>
      )}

      {children}

      {source && (
        <p className="answer-source" data-tone={tone}>
          <span className="answer-source-label">Source</span>
          <span className="answer-source-value" translate="no">
            {source}
          </span>
        </p>
      )}
    </div>
  );
}
