/**
 * The VoxRelay mark: two speech arcs offset against each other, one ink and one
 * clay, the pair leaning in the same direction. A relay — one voice handing off
 * to the next — not a burst, not a star, not an asterisk.
 *
 * Drawn as inline SVG rather than an <img> so it inherits `currentColor` for the
 * ink arc while the clay arc stays clay, and so the same component serves the
 * header, the hero and the 16px favicon-size slot without a second asset.
 */
export function LogoMark({
  size = 26,
  title,
  className,
}: {
  size?: number;
  /** omit to render a decorative mark (the wordmark beside it carries the name) */
  title?: string;
  className?: string;
}) {
  const span = size <= 24 ? 52 : size <= 48 ? 58 : 62;
  const r = size * 0.29;
  const w = Math.max(1.2, size * (size <= 24 ? 0.145 : size <= 48 ? 0.13 : 0.12));
  const cy = size / 2;
  const arc = (cx: number) => {
    const a = (span * Math.PI) / 180;
    const x0 = cx + r * Math.cos(-a);
    const y0 = cy + r * Math.sin(-a);
    const x1 = cx + r * Math.cos(a);
    const y1 = cy + r * Math.sin(a);
    const large = span * 2 > 180 ? 1 : 0;
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  return (
    <svg
      className={className}
      viewBox={`0 0 ${size} ${size}`}
      width={size}
      height={size}
      role={title ? "img" : "presentation"}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      focusable="false"
    >
      {title ? <title>{title}</title> : null}
      <path
        d={arc(size * 0.345)}
        fill="none"
        stroke="currentColor"
        strokeWidth={w}
        strokeLinecap="round"
      />
      <path
        d={arc(size * 0.525)}
        fill="none"
        stroke="var(--clay-500)"
        strokeWidth={w}
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Wordmark: "Vox" in ink, "Relay" in clay, set in the display serif.
 *
 * Two halves because the name means two things — Vox speaks, Relay carries —
 * and splitting them is the whole identity in one decision. The mark is assumed
 * to sit to the left and is NOT drawn here, so either half can be used alone.
 */
export function Wordmark({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  return (
    <span className={`wordmark wordmark-${size}`}>
      <span className="wordmark-vox">Vox</span>
      <span className="wordmark-relay">Relay</span>
    </span>
  );
}
