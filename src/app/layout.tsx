import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";
import { fontVariables } from "@/styles/fonts";
import { themeBootScript } from "@/components/theme-store";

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
/* UI-3: the font stacks now live with their @font-face imports in
 * src/styles/fonts.ts — self-hosted OFL files, no build-time network call. */


/* Next 15 moved themeColor out of metadata; putting it there is a warning in
 * every route that inherits the layout, which is how a real warning gets
 * ignored. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F4F0E6" },
    { media: "(prefers-color-scheme: dark)", color: "#1C1A17" },
  ],
};

export const metadata: Metadata = {
  title: "VoxRelay Assistant",
  description:
    "Ask about booking, languages or medical terms — or talk to a human.",
  /* UI-3: the icon set. app/icon.svg and app/apple-icon.png are Next's file
   * conventions and are picked up automatically; the manifest carries the
   * 192/512 PNGs for an installed app. */
  manifest: "/manifest.webmanifest",
  applicationName: "VoxRelay",
  icons: {
    icon: [
      { url: "/icons/favicon.svg", type: "image/svg+xml" },
      { url: "/icons/favicon-32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180" }],
  },
};

/* Apply the saved theme, text size and motion choice before first paint, so a
 * dark-theme reader never sees a white flash. The script is GENERATED from the
 * same constants the settings sheet writes (src/components/theme-store.ts), so
 * a key name cannot drift between the two. */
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
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeBootScript() }} />
        {children}
      </body>
    </html>
  );
}
