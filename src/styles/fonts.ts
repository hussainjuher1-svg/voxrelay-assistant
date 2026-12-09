/**
 * Fonts — self-hosted, one import per family.
 *
 * WHY NOT `next/font/google`: it downloads at BUILD time. This project has to
 * build on a machine with no route to fonts.googleapis.com (CI, a locked-down
 * review box, the sandbox this was written in), and a build that needs Google
 * to succeed is a build that fails for reasons unrelated to our code. The
 * `@fontsource` packages ship the same OFL woff2 files in node_modules, so they
 * are served from our own origin, immutably cached, with `font-display: swap`
 * already set in their @font-face rules.
 *
 * What the brief asked for and we keep: display swap, one variable per role,
 * a tuned fallback stack, optical sizing on the serif.
 * What we lose: automatic fallback metric overrides. The stacks below are tuned
 * by hand and documented in docs/design/identity.md.
 */

/* Latin UI + body. Variable weight axis 100-900. */
import "@fontsource-variable/inter";

/* Display serif, WITH the optical-size axis: `opsz.css` carries the full
 * 6-72opsz range, so a 48px greeting is drawn differently from a 20px card
 * title instead of being a scaled-up small text. */
import "@fontsource-variable/newsreader/opsz.css";
import "@fontsource-variable/newsreader/opsz-italic.css";

/* Bengali — serif for headings, sans (Hind Siliguri) for body, because Bengali
 * needs more line-height than Latin and Hind tolerates it well. */
import "@fontsource/noto-serif-bengali/400.css";
import "@fontsource/noto-serif-bengali/600.css";
import "@fontsource/hind-siliguri/400.css";
import "@fontsource/hind-siliguri/600.css";

/* Arabic / Urdu — Naskh, the readable book hand rather than a display face. */
import "@fontsource/noto-naskh-arabic/400.css";
import "@fontsource/noto-naskh-arabic/700.css";

/**
 * The CSS custom properties the app reads. Names are unchanged from earlier
 * rounds (--font-sans, --font-serif, --font-bengali) so no component had to be
 * touched, and every stack ends in a real system fallback: a page is readable
 * before any font file lands.
 */
export const fontVariables = {
  "--font-sans":
    "'Inter Variable', 'Inter', 'Instrument Sans', -apple-system, BlinkMacSystemFont, system-ui, sans-serif",
  "--font-serif":
    "'Newsreader Variable', 'Newsreader', 'Source Serif 4', Georgia, 'Times New Roman', serif",
  "--font-bengali":
    "'Hind Siliguri', 'Noto Serif Bengali', 'Noto Sans Bengali', system-ui, sans-serif",
  "--font-bengali-serif": "'Noto Serif Bengali', 'Hind Siliguri', Georgia, serif",
  "--font-arabic": "'Noto Naskh Arabic', 'Geeza Pro', 'Segoe UI', serif",
} as Record<string, string>;
