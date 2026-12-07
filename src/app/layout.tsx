import type { Metadata } from "next";
import { headers } from "next/headers";
import { Inter, Newsreader, Noto_Sans_Bengali } from "next/font/google";
import "./globals.css";

/* Free open fonts (OFL): Newsreader for title/welcome/answer headings,
 * Inter for UI + body. font-display: swap via next/font. */
const sans = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const serif = Newsreader({
  subsets: ["latin"],
  variable: "--font-serif",
  display: "swap",
});

/* Bengali text needs a font that actually has the script: Inter and Newsreader
 * do not, and the system fallback on Linux/Android renders Bengali with the
 * wrong conjunct forms. Noto Sans Bengali (OFL) ships with the app, so a
 * Bengali sentence never depends on what the device happens to have. */
const bengali = Noto_Sans_Bengali({
  subsets: ["bengali"],
  weight: ["400", "500", "600"],
  variable: "--font-bengali",
  display: "swap",
});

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
      className={`${sans.variable} ${serif.variable} ${bengali.variable}`}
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
