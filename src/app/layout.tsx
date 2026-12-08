import type { Metadata } from "next";
import { headers } from "next/headers";
import "./globals.css";

/**
 * Fonts.
 *
 * `next/font/google` downloads the files at BUILD time, which made the build
 * fail in any environment without outbound access to fonts.googleapis.com —
 * a CI box, a locked-down network, this sandbox. The app must build anywhere,
 * so the fetch is opt-in:
 *
 *   - self-hosted files win: drop the OFL woff2 files into `public/fonts/`
 *     and the `@font-face` block at the top of globals.css serves them;
 *   - otherwise the vendored font stack in globals.css applies (Inter /
 *     Newsreader / Noto Sans Bengali by family name, then the system stack,
 *     which includes a real Bengali face on most platforms).
 *
 * Nothing about the rendering contract changes — the CSS variables
 * (--font-sans, --font-serif, --font-bengali) keep their names and their
 * fallbacks, so a page never waits on a network font to be readable.
 */
const fontVariables = {
  "--font-sans": "'Inter', -apple-system, system-ui, sans-serif",
  "--font-serif": "'Newsreader', Georgia, serif",
  "--font-bengali": "'Noto Sans Bengali', 'Hind Siliguri', system-ui, sans-serif",
} as Record<string, string>;

export const metadata: Metadata = {
  title: "VoxRelay Assistant",
  description:
    "AI helper for the VoxRelay remote-interpreting operations platform",
};

/* Apply the saved theme (or the system setting) before first paint. */
const themeScript = `try {
  var t = localStorage.getItem("voxrelay-theme");
  if (t !== "light" && t !== "dark") {
    t = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  document.documentElement.dataset.theme = t;
} catch (e) { document.documentElement.dataset.theme = "light"; }`;

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  /* R0: the pre-paint theme script is inline, so it must carry the CSP nonce
   * that src/middleware.ts minted for this request. */
  const h = await headers();
  const nonce = h.get("x-nonce") ?? undefined;
  /* CSRF-1: the signed token travels in the document, not only in a cookie.
   * If the browser never stored (or never exposed) the cookie, this meta tag is
   * still there and the first message works. */
  const csrfToken = h.get("x-csrf-token") ?? "";
  return (
    <html
      lang="en"
      style={fontVariables as React.CSSProperties}
      suppressHydrationWarning
    >
      <head>
        <meta name="csrf-token" content={csrfToken} />
      </head>
      <body>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
        {children}
      </body>
    </html>
  );
}
