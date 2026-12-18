import { Link } from "react-router-dom";
import { TriangleAlert } from "lucide-react";
import type { Verdict } from "../../shared/types";
import { VERDICT_LABEL } from "../lib/labels";
import { cx, formatDiscountPct } from "../lib/format";

export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <span className="brand-mark" style={{ width: size, height: size, fontSize: size * 0.62 }} aria-hidden="true">
      S
    </span>
  );
}

export function Brand({ to = "/", compact = false }: { to?: string; compact?: boolean }) {
  return (
    <Link to={to} className="brand" aria-label="SWEEP (24) — на главную">
      <BrandMark />
      <span className="brand__text">
        <span className="brand__name">SWEEP (24)</span>
        {!compact && <span className="brand__sub">ПУЛЬТ ПЕРЕХВАТА · SWEEP-24</span>}
      </span>
    </Link>
  );
}

export function Led({
  tone = "ink",
  pulse = false,
  square = false
}: {
  tone?: "ink" | "red" | "paper" | "dim";
  pulse?: boolean;
  square?: boolean;
}) {
  return <span className={cx("led", `led--${tone}`, pulse && "led--pulse", square && "led--square")} aria-hidden="true" />;
}

export function Screw({ className }: { className?: string }) {
  return <span className={cx("screw", className)} aria-hidden="true" />;
}

export function Barcode({ className }: { className?: string }) {
  return <span className={cx("barcode", className)} aria-hidden="true" />;
}

export function VerdictBadge({
  verdict,
  discountPct,
  size = "md"
}: {
  verdict: Verdict;
  discountPct?: number | null;
  size?: "sm" | "md";
}) {
  const showPct = verdict === "deal" && discountPct != null;
  return (
    <span className={cx("verdict", `verdict--${verdict}`, `verdict--${size}`)}>
      {verdict === "suspicious" ? (
        <TriangleAlert size={size === "sm" ? 11 : 13} strokeWidth={2.4} aria-hidden="true" />
      ) : (
        <span className="verdict__dot" aria-hidden="true" />
      )}
      <span className="verdict__label">{VERDICT_LABEL[verdict] ?? verdict}</span>
      {showPct && <span className="verdict__pct">{formatDiscountPct(discountPct)}</span>}
    </span>
  );
}

export function RadarGlyph({ size = 140 }: { size?: number }) {
  return (
    <svg className="radar-glyph" width={size} height={size} viewBox="0 0 140 140" role="img" aria-label="Радар">
      <rect x="1" y="1" width="138" height="138" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="70" cy="70" r="54" fill="none" stroke="currentColor" strokeWidth="1" />
      <circle cx="70" cy="70" r="36" fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="2 4" />
      <circle cx="70" cy="70" r="18" fill="none" stroke="currentColor" strokeWidth="1" />
      <line x1="70" y1="4" x2="70" y2="136" stroke="currentColor" strokeWidth="0.75" />
      <line x1="4" y1="70" x2="136" y2="70" stroke="currentColor" strokeWidth="0.75" />
      <line x1="70" y1="70" x2="112" y2="36" stroke="var(--red)" strokeWidth="1.5" />
      <rect x="98" y="50" width="8" height="8" fill="var(--red)" />
      <rect x="36" y="92" width="5" height="5" fill="currentColor" />
      <rect x="44" y="40" width="4" height="4" fill="currentColor" opacity="0.5" />
    </svg>
  );
}

export function SectionHeading({
  index,
  title,
  note,
  dark = false
}: {
  index: string;
  title: string;
  note?: string;
  dark?: boolean;
}) {
  return (
    <div className={cx("sec-head", dark && "sec-head--dark")}>
      <div className="sec-head__top">
        <span className="mono-label sec-head__index">{index}</span>
        <span className="sec-head__rule" aria-hidden="true" />
        {note && <span className="mono-label sec-head__note">{note}</span>}
      </div>
      <h2 className="sec-head__title">{title}</h2>
    </div>
  );
}
