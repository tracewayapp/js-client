import { useEffect, useState, type ReactNode } from "react";

/** Phone layout below 900 px, desktop (left rail, four-column grid) above. */
const DESKTOP = "(min-width: 900px)";
export function useDesktop(): boolean {
  const [desktop, setDesktop] = useState(() => window.matchMedia(DESKTOP).matches);
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP);
    const on = () => setDesktop(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return desktop;
}

/** Rating as text stars, e.g. "★★★★☆". */
export function Stars({ rating, className }: { rating: number; className?: string }) {
  const full = Math.max(0, Math.min(5, Math.round(rating)));
  return (
    <span className={`fm-stars ${className ?? ""}`} aria-label={`${rating} out of 5`}>
      {"★".repeat(full)}
      <span className="fm-stars-off">{"★".repeat(5 - full)}</span>
    </span>
  );
}

/** An overlay sheet from the bottom (phone) or a centred panel (desktop), above a dimmed page. */
export function Sheet({
  testId,
  title,
  onClose,
  children,
  footer,
  className,
}: {
  testId: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <div className="fm-overlay" onClick={onClose}>
      <div
        className={`fm-sheet ${className ?? ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        id={testId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="fm-sheet-grip" />
        <div className="fm-sheet-head">
          <h2>{title}</h2>
        </div>
        <div className="fm-sheet-body">{children}</div>
        {footer ? <div className="fm-sheet-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

/** A centred modal dialog. */
export function Modal({
  testId,
  title,
  children,
  footer,
  onClose,
}: {
  testId: string;
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="fm-overlay fm-overlay-center" onClick={onClose}>
      <div
        className="fm-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        id={testId}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="fm-modal-title">{title}</h2>
        <div className="fm-modal-body">{children}</div>
        <div className="fm-modal-foot">{footer}</div>
      </div>
    </div>
  );
}

/** A small inline sparkline of integer prices. */
export function Sparkline({ values, width = 64, height = 22, className }: { values: number[]; width?: number; height?: number; className?: string }) {
  if (values.length < 2) return <svg className={`fm-spark ${className ?? ""}`} width={width} height={height} />;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo || 1;
  const step = width / (values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(height - 2 - ((v - lo) / span) * (height - 4)).toFixed(1)}`).join(" ");
  const up = values[values.length - 1]! >= values[0]!;
  return (
    <svg className={`fm-spark ${className ?? ""}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <polyline points={pts} fill="none" stroke={up ? "var(--up)" : "var(--down)"} strokeWidth="1.5" />
    </svg>
  );
}

/** Deterministic text for screens that need prose (terms, descriptions without data). */
const WORDS =
  "the and order delivery store item return policy customer parcel service refund window account payment warranty notice terms agree period working days shipping provider address change cancel request contact support review product quality".split(
    " ",
  );
export function prose(chars: number, seed = 7): string {
  let s = seed >>> 0;
  const out: string[] = [];
  let len = 0;
  let sentence = 0;
  while (len < chars) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    let w = WORDS[(s >>> 8) % WORDS.length]!;
    if (sentence === 0) w = w[0]!.toUpperCase() + w.slice(1);
    sentence += 1;
    const end = sentence > 8 && (s & 7) === 0;
    if (end) sentence = 0;
    const piece = w + (end ? ". " : " ");
    out.push(piece);
    len += piece.length;
  }
  return out.join("").slice(0, chars).trimEnd();
}
