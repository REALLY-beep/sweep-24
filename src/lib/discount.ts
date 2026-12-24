import { NOTIFICATION_LIMITS } from "../../shared/notifications";

export type DiscountPctParseResult =
  | { ok: true; value: number | null }
  | { ok: false; error: string };

export const DISCOUNT_THRESHOLD_ERROR = `Порог скидки должен быть числом от −100 до 100 или пустым.`;

/** Разбор порога скидки: пусто — null (действует общий порог), иначе число в пределах −100…100. */
export function parseDiscountPct(raw: string): DiscountPctParseResult {
  const clean = raw.trim().replace(",", ".");
  if (clean === "") return { ok: true, value: null };
  const value = Number(clean);
  if (
    !Number.isFinite(value) ||
    value < NOTIFICATION_LIMITS.minDiscountMin ||
    value > NOTIFICATION_LIMITS.minDiscountMax
  ) {
    return { ok: false, error: DISCOUNT_THRESHOLD_ERROR };
  }
  return { ok: true, value };
}

/** Текст inline-ошибки порога скидки; null — значение допустимо или поле пустое. */
export function discountPctError(raw: string): string | null {
  const parsed = parseDiscountPct(raw);
  return parsed.ok ? null : parsed.error;
}
