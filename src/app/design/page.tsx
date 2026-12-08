import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LogoMark, Wordmark } from "@/components/brand/logo";

/**
 * /design — the component and token inventory, for review.
 *
 * Dev-only, as the brief asks: in a production build this route 404s, because a
 * page whose job is to show every colour and control is a page that shows the
 * whole product to anyone who guesses the URL.
 *
 * Every value below is read from src/styles/tokens.css through var(); nothing
 * is re-declared, so the page cannot drift from the palette it documents. The
 * three panels apply data-theme on a wrapper, which is why themes are scoped by
 * attribute rather than by media query.
 */

export const metadata: Metadata = {
  title: "Design inventory — VoxRelay",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

const PALETTE = [
  ["paper-0", "raised surface: cards, composer"],
  ["paper-1", "page background"],
  ["paper-2", "sunken, hover, selected"],
  ["paper-3", "dense separators"],
  ["ink-0", "primary text"],
  ["ink-1", "body text"],
  ["ink-2", "secondary text"],
  ["ink-3", "muted: timestamps"],
  ["clay-500", "signature accent"],
  ["clay-600", "accent hover"],
  ["clay-700", "link text"],
  ["clay-100", "accent tint"],
  ["sage-500", "sources, success"],
  ["sage-100", "source chip"],
  ["ochre-500", "warning"],
  ["brick-500", "danger, refusals"],
] as const;

const TYPE = [
  ["hero", "--fs-hero", "Good evening. How can I help?", "serif"],
  ["h1", "--fs-h1", "Page title", "serif"],
  ["h2", "--fs-h2", "Section heading", "serif"],
  ["lead", "--fs-lead", "Reply body — 17px, line-height 1.6, 65ch measure.", "sans"],
  ["body", "--fs-body", "Interface text — 16px.", "sans"],
  ["sm", "--fs-sm", "Labels and chips — 14px.", "sans"],
  ["xs", "--fs-xs", "Timestamps — 13px, tabular numerals: 09:30 12:03", "sans"],
] as const;

export default function DesignPage() {
  /* The brief wants this for review, not for the public. */
  if (process.env.NODE_ENV === "production") notFound();

  return (
    <main className="design-page">
      <header className="design-head">
        <div className="hero-brand">
          <LogoMark size={28} />
          <Wordmark size="md" />
        </div>
        <h1>Design inventory</h1>
        <p>
          Tokens and components in all three themes. Dev-only. Every value here is read
          from <code>src/styles/tokens.css</code>; nothing is re-declared.
        </p>
        <figure>
          <LogoMark size={64} title="VoxRelay mark" />
          <figcaption>Two speech arcs, offset. 16px to 512px.</figcaption>
        </figure>
      </header>

      {(["light", "dark", "high-contrast"] as const).map((theme) => (
        <section key={theme} className="design-theme" data-theme={theme}>
          <h2 className="design-theme-title">{theme}</h2>

          <div className="design-swatches">
            {PALETTE.map(([token, use]) => (
              <div className="design-swatch" key={token}>
                <span
                  className="design-swatch-chip"
                  style={{ background: `var(--${token})` }}
                />
                <code>--{token}</code>
                <small>{use}</small>
              </div>
            ))}
          </div>

          <div className="design-type">
            {TYPE.map(([name, token, sample, family]) => (
              <p
                key={name}
                className="design-type-row"
                style={{
                  fontSize: `var(${token})`,
                  fontFamily:
                    family === "serif" ? "var(--font-display)" : "var(--font-ui)",
                }}
              >
                <span className="design-type-name">
                  {name} · {token}
                </span>
                {sample}
              </p>
            ))}
          </div>

          <div className="design-components">
            <button type="button" className="btn btn-send">
              Primary action
            </button>
            <button type="button" className="quiet-btn">
              Quiet action
            </button>
            <span className="chip">A chip</span>
            <span className="answer-tone tone-approved">Confirmed</span>
            <span className="answer-tone tone-quoted">Source</span>
            <span className="answer-tone tone-risk">Action required</span>
            <span className="answer-tone tone-unverified">Not verified</span>
          </div>

          <div className="design-banners">
            <p className="mic-banner tone-unverified" style={{ position: "static" }}>
              <span className="mic-banner-title">Sample banner</span>
              <span className="mic-banner-detail">
                The neutral state of a visible, dismissible notice.
              </span>
            </p>
          </div>
        </section>
      ))}
    </main>
  );
}
