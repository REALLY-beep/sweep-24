const NBSP = "\u00a0";

export function formatNumber(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("ru-RU").replace(/\u00a0/g, NBSP);
}

export function formatTenge(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return `${formatNumber(n)}${NBSP}₸`;
}

/** Скидка к рынку: положительное значение — цена ниже рынка (показываем «−24.6%»). */
export function formatDiscountPct(discountPct: number | null | undefined): string {
  if (discountPct == null || !Number.isFinite(discountPct)) return "—";
  if (discountPct === 0) return "0.0%";
  const abs = Math.abs(discountPct).toFixed(1);
  if (discountPct > 0) return `−${abs}%`;
  return `+${abs}%`;
}

/** Процент снижения относительно предыдущей цены; null, если снижения нет. */
export function priceDropPct(price: number, previousPrice: number | null | undefined): number | null {
  if (previousPrice == null || !Number.isFinite(previousPrice) || !Number.isFinite(price) || previousPrice <= price) {
    return null;
  }
  return ((previousPrice - price) / previousPrice) * 100;
}

/** Короткая метка снижения «−25.0%»; null, если старая цена не выше новой. */
export function formatPriceDropPct(price: number, previousPrice: number | null | undefined): string | null {
  const pct = priceDropPct(price, previousPrice);
  return pct == null ? null : `−${pct.toFixed(1)}%`;
}

/** Подпись «к рынку»: «−24.6% к рынку» / «+12.0% к рынку»; внутри полосы скидки нет */
export function formatDiscountToMarket(discountPct: number | null | undefined): string {
  if (discountPct == null || !Number.isFinite(discountPct)) return "—";
  if (discountPct === 0) return "в пределах рынка";
  return `${formatDiscountPct(discountPct)}${NBSP}к рынку`;
}

export function timeAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 5) return "только что";
  if (s < 60) return `${s}${NBSP}с назад`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}${NBSP}мин назад`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}${NBSP}ч ${m % 60}${NBSP}мин назад`;
  const d = Math.floor(h / 24);
  if (d === 1) return "вчера";
  return `${d}${NBSP}дн назад`;
}

/** Короткий относительный интервал для строки ленты: «12 с», «4 мин», «2 ч» */
export function shortAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return `${s}${NBSP}с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}${NBSP}мин`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}${NBSP}ч`;
  return `${Math.floor(h / 24)}${NBSP}дн`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatTimeSec(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatDate(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
}

export function formatDateTime(ts: number): string {
  return `${formatDate(ts)} ${formatTimeSec(ts)}`;
}

export function formatHour(ts: number): string {
  return `${pad2(new Date(ts).getHours())}:00`;
}

/** Секунды с одним знаком после запятой: 7300 → «7.3» */
export function toSec(ms: number): string {
  return (ms / 1000).toFixed(1);
}

/** Длительность человекочитаемо: «8.4 с», «13 мин 21 с», «2 ч 05 мин», «3 дн 4 ч» */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  // Округляем до десятых до выбора ветки, чтобы 59.95 с не превращались в «60.0 с»
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}${NBSP}с`;
  const totalSec = Math.round(ms / 1000);
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}${NBSP}мин ${totalSec % 60}${NBSP}с`;
  const h = Math.floor(totalMin / 60);
  if (h < 24) return `${h}${NBSP}ч ${totalMin % 60}${NBSP}мин`;
  return `${Math.floor(h / 24)}${NBSP}дн ${h % 24}${NBSP}ч`;
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** Сокращение кириллицей для таблиц: 1 234 → «1.2K» не нужно, оставляем как есть */
export function plural(n: number, forms: [string, string, string]): string {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}
