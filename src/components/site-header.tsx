"use client";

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
 *     keep their intrinsic width, the tabs take what is left and may scroll
 *     horizontally rather than wrap;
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

export function LogoMark() {
  return (
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden="true" className="logo-mark">
      <rect width="32" height="32" rx="9" fill="var(--accent)" />
      <path
        d="M12.6 10.2c-3 2.1-3 9.5 0 11.6"
        stroke="var(--accent-ink)"
        strokeWidth="2.4"
        fill="none"
        strokeLinecap="round"
      />
      <path
        d="M19.4 10.2c3 2.1 3 9.5 0 11.6"
        stroke="var(--accent-ink)"
        strokeWidth="2.4"
        fill="none"
        strokeLinecap="round"
      />
      <circle cx="16" cy="16" r="1.7" fill="var(--accent-ink)" />
    </svg>
  );
}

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
      <a className="brand" href="/" aria-label={labels["header.title"] ?? "VoxRelay"}>
        <LogoMark />
        <span className="brand-name">VoxRelay</span>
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
              {labels[tab.key] ?? tab.id}
            </a>
          );
        })}
      </nav>

      <div className="header-actions">{actions}</div>
    </header>
  );
}
