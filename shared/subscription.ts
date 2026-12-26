/**
 * Контракт подписки SWEEP (24): тариф, лимиты, DTO и валидация настроек.
 *
 * Модуль чистый (без Node.js и БД): его используют сервер, бот и интерфейс.
 * Источник истины по умолчанию — значения ниже; администратор меняет тариф
 * через `/admin`, сервер хранит изменения в `meta`.
 */

export type SubscriptionPlan = "free" | "paid";
export type PaymentProvider = "stars" | "kaspi" | "admin";
export type PaymentStatus = "pending" | "approved" | "rejected" | "cancelled";
export type ReceiptKind = "text" | "url" | "qr" | "photo" | "document" | "manual";
export type PaymentCurrency = "XTR" | "KZT";

export const DAY_MS = 24 * 3600 * 1000;
export const SUBSCRIPTION_TARIFF_META_KEY = "subscription.tariff";
export const SUBSCRIPTION_TARIFF_UPDATED_META_KEY = "subscription.tariff_updated_at";

/** На бесплатном тарифе активным может быть только один поиск. */
export const FREE_MAX_ACTIVE_WATCHLISTS = 1;

export const SUBSCRIPTION_LIMITS = {
  starsAmountMin: 1,
  starsAmountMax: 1_000_000,
  kaspiAmountMin: 100,
  kaspiAmountMax: 100_000_000,
  durationDaysMin: 1,
  durationDaysMax: 3650,
  reminderDaysBeforeMin: 0,
  reminderDaysBeforeMax: 90,
  kaspiRecipientMax: 120,
  kaspiPhoneMax: 32,
  kaspiDetailsMax: 500,
  paymentNoteMax: 500,
  adminQueryMax: 120
} as const;

/** Публичные и административные настройки тарифа (хранятся одним JSON в meta). */
export interface TariffSettings {
  /** Цена подписки в Telegram Stars (XTR). */
  starsAmount: number;
  /** Цена подписки в тенге (Kaspi-перевод). */
  kaspiAmountKzt: number;
  /** Длительность одного периода подписки в днях. */
  durationDays: number;
  /** За сколько дней до окончания присылать напоминание; 0 — не напоминать. */
  reminderDaysBefore: number;
  /** Получатель перевода Kaspi (имя/подпись). */
  kaspiRecipient: string;
  /** Номер Kaspi для перевода; может быть пустым до настройки в /admin. */
  kaspiPhone: string;
  /** Дополнительные реквизиты/инструкция для Kaspi. */
  kaspiDetails: string;
}

/**
 * Значения по умолчанию. Цены и длительность утверждены для 1.0.0;
 * реквизиты Kaspi — нейтральная заготовка, владелец меняет их в `/admin`.
 */
export const DEFAULT_TARIFF_SETTINGS: Readonly<TariffSettings> = Object.freeze({
  starsAmount: 600,
  kaspiAmountKzt: 4500,
  durationDays: 30,
  reminderDaysBefore: 3,
  kaspiRecipient: "SWEEP (24)",
  kaspiPhone: "",
  kaspiDetails: "Перевод Kaspi на номер получателя. В комментарии укажите ваш Telegram ID."
});

export const TARIFF_FIELDS: readonly (keyof TariffSettings)[] = [
  "starsAmount",
  "kaspiAmountKzt",
  "durationDays",
  "reminderDaysBefore",
  "kaspiRecipient",
  "kaspiPhone",
  "kaspiDetails"
];

/** Копия дефолтов тарифа. */
export function defaultTariffSettings(): TariffSettings {
  return { ...DEFAULT_TARIFF_SETTINGS };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanSingleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function cleanMultiLine(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type FieldCheck = { ok: true; value: string | number } | { ok: false; error: string };

function checkInteger(value: unknown, label: string, min: number, max: number): FieldCheck {
  if (typeof value !== "number" || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    return { ok: false, error: `${label} должно быть целым числом` };
  }
  if (value < min || value > max) {
    return { ok: false, error: `${label} должно быть в диапазоне ${min}..${max}` };
  }
  return { ok: true, value };
}

function checkTariffField(field: keyof TariffSettings, value: unknown): FieldCheck {
  switch (field) {
    case "starsAmount":
      return checkInteger(value, "Цена в Stars", SUBSCRIPTION_LIMITS.starsAmountMin, SUBSCRIPTION_LIMITS.starsAmountMax);
    case "kaspiAmountKzt":
      return checkInteger(
        value,
        "Цена в тенге",
        SUBSCRIPTION_LIMITS.kaspiAmountMin,
        SUBSCRIPTION_LIMITS.kaspiAmountMax
      );
    case "durationDays":
      return checkInteger(
        value,
        "Длительность подписки",
        SUBSCRIPTION_LIMITS.durationDaysMin,
        SUBSCRIPTION_LIMITS.durationDaysMax
      );
    case "reminderDaysBefore":
      return checkInteger(
        value,
        "Напоминание до окончания",
        SUBSCRIPTION_LIMITS.reminderDaysBeforeMin,
        SUBSCRIPTION_LIMITS.reminderDaysBeforeMax
      );
    case "kaspiRecipient": {
      if (typeof value !== "string") return { ok: false, error: "Получатель Kaspi должен быть строкой" };
      const clean = cleanSingleLine(value);
      if (clean.length > SUBSCRIPTION_LIMITS.kaspiRecipientMax) {
        return { ok: false, error: `Получатель Kaspi длиннее ${SUBSCRIPTION_LIMITS.kaspiRecipientMax} символов` };
      }
      return { ok: true, value: clean };
    }
    case "kaspiPhone": {
      if (typeof value !== "string") return { ok: false, error: "Телефон Kaspi должен быть строкой" };
      const clean = cleanSingleLine(value);
      if (clean.length > SUBSCRIPTION_LIMITS.kaspiPhoneMax) {
        return { ok: false, error: `Телефон Kaspi длиннее ${SUBSCRIPTION_LIMITS.kaspiPhoneMax} символов` };
      }
      if (clean && !/^[+\d][\d\s()-]{1,31}$/.test(clean)) {
        return { ok: false, error: "Телефон Kaspi должен содержать только цифры, пробелы, +, скобки и дефис" };
      }
      return { ok: true, value: clean };
    }
    case "kaspiDetails": {
      if (typeof value !== "string") return { ok: false, error: "Реквизиты Kaspi должны быть строкой" };
      const clean = cleanMultiLine(value);
      if (clean.length > SUBSCRIPTION_LIMITS.kaspiDetailsMax) {
        return { ok: false, error: `Реквизиты Kaspi длиннее ${SUBSCRIPTION_LIMITS.kaspiDetailsMax} символов` };
      }
      return { ok: true, value: clean };
    }
  }
}

/** Мягкое чтение сохранённых настроек: отсутствующие/битые поля заменяются дефолтами. */
export function normalizeTariffSettings(raw: unknown): TariffSettings {
  const out = defaultTariffSettings();
  if (!isPlainObject(raw)) return out;
  for (const field of TARIFF_FIELDS) {
    if (!Object.hasOwn(raw, field)) continue;
    const checked = checkTariffField(field, raw[field]);
    if (checked.ok) (out as unknown as Record<string, string | number>)[field] = checked.value;
  }
  return out;
}

export type TariffPatchResult =
  | { ok: true; settings: TariffSettings }
  | { ok: false; error: string };

/**
 * Строгая проверка изменений тарифа из `/admin`: только известные поля,
 * каждое значение валидируется; пустой патч отклоняется.
 */
export function mergeTariffSettings(current: TariffSettings, patch: unknown): TariffPatchResult {
  if (!isPlainObject(patch)) return { ok: false, error: "Тело запроса должно быть JSON-объектом" };
  const keys = Object.keys(patch);
  if (keys.length === 0) return { ok: false, error: "Укажите хотя бы одно поле тарифа" };
  for (const key of keys) {
    if (!(TARIFF_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, error: `Неподдерживаемое поле тарифа: ${key}` };
    }
  }
  const next: TariffSettings = { ...current };
  for (const field of TARIFF_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue;
    const checked = checkTariffField(field, patch[field]);
    if (!checked.ok) return checked;
    (next as unknown as Record<string, string | number>)[field] = checked.value;
  }
  return { ok: true, settings: next };
}

export interface SubscriptionFeaturesDTO {
  unlimitedWatchlists: boolean;
  sync: boolean;
  telegramNotifications: boolean;
  digest: boolean;
  fastMode: boolean;
}

export interface SubscriptionLimitsDTO {
  /** null — без ограничения (платный тариф). */
  maxActiveWatchlists: number | null;
  activeWatchlists: number;
  totalWatchlists: number;
}

export interface SubscriptionStateDTO {
  plan: SubscriptionPlan;
  /** Активна ли платная подписка прямо сейчас (учитывает бан и срок). */
  active: boolean;
  banned: boolean;
  banReason: string | null;
  startedAt: number | null;
  expiresAt: number | null;
  remainingMs: number;
  daysLeft: number;
  /** Актуальные цены и длительность периода для витрины оплаты. */
  price: { stars: number; kzt: number; durationDays: number };
  tariff: TariffSettings;
  limits: SubscriptionLimitsDTO;
  features: SubscriptionFeaturesDTO;
}

/** Ответ `GET /api/subscription`: состояние профиля и признак входа владельца. */
export interface SubscriptionInfoDTO extends SubscriptionStateDTO {
  isAdmin: boolean;
}

export interface PaymentDTO {
  id: number;
  provider: PaymentProvider;
  status: PaymentStatus;
  amount: number;
  currency: PaymentCurrency;
  days: number;
  createdAt: number;
  updatedAt: number;
  paidAt: number | null;
  reviewedAt: number | null;
  note: string | null;
  operationId: string | null;
  receiptUrl: string | null;
  receiptKind: ReceiptKind | null;
  riskFlags: string[];
}

export interface AdminPaymentDTO extends PaymentDTO {
  /** Ключ профиля: `default` (владелец/ПК) или числовой Telegram id. */
  userId: string;
  telegramUserId: string | null;
  username: string | null;
  firstName: string | null;
  rawText: string | null;
  fileName: string | null;
  mimeType: string | null;
  fileId: string | null;
  publicPageStatus: string | null;
  reviewedBy: string | null;
  telegramPaymentChargeId: string | null;
  receiptDate: number | null;
}

export interface AdminPaymentListDTO {
  items: AdminPaymentDTO[];
  total: number;
  limit: number;
  offset: number;
}

export interface UserPaymentsDTO {
  items: PaymentDTO[];
}

/** Тело запроса на отправку Kaspi-чека (Mini App/API; бот передаёт те же поля в сервис). */
export interface KaspiReceiptInput {
  text?: string;
  url?: string;
  kind?: ReceiptKind;
  fileId?: string;
  fileName?: string;
  mimeType?: string;
  fingerprint?: string;
  manual?: boolean;
}

/** Ответ успешной отправки чека: платёж ждёт проверки администратором. */
export interface KaspiSubmitResponseDTO {
  ok: true;
  duplicate: boolean;
  message: string;
  payment: PaymentDTO;
}

export interface AdminUserSubscriptionDTO {
  plan: SubscriptionPlan;
  active: boolean;
  banned: boolean;
  banReason: string | null;
  bannedAt: number | null;
  startedAt: number | null;
  expiresAt: number | null;
  activeWatchlists: number;
  totalWatchlists: number;
}

export interface AdminUserDTO {
  userId: string;
  telegramUserId: string | null;
  username: string | null;
  firstName: string | null;
  chatId: string | null;
  createdAt: number | null;
  lastSeenAt: number | null;
  subscription: AdminUserSubscriptionDTO;
  paymentsCount: number;
  pendingPaymentsCount: number;
  approvedPaymentsCount: number;
  lastPaymentAt: number | null;
}

export interface AdminUserListDTO {
  items: AdminUserDTO[];
  total: number;
  limit: number;
  offset: number;
}

export interface AdminStatsDTO {
  now: number;
  /** Telegram-профили, начинавшие работу с ботом/Mini App. */
  registrations: number;
  activeSubscriptions: number;
  expiredSubscriptions: number;
  bannedUsers: number;
  /** Продления: одобренные платежи, которые не были первым платёжным периодом пользователя. */
  renewals: number;
  approvedPayments: number;
  pendingPayments: number;
  rejectedPayments: number;
  starsPayments: number;
  kaspiPayments: number;
  adminPayments: number;
  revenueStars: number;
  revenueKzt: number;
  /** Доля зарегистрированных, у кого есть активная подписка или когда-либо был одобренный платёж. */
  conversionPct: number;
  /** Доля зарегистрированных, кто хотя бы раз оплатил Stars/Kaspi (без ручных выдач). */
  paidConversionPct: number;
  watchlistsActive: number;
  watchlistsTotal: number;
  remindersSent: number;
}

export interface AdminSettingsDTO {
  tariff: TariffSettings;
  updatedAt: number | null;
}

export interface AdminMeDTO {
  ownerId: string;
  isAdmin: true;
}

export const SUBSCRIPTION_STATUS_LABELS: Record<PaymentStatus, string> = {
  pending: "На проверке",
  approved: "Одобрен",
  rejected: "Отклонён",
  cancelled: "Отменён"
};

export const PAYMENT_PROVIDER_LABELS: Record<PaymentProvider, string> = {
  stars: "Telegram Stars",
  kaspi: "Kaspi",
  admin: "Ручная выдача"
};

/** Человекочитаемые подписи риск-флагов Kaspi для админ-панели. */
export const RISK_FLAG_LABELS: Record<string, string> = {
  manual_review: "Ручная проверка (фото/PDF без OCR)",
  unofficial_domain: "Неофициальный домен Kaspi",
  public_page_mismatch: "Публичная страница не подтверждает чек",
  public_page_unverified: "Публичная страница не проверена",
  duplicate_operation: "Повтор номера операции",
  duplicate_fingerprint: "Повтор чека",
  operation_id_missing: "Не найден номер операции",
  amount_missing: "Не найдена сумма",
  amount_mismatch: "Сумма не совпадает с тарифом",
  date_missing: "Не найдена дата",
  date_invalid: "Некорректная дата чека",
  unrecognized: "Чек не распознан",
  banned_user: "Пользователь забанен",
  stars_mismatch: "Платёж Stars не совпал со счётом"
};
