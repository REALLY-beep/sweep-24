/** Нормализация поля цены в фильтре ленты: только целые цифры, не длиннее 15 знаков. */
export function normalizePriceInput(value: string): string {
  // 15 цифр — максимум меньше серверного MAX_PRICE_FILTER (1e15)
  return value.replace(/\D/g, "").slice(0, 15);
}

/** Число для query-параметра minPrice/maxPrice: пустая строка и не цифры — фильтр выключен. */
export function priceParam(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Текст ошибки перевёрнутого диапазона цен; null — диапазон корректен или неполон. */
export function priceRangeError(minRaw: string, maxRaw: string): string | null {
  const min = priceParam(minRaw);
  const max = priceParam(maxRaw);
  if (min == null || max == null || min <= max) return null;
  return "Минимальная цена больше максимальной — поменяйте границы местами или сбросьте фильтр.";
}
