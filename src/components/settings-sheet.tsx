"use client";

/**
 * The settings sheet.
 *
 * Theme (light / dark / high contrast / system), text size, motion, language.
 * Everything is stored locally and applied instantly — there is no Save button
 * because there is nothing to submit: a preference that requires confirmation is
 * a preference the product is unsure about.
 *
 * Accessibility decisions that matter more than the layout:
 *   - it is a modal dialog: focus is trapped, Escape closes, the background is
 *     inert to the pointer, and focus returns to the button that opened it;
 *   - every option is a real radio, so arrow keys and screen readers work with
 *     no JavaScript of our own;
 *   - the current value is shown as text next to the control, not only as a
 *     pressed state, because "which theme am I on" should not require squinting
 *     at a swatch.
 */

import { useEffect, useRef, useState } from "react";
import { Check, MonitorCog, Moon, Sun, SunMoon } from "lucide-react";
import {
  MOTION_KEY,
  TEXT_SIZE_KEY,
  TEXT_SIZES,
  THEME_KEY,
  THEMES,
  readPreference,
  writePreference,
  applyMotion,
  applyTextSize,
  applyTheme,
  type MotionChoice,
  type TextSize,
  type ThemeChoice,
} from "./theme-store";

const THEME_LABEL: Record<ThemeChoice, string> = {
  light: "Light",
  dark: "Dark",
  "high-contrast": "High contrast",
  system: "Match system",
};

const THEME_ICON: Record<ThemeChoice, React.ReactNode> = {
  light: <Sun size={16} strokeWidth={1.75} />,
  dark: <Moon size={16} strokeWidth={1.75} />,
  "high-contrast": <MonitorCog size={16} strokeWidth={1.75} />,
  system: <SunMoon size={16} strokeWidth={1.75} />,
};

const SIZE_LABEL: Record<TextSize, string> = { sm: "Small", md: "Medium", lg: "Large" };

export function SettingsSheet({
  open,
  onClose,
  locale,
  locales,
  onLocale,
  labels,
}: {
  open: boolean;
  onClose: () => void;
  locale: string;
  locales: Array<{ id: string; label: string }>;
  onLocale: (id: string) => void;
  labels: { title: string; theme: string; size: string; motion: string; language: string; close: string };
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previous = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previous.current = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    panel?.querySelector<HTMLElement>("input, button, select")?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panel) return;
      /* focus trap: the sheet is the only thing that can be reached */
      const focusable = panel.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previous.current?.focus();
    };
  }, [open, onClose]);

  /* The choices are STATE, not a read at render time.
   *
   * Reading localStorage inside render works exactly once: the sheet applies the
   * preference to <html>, but nothing re-renders the sheet, so the radio you just
   * clicked never shows as checked. The browser test caught this ("the radio
   * stayed on Match system after choosing Dark") — a settings panel that does not
   * reflect its own setting. */
  const [theme, setTheme] = useState<ThemeChoice>(() =>
    readPreference<ThemeChoice>(THEME_KEY, THEMES, "system"),
  );
  const [size, setSize] = useState<TextSize>(() =>
    readPreference<TextSize>(TEXT_SIZE_KEY, TEXT_SIZES, "md"),
  );
  const [motion, setMotion] = useState<MotionChoice>(() =>
    readPreference<MotionChoice>(MOTION_KEY, ["full", "reduced"], "full"),
  );

  if (!open) return null;

  const pickTheme = (next: ThemeChoice) => {
    setTheme(next);
    writePreference(THEME_KEY, next);
    applyTheme(next);
  };
  const pickSize = (next: TextSize) => {
    setSize(next);
    writePreference(TEXT_SIZE_KEY, next);
    applyTextSize(next);
  };
  const pickMotion = (next: MotionChoice) => {
    setMotion(next);
    writePreference(MOTION_KEY, next);
    applyMotion(next);
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        className="settings-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        ref={panelRef}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="sheet-head">
          <h2 id="settings-title">{labels.title}</h2>
          <button type="button" className="quiet-btn" onClick={onClose}>
            {labels.close}
          </button>
        </header>

        <fieldset className="sheet-group">
          <legend>{labels.theme}</legend>
          <div className="sheet-options">
            {THEMES.map((t) => (
              <label key={t} className={`sheet-option${theme === t ? " is-on" : ""}`}>
                <input
                  type="radio"
                  name="theme"
                  value={t}
                  checked={theme === t}
                  onChange={() => pickTheme(t)}
                />
                <span className="sheet-option-icon" aria-hidden="true">{THEME_ICON[t]}</span>
                <span>{THEME_LABEL[t]}</span>
                {theme === t && <Check size={14} aria-hidden="true" className="sheet-check" />}
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="sheet-group">
          <legend>{labels.size}</legend>
          <div className="sheet-options sheet-options-row">
            {TEXT_SIZES.map((s) => (
              <label key={s} className={`sheet-option${size === s ? " is-on" : ""}`}>
                <input
                  type="radio"
                  name="text-size"
                  value={s}
                  checked={size === s}
                  onChange={() => pickSize(s)}
                />
                <span className={`sheet-sample sheet-sample-${s}`}>Aa</span>
                <span>{SIZE_LABEL[s]}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="sheet-group">
          <legend>{labels.motion}</legend>
          <div className="sheet-options sheet-options-row">
            {(["full", "reduced"] as const).map((m) => (
              <label key={m} className={`sheet-option${motion === m ? " is-on" : ""}`}>
                <input
                  type="radio"
                  name="motion"
                  value={m}
                  checked={motion === m}
                  onChange={() => pickMotion(m)}
                />
                <span>{m === "full" ? "Full motion" : "Reduce motion"}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {locales.length > 1 && (
          <div className="sheet-group">
            <label className="sheet-legend" htmlFor="sheet-lang">{labels.language}</label>
            <select
              id="sheet-lang"
              className="sheet-select"
              value={locale}
              onChange={(e) => onLocale(e.target.value)}
            >
              {locales.map((l) => (
                <option key={l.id} value={l.id}>{l.label}</option>
              ))}
            </select>
          </div>
        )}
      </div>
    </div>
  );
}
