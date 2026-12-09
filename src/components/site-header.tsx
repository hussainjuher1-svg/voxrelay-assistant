"use client";

import { LogoMark, Wordmark } from "./brand/logo";

/**
 * The site header — one row, three zones, identical on every page.
 *
 * Why a shared component rather than three hand-written headers: the previous
 * chat header let its three groups wrap freely, so on a narrow window the
 * workspace links and the "Dictate" label stacked and were clipped behind the
 * composer. The workspace pages each had their own little back-links, so the
 * three pages disagreed about where navigation lived. One component means one
 * layout to fix and no way for the pages to drift apart again.
 *
 * Layout contract:
 *   - `grid-template-columns: auto minmax(0, 1fr) auto` — brand and actions
 *     keep their intrinsic width, the tabs take what is left;
 *   - the tabs NEVER scroll. The previous version put `overflow-x: auto` on the
 *     nav so a tight row would "just scroll" — which is how the user ended up
 *     looking at `ssistant … Live nc`: a scroll container with no affordance,
 *     silently eating the first and last glyph of the three most important links
 *     on the page. Tabs now shrink (padding and then font-size step down) and,
 *     at the narrowest widths, the brand word and secondary controls yield
 *     first. Nothing that says where you are may be hidden;
 *   - the row never wraps: a wrapping header is what produced the stacked pill;
 *   - everything is a real <a> so it works before hydration (a navigation link
 *     that needs JavaScript is a broken link in a cold tab).
 *
 * The tabs are plain links with `aria-current="page"` on the active one, and
 * highlight it with colour *and* a border + weight change, so the state does not
 * depend on colour perception alone.
 */

export type HeaderTab = "assistant" | "sight" | "notes";

const TABS: Array<{ id: HeaderTab; href: string; key: string }> = [
  { id: "assistant", href: "/", key: "nav.assistant" },
  { id: "sight", href: "/sight-translation", key: "nav.sight" },
  { id: "notes", href: "/live-notes", key: "nav.notes" },
];


export { LogoMark, Wordmark };

export function SiteHeader({
  current,
  /** labels for the tabs; each page supplies the same dictionary */
  labels,
  /** optional right-hand controls (language picker, theme, handoff) */
  actions,
}: {
  current: HeaderTab;
  labels: Record<string, string>;
  actions?: React.ReactNode;
}) {
  return (
    <header className="site-header">
      {/* UI-3: the mark and the wordmark are two components, but one link.
          The aria-label is the whole name because a screen reader should hear
          "VoxRelay", not "Vox Relay" as two fragments of a heading. */}
      <a className="brand" href="/" aria-label={labels["header.title"] ?? "VoxRelay"}>
        <LogoMark size={24} />
        <Wordmark size="sm" />
      </a>

      <nav className="seg-nav" aria-label={labels["nav.label"] ?? "Tools"}>
        {TABS.map((tab) => {
          const active = tab.id === current;
          return (
            <a
              key={tab.id}
              className={`seg-tab${active ? " is-current" : ""}`}
              href={tab.href}
              {...(active ? { "aria-current": "page" as const } : {})}
            >
              {/* Two labels, one link. Below 720px "Sight translation" is the
                  single widest thing in the header and the reason the nav used
                  to be scroll-clipped; the short form ("Sight") is the word
                  people actually say.

                  The accessible name is set EXPLICITLY. It used to be inherited
                  from the long <span>, which was fine only while that span was
                  painted: `display: none` below 720px removes it from the
                  accessibility tree, so the name collapsed to "" and a screen
                  reader was handed an unlabelled link — the exact abbreviation
                  problem the split was meant to prevent. An aria-label is the
                  one thing that survives every width and every display rule. */}
              <span className="visually-hidden">{labels[tab.key] ?? tab.id}</span>
              <span className="seg-tab-long" aria-hidden="true">
                {labels[tab.key] ?? tab.id}
              </span>
              <span className="seg-tab-short" aria-hidden="true">
                {labels[`${tab.key}.short`] ?? labels[tab.key] ?? tab.id}
              </span>
            </a>
          );
        })}
      </nav>

      <div className="header-actions">{actions}</div>
    </header>
  );
}
