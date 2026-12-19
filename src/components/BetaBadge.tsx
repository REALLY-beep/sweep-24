import { cx } from "../lib/format";

/**
 * Видимая метка статуса публичной беты.
 * Показывается в пульте, на лендинге, в обучении и окне статуса.
 */
export function BetaBadge({
  size = "md",
  className,
  title = "Публичная бета-версия: все реализованные возможности открыты"
}: {
  size?: "sm" | "md";
  className?: string;
  title?: string;
}) {
  return (
    <span
      className={cx("beta-badge", size === "sm" && "beta-badge--sm", className)}
      title={title}
      aria-label={title}
    >
      БЕТА
    </span>
  );
}
