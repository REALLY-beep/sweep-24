/**
 * Настройки и чистые правила уведомлений SWEEP (24).
 *
 * Модуль не зависит от Node.js и базы данных: его используют и сервер,
 * и интерфейс. Здесь только контракты, валидация, приоритеты и тихие часы.
 */

import { canonicalCityName, normalizeNotificationCity } from "./cities";

export type NotificationMode = "instant" | "digest";
/** all — все совпадения с поисками; deals — только выгодные (и предупреждения «проверь»). */
export type NotificationFilter = "all" | "deals";

export interface QuietHoursSettings {
  enabled: boolean;
  /** Начало тихих часов в формате HH:MM (локальное время). */
  start: string;
  /** Конец тихих часов в формате HH:MM (локальное время). */
  end: string;
}

export interface NotificationSettings {
  /** Главный выключатель внешних уведомлений. */
  enabled: boolean;
  /** instant — сразу, digest — одним сообщением раз в digestMinutes. */
  mode: NotificationMode;
  /** Интервал дайджеста в минутах. */
  digestMinutes: number;
  quietHours: QuietHoursSettings;
  /** Какие объявления присылать: все совпадения или только выгодные. */
  filter: NotificationFilter;
  /** Минимальная цена объявления в тенге; null — без нижней границы. */
  minPrice: number | null;
  /** Максимальная цена объявления в тенге; null — без верхней границы. */
  maxPrice: number | null;
  /**
   * Глобальный порог скидки: уведомлять, если discountPct >= порога.
   * null — без порога. Подозрительные объявления порог обходят.
   */
  minDiscountPct: number | null;
  /** Город для внешних уведомлений (каноническое имя); null — все города. */
  city: string | null;
}

export interface NotificationSettingsPatch {
  enabled?: boolean;
  mode?: NotificationMode;
  digestMinutes?: number;
  quietHours?: Partial<QuietHoursSettings>;
  filter?: NotificationFilter;
  minPrice?: number | null;
  maxPrice?: number | null;
  minDiscountPct?: number | null;
  city?: string | null;
}

export interface NotificationStatusDTO {
  /** Настроены ли TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID для текущего режима. */
  configured: boolean;
  /** Включены ли уведомления и настроен ли канал. */
  enabled: boolean;
  mode: NotificationMode;
  /** Сейчас действуют тихие часы. */
  quietNow: boolean;
  pending: number;
  sent24h: number;
  failed24h: number;
  lastSentAt: number | null;
  nextAttemptAt: number | null;
  lastError: string | null;
}

export interface NotificationStateDTO {
  settings: NotificationSettings;
  status: NotificationStatusDTO;
}

export type NotificationPriority = 1 | 2 | 3;
export type NotificationKind = "alert" | "price_drop";

export const NOTIFICATION_LIMITS = {
  digestMinutesMin: 15,
  digestMinutesMax: 1440,
  minDiscountMin: -100,
  minDiscountMax: 100,
  priceMin: 0,
  priceMax: 1_000_000_000_000,
  maxDigestItems: 10,
  maxAttempts: 5,
  pendingTtlMs: 24 * 3600 * 1000,
  sentTtlMs: 14 * 24 * 3600 * 1000,
  failedTtlMs: 30 * 24 * 3600 * 1000,
  skippedTtlMs: 7 * 24 * 3600 * 1000,
  testCooldownMs: 30_000
} as const;

/** Задержки повторов после неудачной попытки отправки. */
export const NOTIFICATION_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  180 * 60_000
] as const;

/** Ключи meta: настройки и служебные отметки диспетчера. */
export const NOTIFICATION_SETTINGS_META_KEY = "notifications_settings";
export const NOTIFICATION_SETTINGS_UPDATED_META_KEY = "notifications_settings_updated_at";
export const NOTIFICATION_LAST_DIGEST_META_KEY = "notifications_last_digest_at";

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  mode: "instant",
  digestMinutes: 60,
  quietHours: {
    enabled: false,
    start: "23:00",
    end: "08:00"
  },
  filter: "all",
  minPrice: null,
  maxPrice: null,
  minDiscountPct: null,
  city: null
};

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneSettings(settings: NotificationSettings): NotificationSettings {
  return {
    ...settings,
    quietHours: { ...settings.quietHours }
  };
}

function parseClock(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = CLOCK_RE.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Проверяет строку HH:MM и возвращает минуты от начала суток или null. */
export function parseClockMinutes(value: string): number | null {
  return parseClock(value);
}

/** Валидирует частичное изменение настроек и возвращает новый объект. */
export function mergeNotificationSettings(
  current: NotificationSettings,
  patch: unknown
): { ok: true; settings: NotificationSettings } | { ok: false; error: string } {
  if (!isRecord(patch)) return { ok: false, error: "Настройки должны быть JSON-объектом" };

  const allowed = new Set([
    "enabled", "mode", "digestMinutes", "quietHours", "filter", "minPrice", "maxPrice", "minDiscountPct", "city"
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) return { ok: false, error: `Неподдерживаемое поле: ${key}` };
  }

  const next = cloneSettings(current);

  if ("enabled" in patch) {
    if (typeof patch.enabled !== "boolean") return { ok: false, error: "Поле enabled должно быть boolean" };
    next.enabled = patch.enabled;
  }

  if ("mode" in patch) {
    if (patch.mode !== "instant" && patch.mode !== "digest") {
      return { ok: false, error: "Поле mode должно быть instant или digest" };
    }
    next.mode = patch.mode;
  }

  if ("filter" in patch) {
    if (patch.filter !== "all" && patch.filter !== "deals") {
      return { ok: false, error: "Поле filter должно быть all или deals" };
    }
    next.filter = patch.filter;
  }

  for (const [key, field] of [["minPrice", "minPrice"], ["maxPrice", "maxPrice"]] as const) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (value !== null) {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        !Number.isInteger(value) ||
        value < NOTIFICATION_LIMITS.priceMin ||
        value > NOTIFICATION_LIMITS.priceMax
      ) {
        return {
          ok: false,
          error: `Поле ${field} должно быть null или целым числом от ${NOTIFICATION_LIMITS.priceMin} до ${NOTIFICATION_LIMITS.priceMax}`
        };
      }
    }
    next[field] = value;
  }

  if (next.minPrice != null && next.maxPrice != null && next.minPrice > next.maxPrice) {
    return { ok: false, error: "Минимальная цена не может быть больше максимальной" };
  }

  if ("digestMinutes" in patch) {
    const value = patch.digestMinutes;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < NOTIFICATION_LIMITS.digestMinutesMin ||
      value > NOTIFICATION_LIMITS.digestMinutesMax
    ) {
      return {
        ok: false,
        error: `Поле digestMinutes должно быть целым числом от ${NOTIFICATION_LIMITS.digestMinutesMin} до ${NOTIFICATION_LIMITS.digestMinutesMax}`
      };
    }
    next.digestMinutes = value;
  }

  if ("minDiscountPct" in patch) {
    const value = patch.minDiscountPct;
    if (value !== null) {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < NOTIFICATION_LIMITS.minDiscountMin ||
        value > NOTIFICATION_LIMITS.minDiscountMax
      ) {
        return {
          ok: false,
          error: `Поле minDiscountPct должно быть null или числом от ${NOTIFICATION_LIMITS.minDiscountMin} до ${NOTIFICATION_LIMITS.minDiscountMax}`
        };
      }
    }
    next.minDiscountPct = value;
  }

  if ("city" in patch) {
    const city = normalizeNotificationCity(patch.city);
    if (city === undefined) {
      return { ok: false, error: "Поле city должно быть null или городом из списка" };
    }
    next.city = city;
  }

  if ("quietHours" in patch) {
    if (!isRecord(patch.quietHours)) {
      return { ok: false, error: "Поле quietHours должно быть JSON-объектом" };
    }
    const quiet = patch.quietHours;
    const allowedQuiet = new Set(["enabled", "start", "end"]);
    for (const key of Object.keys(quiet)) {
      if (!allowedQuiet.has(key)) return { ok: false, error: `Неподдерживаемое поле quietHours.${key}` };
    }
    if ("enabled" in quiet) {
      if (typeof quiet.enabled !== "boolean") {
        return { ok: false, error: "Поле quietHours.enabled должно быть boolean" };
      }
      next.quietHours.enabled = quiet.enabled;
    }
    if ("start" in quiet) {
      if (parseClock(quiet.start) === null) {
        return { ok: false, error: "Поле quietHours.start должно быть временем HH:MM" };
      }
      next.quietHours.start = String(quiet.start).trim();
    }
    if ("end" in quiet) {
      if (parseClock(quiet.end) === null) {
        return { ok: false, error: "Поле quietHours.end должно быть временем HH:MM" };
      }
      next.quietHours.end = String(quiet.end).trim();
    }
  }

  if (next.quietHours.enabled && next.quietHours.start === next.quietHours.end) {
    return { ok: false, error: "Начало и конец тихих часов не должны совпадать" };
  }

  return { ok: true, settings: next };
}

/** Разбирает сохранённый JSON настроек; повреждённые данные заменяются дефолтами. */
export function parseNotificationSettings(raw: unknown): NotificationSettings {
  if (!isRecord(raw)) return cloneSettings(DEFAULT_NOTIFICATION_SETTINGS);
  const merged = mergeNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS, raw);
  return merged.ok ? merged.settings : cloneSettings(DEFAULT_NOTIFICATION_SETTINGS);
}

/** Действуют ли тихие часы в указанный момент (локальное время машины). */
export function isQuietHours(quiet: QuietHoursSettings, at: number | Date): boolean {
  if (!quiet.enabled) return false;
  const start = parseClock(quiet.start);
  const end = parseClock(quiet.end);
  if (start === null || end === null || start === end) return false;
  const date = at instanceof Date ? at : new Date(at);
  const minutes = date.getHours() * 60 + date.getMinutes();
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end;
}

/**
 * Ближайший конец тихих часов. Если тихие часы не активны, возвращает
 * переданный момент — вызывающий код сам решает, нужно ли планировать.
 */
export function nextQuietEnd(quiet: QuietHoursSettings, at: number | Date): number {
  const date = at instanceof Date ? new Date(at.getTime()) : new Date(at);
  if (!isQuietHours(quiet, date)) return date.getTime();
  const start = parseClock(quiet.start);
  const end = parseClock(quiet.end);
  if (start === null || end === null || start === end) return date.getTime();

  const endDate = new Date(date.getTime());
  endDate.setHours(Math.floor(end / 60), end % 60, 0, 0);
  if (endDate.getTime() <= date.getTime()) {
    endDate.setDate(endDate.getDate() + 1);
  }
  return endDate.getTime();
}

/** Проходит ли лот выбранный фильтр уведомлений. */
export function passesNotificationFilter(
  verdict: string | null | undefined,
  filter: NotificationFilter | null | undefined
): boolean {
  if (filter !== "deals") return true;
  return verdict === "deal" || verdict === "suspicious";
}

/** Попадает ли цена объявления в заданный диапазон (границы включительно). */
export function passesPriceRange(
  price: number,
  minPrice: number | null | undefined,
  maxPrice: number | null | undefined
): boolean {
  if (minPrice != null && price < minPrice) return false;
  if (maxPrice != null && price > maxPrice) return false;
  return true;
}

/**
 * Проходит ли лот порог скидки. Подозрительные объявления порог обходят:
 * это риск, а не выгода, и молчать о них нельзя. null-скидка при заданном
 * пороге не проходит — иначе порог не имел бы смысла.
 */
export function passesDiscountThreshold(
  discountPct: number | null | undefined,
  threshold: number | null | undefined,
  verdict: string | null | undefined
): boolean {
  if (threshold == null) return true;
  if (verdict === "suspicious") return true;
  return discountPct != null && discountPct >= threshold;
}

/**
 * Проходит ли лот выбранный город уведомлений. null/пусто — все города;
 * названия сравниваются с учётом справочника и алиасов («Алма-Ата» → «Алматы»).
 */
export function passesCity(
  city: string | null | undefined,
  selected: string | null | undefined
): boolean {
  if (selected == null || selected.trim() === "") return true;
  if (city == null || city.trim() === "") return false;
  const target = canonicalCityName(selected) ?? selected.trim().toLowerCase();
  const actual = canonicalCityName(city) ?? city.trim().toLowerCase();
  return target === actual;
}

/**
 * Приоритет сигнала: 1 — высокий (риск или сильная скидка), 2 — заметный,
 * 3 — обычный. Приоритет влияет на порядок в дайджесте и на выборку.
 */
export function notificationPriority(input: {
  verdict?: string | null;
  discountPct?: number | null;
  score?: number | null;
}): NotificationPriority {
  if (input.verdict === "suspicious") return 1;
  const discount = input.discountPct ?? null;
  const score = input.score ?? null;
  if ((discount != null && discount >= 20) || (score != null && score >= 80)) return 1;
  if (discount != null && discount >= 10) return 2;
  return 3;
}
