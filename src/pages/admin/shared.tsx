import { useEffect, useRef, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, RefreshCw, TriangleAlert, X } from "lucide-react";
import {
  PAYMENT_PROVIDER_LABELS,
  formatUsdtAmount,
  type PaymentCurrency
} from "../../../shared/subscription";
import { cx, formatNumber } from "../../lib/format";

export interface ActionNotice {
  type: "ok" | "err";
  text: string;
}

export function NoticeBanner({
  notice,
  floating = false,
  onDismiss
}: {
  notice: ActionNotice | null;
  /** Всплывающее уведомление поверх длинного списка: остаётся в зоне видимости после действий в карточках. */
  floating?: boolean;
  onDismiss?: () => void;
}) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    if (!floating || !notice || !dismissRef.current) return;
    const timer = window.setTimeout(() => dismissRef.current?.(), 8000);
    return () => window.clearTimeout(timer);
  }, [floating, notice]);
  if (!notice) return null;
  return (
    <div className={cx("notice", notice.type === "ok" ? "notice--ok" : "notice--err", floating && "admin-toast")} role="status">
      {notice.type === "ok" ? (
        <Check size={15} aria-hidden="true" />
      ) : (
        <TriangleAlert size={15} aria-hidden="true" />
      )}
      <span>{notice.text}</span>
      {floating && onDismiss && (
        <button type="button" className="admin-toast__close" aria-label="Скрыть уведомление" onClick={onDismiss}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** Сумма платежа в его валюте: Stars — ⭐, Kaspi — ₸, USDT — USDT. */
export function formatPaymentAmount(amount: number, currency: PaymentCurrency): string {
  if (currency === "XTR") return `${formatNumber(amount)} ⭐`;
  if (currency === "USDT") return formatUsdtAmount(amount);
  return `${formatNumber(amount)} ₸`;
}

export function paymentProviderLabel(provider: string): string {
  return PAYMENT_PROVIDER_LABELS[provider as keyof typeof PAYMENT_PROVIDER_LABELS] ?? provider;
}

export function AdminLoading({ children }: { children: ReactNode }) {
  return (
    <div className="statebox statebox--inline" role="status">
      <span className="spinner" aria-hidden="true" />
      <p className="mono-label">{children}</p>
    </div>
  );
}

export function AdminError({
  title = "НЕ УДАЛОСЬ ЗАГРУЗИТЬ ДАННЫЕ",
  message,
  onRetry
}: {
  title?: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="statebox" role="alert">
      <TriangleAlert size={24} aria-hidden="true" />
      <h3>{title}</h3>
      <p>{message}</p>
      <button type="button" className="btn btn--sm btn--ink" onClick={onRetry}>
        <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
      </button>
    </div>
  );
}

export function AdminPager({
  total,
  limit,
  offset,
  onChange,
  disabled = false
}: {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
  disabled?: boolean;
}) {
  if (total <= 0) return null;
  const first = Math.min(offset + 1, total);
  const last = Math.min(offset + limit, total);
  const prevOffset = Math.max(0, offset - limit);
  const nextOffset = offset + limit;
  return (
    <nav className="admin-pager" aria-label="Страницы списка">
      <span className="admin-pager__info">
        ПОКАЗАНО {formatNumber(first)}–{formatNumber(last)} ИЗ {formatNumber(total)}
      </span>
      <div className="admin-pager__buttons">
        <button
          type="button"
          className="btn btn--outline btn--sm"
          disabled={disabled || offset <= 0}
          onClick={() => onChange(prevOffset)}
        >
          <ChevronLeft size={13} aria-hidden="true" /> НАЗАД
        </button>
        <button
          type="button"
          className="btn btn--outline btn--sm"
          disabled={disabled || nextOffset >= total}
          onClick={() => onChange(nextOffset)}
        >
          ДАЛЬШЕ <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
