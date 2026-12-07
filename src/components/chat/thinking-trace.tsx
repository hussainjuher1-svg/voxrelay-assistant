"use client";

import { useId } from "react";
import {
  BAND_LABEL,
  DETAILS_LABEL,
  STEP_LABELS,
  THINKING_LABEL,
  TRACE_LABEL,
  TRACE_TITLE,
  intentLabel,
  type Tone,
} from "./step-labels";
import { formatMs, knownMs, type Phase } from "./steps";

/**
 * UI-2 — the live steps line and the "How I answered" panel.
 *
 * States, in the order a person meets them:
 *
 *   waiting    no bytes yet and the turn has passed 300 ms -> "Thinking…"
 *                                                          (expands by itself)
 *   streaming  text is arriving -> the line collapses, keeps the phase ticks
 *   done       the reply is finished -> one button re-opens the record
 *
 * Nothing here is timed by a script: the component is a pure function of the
 * turn's real elapsed time and the engine's real step log. A turn under 300 ms
 * renders no thinking state at all (`shouldShowThinking`).
 */
export type TraceState = "waiting" | "streaming" | "done";

export type TraceProps = {
  state: TraceState;
  tone: Tone;
  /** real elapsed time since the message was sent */
  elapsedMs: number;
  phases: Phase[];
  open: boolean;
  onToggle: () => void;
  /** "How I answered" details, all from the `done` event */
  intent?: string | null;
  confidence?: number | null;
  entryId?: string | null;
  source?: string | null;
  /** shown while waiting: nothing. while streaming: nothing. */
};

function Tick({ ok }: { ok: boolean }) {
  return (
    <svg
      className="tick"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      aria-hidden="true"
      data-ok={ok ? "1" : "0"}
    >
      <path
        d={ok ? "M3.5 8.5l3 3 6-7" : "M4.5 8h7"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ThinkingTrace({
  state,
  tone,
  elapsedMs,
  phases,
  open,
  onToggle,
  intent,
  confidence,
  entryId,
  source,
}: TraceProps) {
  const panelId = useId();
  const live = state === "waiting";
  const hasPhases = phases.length > 0;

  /* No steps and no reply: the honest "Thinking…" spinner with no fake list. */
  if (live) {
    return (
      <div className="trace trace-live" data-state="waiting">
        <p className="trace-line">
          <span className="trace-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="trace-label" lang="en">
            {THINKING_LABEL[tone]}
          </span>
          {hasPhases && (
            <span className="trace-count">
              {phases.length} {phases.length === 1 ? "step" : "steps"}
            </span>
          )}
        </p>
        {hasPhases && (
          <ol className="trace-phases trace-phases-live">
            {phases.map((p) => (
              <li key={p.key}>
                <Tick ok />
                <span lang="en">{STEP_LABELS[tone][p.key]}</span>
                <span className="trace-ms">{formatMs(p.ms)}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    );
  }

  if (!hasPhases && !intent) return null;

  const band = confidence === null || confidence === undefined ? null : confidence;
  const bandName =
    band === null ? null : band >= 0.8 ? BAND_LABEL.high : band >= 0.55 ? BAND_LABEL.medium : BAND_LABEL.low;

  return (
    <div className="trace" data-state={state}>
      <button
        type="button"
        className="trace-line trace-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
      >
        <Tick ok />
        <span className="trace-label" lang="en">
          {TRACE_LABEL[tone]}
        </span>
        <span className="trace-count">
          {hasPhases
            ? `${phases.length} ${phases.length === 1 ? "step" : "steps"} · ${formatMs(knownMs(phases))}`
            : "details"}
        </span>
        <svg
          className="trace-chevron"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          aria-hidden="true"
          data-open={open ? "1" : "0"}
        >
          <path
            d="M4 6.5l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      <div className="trace-panel" id={panelId} hidden={!open}>
        {hasPhases && (
          <ol className="trace-phases">
            {phases.map((p) => (
              <li key={p.key}>
                <Tick ok />
                <span lang="en">{STEP_LABELS[tone][p.key]}</span>
                <span className="trace-ms">{formatMs(p.ms)}</span>
              </li>
            ))}
          </ol>
        )}
        <dl className="trace-meta">
          {intent && (
            <div>
              <dt>{DETAILS_LABEL.intent}</dt>
              <dd>{intentLabel(intent)}</dd>
            </div>
          )}
          {bandName && (
            <div>
              <dt>{DETAILS_LABEL.confidence}</dt>
              <dd>
                <span className="band" data-band={bandName}>
                  {bandName}
                </span>
                <span className="trace-raw">{Math.round((band ?? 0) * 100)}%</span>
              </dd>
            </div>
          )}
          {(entryId || source) && (
            <div>
              <dt>{DETAILS_LABEL.entry}</dt>
              <dd className="mono" translate="no">
                {source ?? entryId}
                {source && entryId ? <span className="trace-raw"> {entryId}</span> : null}
              </dd>
            </div>
          )}
          <div>
            <dt>{DETAILS_LABEL.tone}</dt>
            <dd>{tone}</dd>
          </div>
        </dl>
        <p className="trace-note">
          These are the engine&apos;s own steps and timings for this reply.
        </p>
      </div>
    </div>
  );
}

/** The full record, for reviewers: header + title used by the panel button. */
export function traceTitle(tone: Tone): string {
  return TRACE_TITLE[tone];
}
