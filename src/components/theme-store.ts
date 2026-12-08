/**
 * Theme + reading preferences, in one place.
 *
 * Three things have to agree: the pre-paint script in layout.tsx (no flash),
 * this store (the settings sheet), and the CSS (which reads data-* attributes).
 * They agree because the KEYS and the ALLOWED VALUES are defined once, here, and
 * the inline script is generated from them rather than being a hand-written
 * copy of the same strings.
 *
 * Everything is stored locally. Nothing is sent anywhere: a reading preference
 * is not the product's business.
 */

export const THEME_KEY = "voxrelay-theme";
export const TEXT_SIZE_KEY = "voxrelay-text-size";
export const MOTION_KEY = "voxrelay-motion";

export const THEMES = ["light", "dark", "high-contrast", "system"] as const;
export type ThemeChoice = (typeof THEMES)[number];

export const TEXT_SIZES = ["sm", "md", "lg"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

export type MotionChoice = "full" | "reduced";

/** Which theme a choice actually paints, right now. */
export function resolveTheme(choice: ThemeChoice): "light" | "dark" | "high-contrast" {
  if (choice !== "system") return choice;
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * The pre-paint script. Runs before the first byte of body is painted, so a
 * dark-theme reader never sees a white flash. It is generated here (not written
 * inline in the layout) so the key names cannot drift from the store.
 *
 * It must not throw: a browser with storage disabled still has to render.
 */
export function themeBootScript(): string {
  return `(function(){try{
    var T=${JSON.stringify(THEMES)}, S=${JSON.stringify(TEXT_SIZES)};
    var t=localStorage.getItem(${JSON.stringify(THEME_KEY)})||"system";
    if(T.indexOf(t)<0)t="system";
    if(t==="system")t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";
    document.documentElement.dataset.theme=t;
    var s=localStorage.getItem(${JSON.stringify(TEXT_SIZE_KEY)})||"md";
    if(S.indexOf(s)<0)s="md";
    document.documentElement.dataset.textSize=s;
    var m=localStorage.getItem(${JSON.stringify(MOTION_KEY)})||"full";
    if(m==="reduced")document.documentElement.dataset.motion="reduced";
  }catch(e){document.documentElement.dataset.theme="light";}})();`;
}

/** Read the stored choice, tolerating a browser that refuses to answer. */
export function readPreference<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw && (allowed as readonly string[]).includes(raw)) return raw as T;
  } catch {
    /* storage blocked: fall through to the default rather than throwing */
  }
  return fallback;
}

export function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage blocked: the choice applies for this page view only */
  }
}

/** Apply a choice to the document, resolving "system" through the media query. */
export function applyTheme(choice: ThemeChoice): void {
  document.documentElement.dataset.theme = resolveTheme(choice);
}

export function applyTextSize(size: TextSize): void {
  document.documentElement.dataset.textSize = size;
}

export function applyMotion(motion: MotionChoice): void {
  if (motion === "reduced") document.documentElement.dataset.motion = "reduced";
  else delete document.documentElement.dataset.motion;
}
