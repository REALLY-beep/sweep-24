import { Moon, Sun } from "lucide-react";
import { cx } from "../lib/format";
import { useTheme } from "../lib/theme";

interface ThemeToggleProps {
  className?: string;
  compact?: boolean;
}

/**
 * Аппаратный тумблер темы в духе пульта SWEEP-24:
 * дорожка с риской, ползунок с солнцем/луной и подпись режима.
 */
export function ThemeToggle({ className, compact = false }: ThemeToggleProps) {
  const { theme, toggle } = useTheme();
  const dark = theme === "dark";
  const label = dark ? "Тёмная тема включена" : "Светлая тема включена";

  return (
    <button
      type="button"
      className={cx("theme-toggle", dark && "is-dark", compact && "theme-toggle--compact", className)}
      onClick={toggle}
      role="switch"
      aria-checked={dark}
      aria-label={`${label}. Переключить на ${dark ? "светлую" : "тёмную"}`}
      title={dark ? "Переключить на светлую тему" : "Переключить на тёмную тему"}
    >
      {!compact && <span className="theme-toggle__name mono-label">ТЕМА</span>}
      <span className="theme-toggle__track" aria-hidden="true">
        <span className="theme-toggle__ticks" />
        <span className="theme-toggle__thumb">{dark ? <Moon size={12} strokeWidth={2.2} /> : <Sun size={12} strokeWidth={2.2} />}</span>
      </span>
      {!compact && <span className="theme-toggle__state mono-label">{dark ? "ТЁМНАЯ" : "СВЕТЛАЯ"}</span>}
    </button>
  );
}
