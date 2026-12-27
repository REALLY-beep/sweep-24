import { setTimeout as wait } from "node:timers/promises";
import {
  DEVICE_ID_RE,
  DEVICE_LINK_START_PREFIX,
  DEVICE_REQUEST_ID_RE,
  devicePlatformLabel
} from "../../shared/devices";
import { CITIES, cityBySlug } from "../../shared/cities";
import { NOTIFICATION_LIMITS } from "../../shared/notifications";
import {
  LISTING_REPORT_REASONS,
  LISTING_REPORT_REASON_LABELS,
  LISTING_REPORT_REASON_SHORT_LABELS,
  isListingReportReason,
  type ListingReportDTO
} from "../../shared/reports";
import {
  formatUsdtAmount,
  type KaspiReceiptInput,
  type UsdtInvoiceDTO
} from "../../shared/subscription";
import { TELEGRAM_META as K, TELEGRAM_TRANSFER_MAX_BYTES as MAX } from "../../shared/telegram";
import { buildUsdtWalletLinks } from "../../shared/usdtLinks";
import { getListingRow, getMeta, setMeta, withTransaction, type Db } from "../db";
import {
  listingReportCommentCallback,
  listingReportSubmitCallback,
  notifyOwnerListingReport,
  parseListingReportCallback
} from "../domain/telegram";
import {
  confirmDeviceLink,
  createDevicePairCode,
  denyDeviceLink,
  inspectDeviceLinkCode,
  listDevices,
  revokeDevice
} from "./deviceAuth";
import { getFastModeState, setFastModeEnabled } from "./fastMode";
import { getNotificationSettings, patchNotificationSettings } from "./notifications";
import {
  checkUsdtPayment,
  completeStarsPayment,
  createStarsInvoice,
  createUsdtInvoice,
  submitKaspiReceipt,
  verifyStarsPreCheckout
} from "./payments";
import { DEFAULT_PROFILE_ID, ensureUserProfile, resolveUserId } from "./profiles";
import { getAlerts, getStats, getWatchlists, searchListings } from "./queries";
import { createOrUpdateListingReport, getListingReportForUser } from "./reports";
import {
  getOwnerUserId,
  getSubscriptionState,
  isAdminTelegramUser,
  isPaidActive
} from "./subscriptions";
import { consumeTelegramPairingCode, fingerprint, getTelegramToken, type SecretCipher } from "./telegramConnection";
import {
  exportTelegramTransfer, importTelegramTransfer, previewTelegramTransfer, TRANSFER_FILENAME, validateTelegramTransfer
} from "./telegramTransfer";

interface BotOptions {
  mode: "demo" | "olx";
  secretCipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  /** Сетевой стек проверки публичной страницы Kaspi; не подменяется вместе с Telegram API. */
  kaspiFetchImpl?: typeof fetch;
  /** Сетевой стек проверки переводов USDT в сети TON; не подменяется вместе с Telegram API. */
  usdtFetchImpl?: typeof fetch;
  /** Необязательный ключ TON API (Bearer). */
  usdtApiKey?: string;
  now?: () => number;
  log?: (message: string) => void;
  /** Вызывается после переключения fast-режима из бота (runtime будит циклы и диспетчер). */
  onFastModeChanged?: () => void | Promise<void>;
  /** Вызывается после создания счёта USDT или подтверждения оплаты. */
  onSubscriptionChanged?: () => void | Promise<void>;
  /** Показывать USDT (TON) и Kaspi в интерфейсе бота; по умолчанию скрыты — только Telegram Stars. */
  legacyPayments?: boolean;
}

interface TelegramSender {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

interface SuccessfulPayment {
  currency: string;
  total_amount: number;
  invoice_payload: string;
  telegram_payment_charge_id: string;
  provider_payment_charge_id?: string;
  /** Необязательно: используется только для top-level successful_payment в тестах/прокси. */
  from?: TelegramSender;
}

interface PreCheckoutQuery {
  id: string;
  from?: TelegramSender;
  currency?: string;
  total_amount?: number;
  invoice_payload?: string;
}

interface Message {
  from?: TelegramSender;
  chat?: { type: string; id: number };
  text?: string;
  photo?: { file_id: string; file_size?: number }[];
  document?: { file_id: string; file_size?: number; file_name?: string; mime_type?: string };
  successful_payment?: SuccessfulPayment;
}
interface CallbackQuery {
  id: string;
  from?: TelegramSender;
  data?: string;
  message?: {
    message_id?: number;
    chat?: { type: string; id: number };
  };
}
interface Update {
  update_id: number;
  message?: Message;
  callback_query?: CallbackQuery;
  pre_checkout_query?: PreCheckoutQuery;
  successful_payment?: SuccessfulPayment;
}

class TelegramError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number, readonly description?: string) {
    super("Ошибка Telegram");
  }
}

function retryDelay(seconds: number) {
  return Math.min(2_147_483_647, Math.max(1000, seconds * 1000));
}

const MAIN_TEXT = "⛭ SWEEP (24) · пульт перехвата OLX.kz\nВыберите раздел.";
const COMMANDS = [
  { command: "start", description: "Главное меню" },
  { command: "status", description: "Статус мониторинга" },
  { command: "searches", description: "Мои поиски" },
  { command: "alerts", description: "Последние сигналы" },
  { command: "favorites", description: "Избранное" },
  { command: "settings", description: "Настройки уведомлений" },
  { command: "devices", description: "Подключенные устройства" },
  { command: "subscription", description: "Подписка и оплата" },
  { command: "fast", description: "Переключить Fast-режим" },
  { command: "help", description: "Меню и команды" }
];

function formatPrice(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function formatPercent(value: number): string {
  return `${String(value).replace(".", ",")}%`;
}

function formatListingLine(l: { title: string; price: number; city: string; previousPrice?: number | null }): string {
  if (l.previousPrice != null && l.previousPrice > l.price) {
    const dropPct = ((l.previousPrice - l.price) / l.previousPrice) * 100;
    return `${l.title} · ▼ было ${formatPrice(l.previousPrice)} ₸ → ${formatPrice(l.price)} ₸ ` +
      `(−${dropPct.toFixed(1)}%) · ${l.city}`;
  }
  return `${l.title} · ${l.price} ₸ · ${l.city}`;
}

export type ParsedPriceInput =
  | { kind: "reset" }
  | { kind: "cancel" }
  | { kind: "value"; value: number }
  | { kind: "error"; message: string };

const PRICE_INPUT_ERROR = "Не понял цену. Отправьте число в тенге, например 150000 или 150к.";

/** Разбирает цену из сообщения: пробелы, «₸», «тг», «тенге», суффикс «к» (тысячи). */
export function parsePriceInput(raw: string): ParsedPriceInput {
  const text = raw.trim().toLowerCase().replace(/[\u00a0\u202f]/g, " ");
  if (!text) return { kind: "error", message: PRICE_INPUT_ERROR };
  if (["-", "—", "–", "сброс", "сбросить"].includes(text)) return { kind: "reset" };
  if (["отмена", "отменить", "назад"].includes(text)) return { kind: "cancel" };

  const compact = text.replace(/\s+/g, "");
  let body = compact.replace(/(?:₸|тг\.?|тенге|kzt)$/u, "");
  let factor = 1;
  if (/(?:к|k)$/u.test(body)) {
    factor = 1000;
    body = body.slice(0, -1);
  }
  if (!/^\d+(?:[.,]\d+)?$/.test(body)) return { kind: "error", message: PRICE_INPUT_ERROR };

  const value = Number(body.replace(",", ".")) * factor;
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    return { kind: "error", message: "Цена должна быть целым числом тенге." };
  }
  if (value < NOTIFICATION_LIMITS.priceMin || value > NOTIFICATION_LIMITS.priceMax) {
    return {
      kind: "error",
      message: `Цена вне диапазона: от ${formatPrice(NOTIFICATION_LIMITS.priceMin)} до ${formatPrice(NOTIFICATION_LIMITS.priceMax)} ₸.`
    };
  }
  return { kind: "value", value };
}

export type ParsedDiscountInput =
  | { kind: "reset" }
  | { kind: "cancel" }
  | { kind: "value"; value: number }
  | { kind: "error"; message: string };

const DISCOUNT_INPUT_ERROR = "Не понял скидку. Отправьте число процентов, например 10 или 12,5.";

/** Разбирает порог скидки: число, проценты, «сброс»/«-» и «отмена». */
export function parseDiscountInput(raw: string): ParsedDiscountInput {
  const text = raw.trim().toLowerCase().replace(/[\u00a0\u202f]/g, " ");
  if (!text) return { kind: "error", message: DISCOUNT_INPUT_ERROR };
  if (["-", "—", "–", "сброс", "сбросить", "без порога"].includes(text)) return { kind: "reset" };
  if (["отмена", "отменить", "назад"].includes(text)) return { kind: "cancel" };

  const compact = text.replace(/\s+/g, "").replace(/%$/u, "");
  if (!/^[+-]?\d+(?:[.,]\d+)?$/.test(compact)) return { kind: "error", message: DISCOUNT_INPUT_ERROR };
  const value = Number(compact.replace(",", "."));
  if (!Number.isFinite(value)) return { kind: "error", message: DISCOUNT_INPUT_ERROR };
  if (value < NOTIFICATION_LIMITS.minDiscountMin || value > NOTIFICATION_LIMITS.minDiscountMax) {
    return {
      kind: "error",
      message: `Скидка должна быть числом от ${NOTIFICATION_LIMITS.minDiscountMin} до ${NOTIFICATION_LIMITS.minDiscountMax} %.`
    };
  }
  return { kind: "value", value };
}

export type ParsedClockInput =
  | { kind: "cancel" }
  | { kind: "value"; value: string }
  | { kind: "error"; message: string };

const CLOCK_INPUT_ERROR = "Не понял время. Отправьте время в формате ЧЧ:ММ, например 23:00.";

/** Разбирает время тихих часов в формате ЧЧ:ММ (допускает 9:00 → 09:00). */
export function parseClockInput(raw: string): ParsedClockInput {
  const text = raw.trim().toLowerCase().replace(/[\u00a0\u202f]/g, " ");
  if (["отмена", "отменить", "назад"].includes(text)) return { kind: "cancel" };
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) return { kind: "error", message: CLOCK_INPUT_ERROR };
  return { kind: "value", value: `${match[1].padStart(2, "0")}:${match[2]}` };
}

async function readDocument(response: Response) {
  const reader = response.body?.getReader();
  if (!response.ok || !reader || Number(response.headers.get("content-length")) > MAX) {
    await reader?.cancel();
    throw new Error("Документ недоступен");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX) {
      await reader.cancel();
      throw new Error("Слишком большой файл");
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export function createTelegramBot(db: Db, opts: BotOptions) {
  const token = getTelegramToken(db, opts.secretCipher);
  const offsetKey = K.offset + fingerprint(token ?? "");
  const request = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const { mode } = opts;
  const legacyPayments = opts.legacyPayments === true;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let task: Promise<void> | undefined;
  let failures = 0;
  let started = false;
  // Исходящие ответы идут последовательно, но не задерживают опрос Telegram:
  // даже если сеть «зависла» на одном сообщении, новые нажатия продолжают приниматься.
  let outbox: Promise<void> = Promise.resolve();
  const inflight = new Set<Promise<unknown>>();

  function track<T>(promise: Promise<T>): Promise<T> {
    inflight.add(promise);
    promise.then(() => inflight.delete(promise), () => inflight.delete(promise));
    return promise;
  }

  function enqueue(task: () => Promise<unknown>) {
    outbox = outbox.then(task).then(() => undefined, () => undefined);
  }

  function signal(ms = 8_000) {
    return AbortSignal.any([stop.signal, AbortSignal.timeout(ms)]);
  }

  async function api<T = unknown>(method: string, payload: Record<string, unknown> | FormData, retry = true): Promise<T> {
    stop.signal.throwIfAborted();
    const multipart = payload instanceof FormData;
    // Long polling держит соединение до 25 с, поэтому клиентский таймаут должен быть
    // заметно больше серверного: иначе на медленной мобильной сети опрос рвётся
    // раньше, чем Telegram успевает вернуть пустой ответ.
    const timeout = method === "getUpdates" ? 35_000 : method === "sendDocument" ? 25_000 : 8_000;
    const response = await request(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", redirect: "error", signal: signal(timeout),
      headers: multipart ? undefined : { "content-type": "application/json" },
      body: multipart ? payload : JSON.stringify(payload)
    });
    const body = await response.json().catch(() => null) as {
      ok: boolean; result: T; error_code?: number; description?: string; parameters?: { retry_after?: number }
    } | null;
    stop.signal.throwIfAborted();
    if (!response.ok || !body?.ok) {
      const status = body?.error_code ?? response.status;
      const seconds = body?.parameters?.retry_after ?? Number(response.headers?.get("retry-after"));
      const description = typeof body?.description === "string" ? body.description : undefined;
      // Повторяем ответ, а не команду: импорт уже мог завершиться.
      if (method !== "getUpdates" && retry && status === 429) {
        await wait(retryDelay(seconds || 1), undefined, { signal: stop.signal });
        return api<T>(method, payload, false);
      }
      throw new TelegramError(status, seconds, description);
    }
    return body.result;
  }

  function profileKey(key: string, scope: string) {
    return scope === DEFAULT_PROFILE_ID ? key : `${key}:${scope}`;
  }

  function readScreenIds(scope: string): number[] {
    const raw = getMeta(db, profileKey(K.screen, scope));
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return list.filter(
        (value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0
      );
    } catch {
      return [];
    }
  }

  function writeScreenIds(scope: string, ids: number[]) {
    const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const key = profileKey(K.screen, scope);
    if (unique.length) setMeta(db, key, JSON.stringify(unique));
    else db.prepare("DELETE FROM meta WHERE key=?").run(key);
  }

  async function deleteScreenMessage(chatId: number, messageId: number) {
    await api("deleteMessage", { chat_id: chatId, message_id: messageId }, false).catch(() => undefined);
  }

  function fastModeLine(scope: string): string {
    const enabled = getFastModeState(db, process.env, scope, now()).enabled;
    return `Fast-режим: ${enabled ? "вкл" : "выкл"} (общий для пульта и бота)`;
  }

  async function applyFastMode(enabled: boolean): Promise<void> {
    setFastModeEnabled(db, enabled);
    try {
      await opts.onFastModeChanged?.();
    } catch {
      opts.log?.("[telegram] не удалось применить fast-режим в циклах");
    }
  }

  function recordContact(id: number, from?: TelegramSender) {
    ensureUserProfile(db, String(id), { chatId: id, username: from?.username, firstName: from?.first_name }, now());
    return resolveUserId(db, id);
  }

  function cancelImport(scope: string) {
    db.prepare("DELETE FROM meta WHERE key=?").run(profileKey(K.preview, scope));
  }

  const miniAppUrl = () => {
    const url = getMeta(db, K.mini);
    return url?.startsWith("https://") ? url : null;
  };

  function adminAppUrl(): string | null {
    const base = miniAppUrl();
    if (!base) return null;
    try {
      return new URL("/admin", base).toString();
    } catch {
      return null;
    }
  }

  function isAdminScope(scope: string): boolean {
    const telegramId = scope === DEFAULT_PROFILE_ID ? getOwnerUserId(db) : scope;
    return isAdminTelegramUser(db, telegramId);
  }

  function navRow(refresh: string) {
    return [
      { text: "🔄 Обновить", callback_data: refresh },
      { text: "🏠 В меню", callback_data: "menu" }
    ];
  }

  function subNavRow() {
    return [
      { text: "⬅️ Назад", callback_data: "settings" },
      { text: "🏠 В меню", callback_data: "menu" }
    ];
  }

  function menuKeyboard(scope = DEFAULT_PROFILE_ID) {
    const url = miniAppUrl();
    const rows: unknown[][] = [
      [{ text: "📊 Статус", callback_data: "status" }, { text: "🔔 Сигналы", callback_data: "alerts" }],
      [{ text: "🔎 Поиски", callback_data: "searches" }, { text: "⭐ Избранное", callback_data: "favorites" }],
      [{ text: "💳 Подписка", callback_data: "subscription" }, { text: "⚙️ Настройки", callback_data: "settings" }],
      [{ text: "💻 Подключенные устройства", callback_data: "devices" }]
    ];
    if (url) rows.push([{ text: "🚀 Открыть пульт", web_app: { url } }]);
    const adminUrl = adminAppUrl();
    if (adminUrl && isAdminScope(scope)) rows.push([{ text: "🛠 Админка", web_app: { url: adminUrl } }]);
    return { inline_keyboard: rows };
  }

  function settingsKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    const fast = getFastModeState(db, process.env, scope, now()).enabled;
    const q = s.quietHours;
    return {
      inline_keyboard: [
        [s.enabled
          ? { text: "⏸ Приостановить уведомления", callback_data: "pause" }
          : { text: "▶️ Включить уведомления", callback_data: "resume" }],
        [{
          text: `📨 Доставка: ${s.mode === "instant" ? "сразу" : `дайджест ${s.digestMinutes} мин`}`,
          callback_data: "delivery"
        }],
        [{ text: `🔔 Какие: ${s.filter === "deals" ? "только выгодные" : "все"}`, callback_data: "notify_filter" }],
        [{ text: `🏙 Город: ${s.city ?? "все"}`, callback_data: "city" }],
        [{ text: `💰 Цена: ${priceRangeText(s)}`, callback_data: "price" }],
        [{
          text: `📉 Скидка: ${s.minDiscountPct == null ? "без порога" : `от ${formatPercent(s.minDiscountPct)}`}`,
          callback_data: "discount"
        }],
        [{
          text: `🌙 Тихие часы: ${q.enabled ? `${q.start}–${q.end}` : "выкл"}`,
          callback_data: "quiet"
        }],
        [{ text: `⚡ Fast-режим: ${fast ? "вкл" : "выкл"}`, callback_data: "fast_mode" }],
        [{ text: "💻 Подключенные устройства", callback_data: "devices" }],
        [{ text: "📤 Экспорт", callback_data: "export" }, { text: "📥 Импорт", callback_data: "import" }],
        navRow("settings")
      ]
    };
  }

  function sectionKeyboard(section: string, scope: string) {
    const url = miniAppUrl();
    const rows: unknown[][] = [];
    if (section === "settings") return settingsKeyboard(scope);
    if (section === "status") {
      rows.push([{ text: "🔎 Поиски", callback_data: "searches" }]);
      if (url) rows.push([{ text: "🚀 Открыть пульт", web_app: { url } }]);
      rows.push(navRow("status"));
    } else if (section === "searches") {
      rows.push(navRow("searches"));
    } else if (section === "alerts") {
      rows.push([{ text: "⭐ Избранное", callback_data: "favorites" }]);
      rows.push(navRow("alerts"));
    } else if (section === "favorites") {
      rows.push([{ text: "🔔 Все сигналы", callback_data: "alerts" }]);
      rows.push(navRow("favorites"));
    } else if (section === "devices") {
      rows.push([{ text: "➕ Подключить устройство", callback_data: "pair_new" }]);
      for (const device of listDevices(db, scope).slice(0, 10)) {
        const shortName = device.name.length > 28 ? `${device.name.slice(0, 27)}…` : device.name;
        rows.push([{ text: `🗑 Отвязать: ${shortName}`, callback_data: `dl_rev:${device.id}` }]);
      }
      rows.push(navRow("devices"));
    }
    return { inline_keyboard: rows };
  }

  function filterKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    return {
      inline_keyboard: [
        [{ text: `${s.filter === "all" ? "✓ " : ""}Все`, callback_data: "filter:all" }],
        [{ text: `${s.filter === "deals" ? "✓ " : ""}Только выгодные`, callback_data: "filter:deals" }],
        subNavRow()
      ]
    };
  }

  function cityKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    const rows: unknown[][] = [
      [{ text: `${s.city == null ? "✓ " : ""}Все города`, callback_data: "city:all" }]
    ];
    for (let i = 0; i < CITIES.length; i += 2) {
      rows.push(CITIES.slice(i, i + 2).map((c) => ({
        text: `${s.city === c.name ? "✓ " : ""}${c.name}`,
        callback_data: `city:${c.slug}`
      })));
    }
    rows.push(subNavRow());
    return { inline_keyboard: rows };
  }

  function priceKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    return {
      inline_keyboard: [
        [{ text: `От: ${s.minPrice == null ? "без ограничения" : `${formatPrice(s.minPrice)} ₸`}`, callback_data: "price:min" }],
        [{ text: `До: ${s.maxPrice == null ? "без ограничения" : `${formatPrice(s.maxPrice)} ₸`}`, callback_data: "price:max" }],
        [{ text: "♻️ Сбросить цену", callback_data: "price:reset" }],
        subNavRow()
      ]
    };
  }

  function deliveryKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    return {
      inline_keyboard: [
        [
          { text: `${s.mode === "instant" ? "✓ " : ""}Сразу`, callback_data: "delivery:instant" },
          { text: `${s.mode === "digest" ? "✓ " : ""}Дайджест`, callback_data: "delivery:digest" }
        ],
        [{ text: `⏱ Интервал: ${s.digestMinutes} мин`, callback_data: "delivery:interval" }],
        subNavRow()
      ]
    };
  }

  function discountKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    return {
      inline_keyboard: [
        [{
          text: `✏️ Указать порог${s.minDiscountPct == null ? "" : ` (${formatPercent(s.minDiscountPct)})`}`,
          callback_data: "discount:set"
        }],
        [{ text: "♻️ Сбросить порог", callback_data: "discount:reset" }],
        subNavRow()
      ]
    };
  }

  function quietKeyboard(scope: string) {
    const q = getNotificationSettings(db, scope).quietHours;
    return {
      inline_keyboard: [
        [{
          text: q.enabled ? "⏸ Выключить тихие часы" : "▶️ Включить тихие часы",
          callback_data: "quiet:toggle"
        }],
        [
          { text: `Начало: ${q.start}`, callback_data: "quiet:start" },
          { text: `Конец: ${q.end}`, callback_data: "quiet:end" }
        ],
        subNavRow()
      ]
    };
  }

  const listText = (items: { title: string; price: number; city: string; previousPrice?: number | null }[]) =>
    items.map(formatListingLine).join("\n") || "Пока пусто";

  function subscriptionText(scope: string): string {
    const state = getSubscriptionState(db, scope, now());
    const lines = [
      "💳 Подписка SWEEP (24)",
      `Тариф: ${state.plan === "paid" ? "платный (paid)" : "бесплатный (free)"}`
    ];
    if (state.banned) {
      lines.push(`Доступ ограничен: ${state.banReason ?? "аккаунт заблокирован"}`);
    }
    if (state.plan === "paid" && state.expiresAt != null) {
      lines.push(`Срок: действует до ${formatDeviceDate(state.expiresAt)} (осталось ${state.daysLeft} дн.)`);
    } else if (state.expiresAt != null) {
      lines.push(`Срок: истёк ${formatDeviceDate(state.expiresAt)}`);
    } else {
      lines.push("Срок: подписка не активна");
    }
    lines.push(
      legacyPayments
        ? `Цена: ${state.price.stars} ⭐, ${formatPrice(state.price.kzt)} ₸ или ${formatUsdtAmount(state.price.usdt)} за ${state.price.durationDays} дн.`
        : `Цена: ${state.price.stars} ⭐ за ${state.price.durationDays} дн. · только Telegram Stars`
    );
    if (state.plan === "free") {
      const maxActive = state.limits.maxActiveWatchlists ?? 1;
      lines.push(
        `Бесплатный тариф: активен ${state.limits.activeWatchlists} из ${maxActive} поиска. ` +
        "На платном — безлимит поисков, синхронизация, Telegram-уведомления, дайджест и fast-режим."
      );
    }
    lines.push(
      legacyPayments
        ? "Оплата Stars продлевает подписку сразу, USDT (TON) — автоматически после перевода, Kaspi — после проверки чека."
        : "Оплата: Telegram Stars — счёт приходит в этот чат, подписка активируется сразу после подтверждения. Продление ручное, автопродления нет."
    );
    if (!legacyPayments) {
      lines.push("Нужно пополнить Stars? Откройте в Telegram «Настройки → Telegram Stars» или официальный @PremiumBot.");
    }
    return lines.join("\n");
  }

  function subscriptionKeyboard(scope: string) {
    const state = getSubscriptionState(db, scope, now());
    const rows: unknown[][] = legacyPayments
      ? [
          [{ text: `⭐ Telegram Stars: ${state.price.stars} ⭐`, callback_data: "sub:stars" }],
          [{ text: `💵 Оплатить USDT (TON): ${formatUsdtAmount(state.price.usdt)}`, callback_data: "sub:usdt" }],
          [{ text: "💳 Оплатить Kaspi", callback_data: "sub:kaspi" }]
        ]
      : [
          [{
            text: state.plan === "paid"
              ? `⭐ Продлить ${state.price.stars} ⭐ · ${state.price.durationDays} дн.`
              : `⭐ Оплатить ${state.price.stars} ⭐ · ${state.price.durationDays} дн.`,
            callback_data: "sub:stars"
          }]
        ];
    rows.push([{ text: "🔄 Обновить", callback_data: "subscription" }, { text: "🏠 В меню", callback_data: "menu" }]);
    const adminUrl = adminAppUrl();
    if (adminUrl && isAdminScope(scope)) rows.push([{ text: "🛠 Админка", web_app: { url: adminUrl } }]);
    return { inline_keyboard: rows };
  }

  function sendStarsInvoiceMessage(
    chatId: number,
    invoice: { title: string; description: string; payload: string; currency: string; amount: number }
  ) {
    enqueue(async () => {
      try {
        await api("sendInvoice", {
          chat_id: chatId,
          title: invoice.title,
          description: invoice.description,
          payload: invoice.payload,
          provider_token: "",
          currency: invoice.currency,
          prices: [{ label: "Подписка SWEEP (24)", amount: invoice.amount }]
        });
      } catch {
        await api("sendMessage", {
          chat_id: chatId,
          text: "Не удалось отправить счёт Telegram Stars. Попробуйте ещё раз из раздела «Подписка»."
        }).catch(() => undefined);
      }
    });
  }

  function usdtPromptText(invoice: UsdtInvoiceDTO, statusMessage?: string): string {
    const lines = [
      "💵 Оплата USDT в сети TON",
      `Сеть: TON (The Open Network) · токен USDT (jetton)`,
      `Сумма: ${formatUsdtAmount(invoice.amount)} (точно, не округляйте)`,
      `Адрес: ${invoice.address}`,
      `Комментарий (обязательно): ${invoice.memo}`,
      `Срок подписки: ${invoice.days} дн.`,
      "",
      `Отправьте ровно ${formatUsdtAmount(invoice.amount)} в сети TON на указанный адрес и укажите комментарий ${invoice.memo}.`,
      "Нажмите кнопку кошелька ниже — сумма и комментарий подставятся автоматически, останется подтвердить перевод. Для перевода нужен небольшой запас TON на комиссию.",
      "Без комментария или с другой суммой платёж может не определиться автоматически. После перевода нажмите «Проверить оплату» — подписка продлится сразу.",
      "Счёт действует, пока не создан новый; при изменении тарифа старые счета отменяются."
    ];
    if (statusMessage) lines.push("", statusMessage);
    return lines.join("\n");
  }

  function usdtKeyboard(invoice: UsdtInvoiceDTO): unknown {
    const walletRows = buildUsdtWalletLinks(invoice).map((link) => [
      { text: `👛 Открыть в ${link.label}`, url: link.url }
    ]);
    return {
      inline_keyboard: [
        ...walletRows,
        [{ text: "🔄 Проверить оплату", callback_data: "sub:usdt:check" }],
        [{ text: "🆕 Новый счёт (другая сумма)", callback_data: "sub:usdt:new" }],
        [{ text: "⬅️ Назад к подписке", callback_data: "subscription" }, { text: "🏠 В меню", callback_data: "menu" }]
      ]
    };
  }

  function kaspiPromptText(scope: string): string {
    const state = getSubscriptionState(db, scope, now());
    const tariff = state.tariff;
    const lines = [
      "💳 Оплата Kaspi",
      `Сумма: ${formatPrice(state.price.kzt)} ₸ за ${state.price.durationDays} дн.`,
      `Получатель: ${tariff.kaspiRecipient || "не указан"}`,
      `Телефон: ${tariff.kaspiPhone || "не указан"}`
    ];
    if (tariff.kaspiDetails) lines.push(tariff.kaspiDetails);
    lines.push(
      "После перевода пришлите сюда чек Kaspi: текст с номером операции, ссылку, фото или PDF-документ.",
      "«отмена» — вернуться к подписке."
    );
    return lines.join("\n");
  }

  function statusText(scope: string) {
    const s = getStats(db, mode, now(), scope);
    return `📊 Статус мониторинга\n${mode.toUpperCase()} · Объявлений: ${s.listingsTotal}, активных поисков: ${s.watchlistsActive}, ` +
      `сигналов за сутки: ${s.alerts24h}, в очереди: ${s.notificationsPending}\n${fastModeLine(scope)}`;
  }

  function searchesText(scope: string) {
    const items = getWatchlists(db, scope);
    const lines = items.map(w => `${w.active ? "●" : "○"} ${w.name}`).join("\n");
    const state = getSubscriptionState(db, scope, now());
    const paused = state.plan === "free"
      ? "\nНа бесплатном тарифе активен только один поиск; остальные создаются на паузе."
      : "";
    return `🔎 Мои поиски\n${lines || "Поисков пока нет — добавьте их в веб-пульте или Mini App."}${paused}`;
  }

  function alertsText(scope: string) {
    return `🔔 Последние сигналы\n${listText(getAlerts(db, 10, scope).map(a => a.listing))}`;
  }

  function favoritesText(scope: string) {
    return `⭐ Избранное\n${listText(searchListings(db, { favorite: true, limit: 10, now: now() }, scope).items)}`;
  }

  function priceRangeText(s: ReturnType<typeof getNotificationSettings>): string {
    if (s.minPrice == null && s.maxPrice == null) return "без ограничений";
    if (s.minPrice != null && s.maxPrice != null) {
      return `от ${formatPrice(s.minPrice)} до ${formatPrice(s.maxPrice)} ₸`;
    }
    if (s.minPrice != null) return `от ${formatPrice(s.minPrice)} ₸`;
    return `до ${formatPrice(s.maxPrice as number)} ₸`;
  }

  function quietHoursText(q: ReturnType<typeof getNotificationSettings>["quietHours"]): string {
    return `${q.enabled ? "вкл" : "выкл"} · ${q.start}–${q.end}`;
  }

  function deliveryText(scope: string) {
    const s = getNotificationSettings(db, scope);
    const current = s.mode === "instant" ? "сразу" : `дайджест раз в ${s.digestMinutes} мин`;
    return `📨 Доставка уведомлений\nСейчас: ${current}\n\n` +
      "«Сразу» — каждое совпадение приходит отдельным сообщением, высокоприоритетные первыми.\n" +
      "«Дайджест» — сигналы копятся и приходят одним сообщением раз в выбранный интервал " +
      `(до ${NOTIFICATION_LIMITS.maxDigestItems} сигналов).\n\n` +
      `Интервал дайджеста: ${s.digestMinutes} мин (от ${NOTIFICATION_LIMITS.digestMinutesMin} ` +
      `до ${NOTIFICATION_LIMITS.digestMinutesMax}).`;
  }

  function settingsText(scope: string) {
    const s = getNotificationSettings(db, scope);
    const q = s.quietHours;
    return `⚙️ Настройки\n` +
      `Уведомления: ${s.enabled ? "вкл" : "выкл"} · доставка: ${s.mode === "instant" ? "сразу" : `дайджест раз в ${s.digestMinutes} мин`}\n` +
      `Какие: ${s.filter === "deals" ? "только выгодные" : "все"}\n` +
      `Город: ${s.city ?? "все города"}\n` +
      `Цена: ${priceRangeText(s)}\n` +
      `Скидка: ${s.minDiscountPct == null ? "без порога" : `от ${formatPercent(s.minDiscountPct)}`}\n` +
      `Тихие часы: ${quietHoursText(q)}\n` +
      fastModeLine(scope);
  }

  function discountText(scope: string) {
    const s = getNotificationSettings(db, scope);
    return `📉 Порог скидки\nСейчас: ${s.minDiscountPct == null ? "без порога" : `от ${formatPercent(s.minDiscountPct)}`}\n\n` +
      "Уведомления приходят, если скидка лота не ниже порога. Пустой порог — без ограничения. " +
      "Подозрительные лоты приходят всегда: это риск, а не выгода.";
  }

  function quietText(scope: string) {
    const q = getNotificationSettings(db, scope).quietHours;
    return `🌙 Тихие часы\nСейчас: ${quietHoursText(q)}\n\n` +
      "В тихие часы очередь не отправляется, а после их окончания сообщения уходят автоматически. " +
      "Время местное; если конец раньше начала, интервал переходит через полночь (например, 23:00 → 08:00).";
  }

  function filterText(scope: string) {
    const s = getNotificationSettings(db, scope);
    return `🔔 Какие уведомления\nСейчас: ${s.filter === "deals" ? "только выгодные" : "все"}\n\n` +
      "«Все» — любые новые совпадения с поисками.\n" +
      "«Только выгодные» — лоты с вердиктом «выгодный» и предупреждения «проверь».";
  }

  function cityText(scope: string) {
    const s = getNotificationSettings(db, scope);
    return `🏙 Город для уведомлений\nСейчас: ${s.city ?? "все города"}\n\n` +
      "Выберите город, по которому присылать внешние уведомления в Telegram. " +
      "«Все города» — без ограничения по городу. Сигналы в пульте и поиски не меняются.";
  }

  function priceText(scope: string) {
    const s = getNotificationSettings(db, scope);
    return `💰 Цена объявлений\nОт: ${s.minPrice == null ? "без ограничения" : `${formatPrice(s.minPrice)} ₸`}\n` +
      `До: ${s.maxPrice == null ? "без ограничения" : `${formatPrice(s.maxPrice)} ₸`}\n\n` +
      "Выберите границу, чтобы изменить её. Границы включительно.";
  }

  function pricePrompt(kind: "price:min" | "price:max") {
    const title = kind === "price:min" ? "минимальную" : "максимальную";
    return `Введите ${title} цену в тенге (например, 50000 или 50к).\n` +
      "Отправьте «-» или «сброс», чтобы убрать ограничение. «отмена» — вернуться назад.";
  }

  function deliveryPrompt() {
    return `⏱ Интервал дайджеста\nВведите интервал в минутах (от ${NOTIFICATION_LIMITS.digestMinutesMin} ` +
      `до ${NOTIFICATION_LIMITS.digestMinutesMax}), например 30 или 120.\n` +
      "Действует в режиме дайджеста. «отмена» — вернуться назад.";
  }

  function discountPrompt() {
    return "📉 Порог скидки\nВведите минимальную скидку в процентах, например 10 или 12,5.\n" +
      "Отправьте «-» или «сброс», чтобы убрать порог. «отмена» — вернуться назад.";
  }

  function quietPrompt(kind: "quiet:start" | "quiet:end") {
    const label = kind === "quiet:start" ? "начала" : "окончания";
    return `🌙 Тихие часы · время ${label}\nВведите время в формате ЧЧ:ММ, например 23:00.\n` +
      "Если конец раньше начала, тихие часы переходят через полночь. «отмена» — вернуться назад.";
  }

  function formatDeviceDate(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function devicesText(scope: string): string {
    const items = listDevices(db, scope);
    if (!items.length) {
      return "💻 Подключенные устройства\nПока нет привязанных устройств.\n\n" +
        "Нажмите «➕ Подключить устройство», чтобы получить одноразовый код для входа в пульт на ПК. " +
        "Устройства, привязанные в прежних версиях, остаются в этом списке.";
    }
    const lines = items.map((device) => {
      const synced = device.lastSyncAt
        ? `последняя синхронизация ${formatDeviceDate(device.lastSyncAt)}`
        : "ещё не синхронизировалось";
      return `• ${device.name} (${devicePlatformLabel(device.platform)}) — ${synced}`;
    });
    return `💻 Подключенные устройства\n${lines.join("\n")}\n\n` +
      "Синхронизируются поиски, настройки уведомлений и отметки объявлений (избранное и статусы) в обе стороны. " +
      "«Подключить устройство» создаёт код для пульта на ПК, «Отвязать» отзывает доступ устройства.";
  }

  function pairServerOrigin(): string | null {
    const base = miniAppUrl();
    if (!base) return null;
    try {
      return new URL(base).origin;
    } catch {
      return null;
    }
  }

  function screen(section: string, scope: string): { text: string; reply_markup: unknown } {
    switch (section) {
      case "status": return { text: statusText(scope), reply_markup: sectionKeyboard("status", scope) };
      case "searches": return { text: searchesText(scope), reply_markup: sectionKeyboard("searches", scope) };
      case "alerts": return { text: alertsText(scope), reply_markup: sectionKeyboard("alerts", scope) };
      case "favorites": return { text: favoritesText(scope), reply_markup: sectionKeyboard("favorites", scope) };
      case "settings": return { text: settingsText(scope), reply_markup: sectionKeyboard("settings", scope) };
      case "devices": return { text: devicesText(scope), reply_markup: sectionKeyboard("devices", scope) };
      case "subscription": return { text: subscriptionText(scope), reply_markup: subscriptionKeyboard(scope) };
      case "notify_filter": return { text: filterText(scope), reply_markup: filterKeyboard(scope) };
      case "city": return { text: cityText(scope), reply_markup: cityKeyboard(scope) };
      case "price": return { text: priceText(scope), reply_markup: priceKeyboard(scope) };
      case "delivery": return { text: deliveryText(scope), reply_markup: deliveryKeyboard(scope) };
      case "discount": return { text: discountText(scope), reply_markup: discountKeyboard(scope) };
      case "quiet": return { text: quietText(scope), reply_markup: quietKeyboard(scope) };
      default: return { text: MAIN_TEXT, reply_markup: menuKeyboard(scope) };
    }
  }

  function clearInput(scope: string) {
    db.prepare("DELETE FROM meta WHERE key=?").run(profileKey(K.input, scope));
  }

  type ReplyFn = (text: string, reply_markup?: unknown) => Promise<unknown>;

  function replyTo(id: number, scope: string, text: string, reply_markup?: unknown): Promise<unknown> {
    const payload = {
      chat_id: id, text: text.slice(0, 4000), disable_web_page_preview: true, reply_markup
    };
    enqueue(async () => {
      try {
        // Сначала отправляем новый экран, и только после успешной отправки убираем
        // предыдущий экран бота: в чате остаётся одна актуальная карточка меню.
        const sent = await api<{ message_id?: number } | boolean>("sendMessage", payload);
        const newId = typeof sent === "object" && sent !== null &&
          typeof sent.message_id === "number" && Number.isSafeInteger(sent.message_id) && sent.message_id > 0
          ? sent.message_id
          : null;
        if (newId == null) return;
        const previous = readScreenIds(scope).filter((messageId) => messageId !== newId);
        for (const messageId of previous) await deleteScreenMessage(id, messageId);
        writeScreenIds(scope, [newId]);
      } catch {
        // Оставляем прежний экран, если новый не удалось отправить.
      }
    });
    return Promise.resolve();
  }

  async function handleKaspiReceipt(scope: string, input: KaspiReceiptInput, reply: ReplyFn) {
    const res = await submitKaspiReceipt(db, scope, input, {
      now: now(),
      fetchImpl: opts.kaspiFetchImpl
    });
    if (res.ok) {
      clearInput(scope);
      const view = screen("subscription", scope);
      const head = res.duplicate
        ? `ℹ️ ${res.message}`
        : "✅ Чек принят на проверку. Администратор проверит его, после одобрения подписка продлится автоматически.";
      return reply(`${head}\n\n${view.text}`, view.reply_markup);
    }
    return reply(`⚠️ ${res.error}`, {
      inline_keyboard: [
        [{ text: "⬅️ Назад к подписке", callback_data: "subscription" }],
        [{ text: "🏠 В меню", callback_data: "menu" }]
      ]
    });
  }

  async function handleKaspiInput(scope: string, m: Message, reply: ReplyFn) {
    const text = (m.text ?? "").trim();
    if (["отмена", "отменить", "назад"].includes(text.toLowerCase())) {
      clearInput(scope);
      const view = screen("subscription", scope);
      return reply(`Ввод отменён.\n\n${view.text}`, view.reply_markup);
    }
    if (m.photo?.length) {
      const fileId = m.photo[m.photo.length - 1]?.file_id;
      if (!fileId) return reply("Пришлите чек Kaspi текстом, ссылкой, фото или PDF-документом.");
      return handleKaspiReceipt(scope, { kind: "photo", fileId }, reply);
    }
    if (!text) {
      return reply("Пришлите чек Kaspi текстом, ссылкой, фото или PDF-документом.");
    }
    const onlyUrl = /^https?:\/\/\S+$/i.test(text);
    const hasUrl = /https?:\/\//i.test(text);
    const input: KaspiReceiptInput = onlyUrl
      ? { url: text, kind: "url" }
      : { text, kind: hasUrl ? "url" : "text" };
    return handleKaspiReceipt(scope, input, reply);
  }

  async function handlePriceInput(
    scope: string,
    kind: "price:min" | "price:max",
    text: string,
    reply: (text: string, reply_markup?: unknown) => Promise<unknown>
  ) {
    const parsed = parsePriceInput(text);
    if (parsed.kind === "error") {
      return reply(`${parsed.message}\nОтправьте число, «-» для сброса или «отмена».`);
    }
    if (parsed.kind === "cancel") {
      clearInput(scope);
      const view = screen("price", scope);
      return reply(`Ввод отменён.\n\n${view.text}`, view.reply_markup);
    }
    const field = kind === "price:min" ? "minPrice" : "maxPrice";
    const res = patchNotificationSettings(db, { [field]: parsed.kind === "reset" ? null : parsed.value }, scope);
    if (!res.ok) {
      return reply(`Не удалось сохранить цену: ${res.error}\nОтправьте другое число или «-» для сброса.`);
    }
    clearInput(scope);
    const view = screen("price", scope);
    const label = kind === "price:min" ? "Минимальная цена" : "Максимальная цена";
    const done = parsed.kind === "reset" ? `${label} сброшена.` : `${label}: ${formatPrice(parsed.value)} ₸.`;
    return reply(`${done}\n\n${view.text}`, view.reply_markup);
  }

  async function handleDeliveryInput(
    scope: string,
    text: string,
    reply: (text: string, reply_markup?: unknown) => Promise<unknown>
  ) {
    const raw = text.trim().toLowerCase();
    if (["отмена", "отменить", "назад"].includes(raw)) {
      clearInput(scope);
      const view = screen("delivery", scope);
      return reply(`Ввод отменён.\n\n${view.text}`, view.reply_markup);
    }
    const compact = raw.replace(/[\s\u00a0\u202f]/g, "").replace(/(?:мин(?:ут[аыу]?)?|m)$/u, "");
    const errorText = `Интервал должен быть целым числом минут от ${NOTIFICATION_LIMITS.digestMinutesMin} ` +
      `до ${NOTIFICATION_LIMITS.digestMinutesMax}.`;
    if (!/^\d+$/.test(compact)) {
      return reply(`${errorText}\nОтправьте число минут или «отмена».`);
    }
    const value = Number(compact);
    if (!Number.isSafeInteger(value) || value < NOTIFICATION_LIMITS.digestMinutesMin ||
        value > NOTIFICATION_LIMITS.digestMinutesMax) {
      return reply(`${errorText}\nОтправьте другое число или «отмена».`);
    }
    const res = patchNotificationSettings(db, { digestMinutes: value }, scope);
    if (!res.ok) {
      return reply(`Не удалось сохранить интервал: ${res.error}\nОтправьте другое число или «отмена».`);
    }
    clearInput(scope);
    const view = screen("delivery", scope);
    return reply(`Интервал дайджеста: ${value} мин.\n\n${view.text}`, view.reply_markup);
  }

  async function handleDiscountInput(
    scope: string,
    text: string,
    reply: (text: string, reply_markup?: unknown) => Promise<unknown>
  ) {
    const parsed = parseDiscountInput(text);
    if (parsed.kind === "error") {
      return reply(`${parsed.message}\nОтправьте число процентов, «-» для сброса или «отмена».`);
    }
    if (parsed.kind === "cancel") {
      clearInput(scope);
      const view = screen("discount", scope);
      return reply(`Ввод отменён.\n\n${view.text}`, view.reply_markup);
    }
    const res = patchNotificationSettings(
      db,
      { minDiscountPct: parsed.kind === "reset" ? null : parsed.value },
      scope
    );
    if (!res.ok) {
      return reply(`Не удалось сохранить порог скидки: ${res.error}\nОтправьте другое число или «отмена».`);
    }
    clearInput(scope);
    const view = screen("discount", scope);
    const done = parsed.kind === "reset"
      ? "Порог скидки сброшен."
      : `Порог скидки: от ${formatPercent(parsed.value)}.`;
    return reply(`${done}\n\n${view.text}`, view.reply_markup);
  }

  async function handleQuietInput(
    scope: string,
    kind: "quiet:start" | "quiet:end",
    text: string,
    reply: (text: string, reply_markup?: unknown) => Promise<unknown>
  ) {
    const parsed = parseClockInput(text);
    if (parsed.kind === "error") {
      return reply(`${parsed.message}\nОтправьте время в формате ЧЧ:ММ или «отмена».`);
    }
    if (parsed.kind === "cancel") {
      clearInput(scope);
      const view = screen("quiet", scope);
      return reply(`Ввод отменён.\n\n${view.text}`, view.reply_markup);
    }
    const current = getNotificationSettings(db, scope).quietHours;
    const field = kind === "quiet:start" ? "start" : "end";
    const nextStart = field === "start" ? parsed.value : current.start;
    const nextEnd = field === "end" ? parsed.value : current.end;
    if (nextStart === nextEnd) {
      return reply("Начало и конец тихих часов не должны совпадать. Отправьте другое время или «отмена».");
    }
    const res = patchNotificationSettings(db, { quietHours: { [field]: parsed.value } }, scope);
    if (!res.ok) {
      return reply(`Не удалось сохранить время: ${res.error}\nОтправьте другое время или «отмена».`);
    }
    clearInput(scope);
    const view = screen("quiet", scope);
    const label = kind === "quiet:start" ? "Начало тихих часов" : "Конец тихих часов";
    return reply(`${label}: ${parsed.value}.\n\n${view.text}`, view.reply_markup);
  }

  function menuOnlyKeyboard() {
    return { inline_keyboard: [[{ text: "🏠 В меню", callback_data: "menu" }]] };
  }

  function reportReasonKeyboard(listingId: string) {
    const rows: unknown[][] = [];
    let pair: unknown[] = [];
    for (const reason of LISTING_REPORT_REASONS) {
      const callback = listingReportSubmitCallback(listingId, reason);
      if (!callback) continue;
      pair.push({ text: LISTING_REPORT_REASON_SHORT_LABELS[reason], callback_data: callback });
      if (pair.length === 2) {
        rows.push(pair);
        pair = [];
      }
    }
    if (pair.length) rows.push(pair);
    rows.push([{ text: "⬅️ Отмена", callback_data: "menu" }]);
    return { inline_keyboard: rows };
  }

  function reportResultText(report: ListingReportDTO, created: boolean): string {
    const lines = [created ? "✅ Жалоба отправлена" : "✅ Жалоба обновлена"];
    const listing = report.listing;
    if (listing) {
      lines.push(`Лот: ${listing.title} · ${formatPrice(listing.price)} ₸ · ${listing.city}`);
    } else {
      lines.push(`Лот: ${report.listingId}`);
    }
    lines.push(`Причина: ${LISTING_REPORT_REASON_LABELS[report.reason]}`);
    if (report.comment) lines.push(`Комментарий: ${report.comment}`);
    lines.push("Администратор проверит жалобу.");
    return lines.join("\n");
  }

  function reportResultKeyboard(report: ListingReportDTO) {
    const rows: unknown[][] = [];
    const commentCallback = listingReportCommentCallback(report.listingId, report.reason);
    if (commentCallback) {
      rows.push([{
        text: report.comment ? "✏️ Изменить комментарий" : "✏️ Добавить комментарий",
        callback_data: commentCallback
      }]);
    }
    rows.push([{ text: "🏠 В меню", callback_data: "menu" }]);
    return { inline_keyboard: rows };
  }

  async function notifyOwnerReport(report: ListingReportDTO, created: boolean): Promise<void> {
    try {
      await notifyOwnerListingReport(db, report, {
        created,
        secretCipher: opts.secretCipher,
        fetchImpl: opts.fetchImpl
      });
    } catch {
      // Сбой уведомления владельца не должен ломать ответ пользователю.
    }
  }

  async function handleReportCommentInput(
    scope: string,
    telegramId: number,
    rawState: string,
    text: string,
    reply: ReplyFn
  ) {
    const sep = rawState.indexOf(":");
    const reason = sep >= 0 ? rawState.slice(0, sep) : "";
    const listingId = sep >= 0 ? rawState.slice(sep + 1) : "";
    const trimmed = text.trim();
    if (["отмена", "отменить", "назад"].includes(trimmed.toLowerCase())) {
      clearInput(scope);
      return reply("Ввод комментария отменён.", menuKeyboard(scope));
    }
    if (!reason || !listingId || !isListingReportReason(reason)) {
      clearInput(scope);
      return reply("⚠️ Не удалось определить жалобу. Начните заново из уведомления.", menuKeyboard(scope));
    }
    const skip = ["-", "без комментария", "пропустить"].includes(trimmed.toLowerCase());
    const res = createOrUpdateListingReport(db, {
      listingId,
      userId: telegramId,
      reason,
      comment: skip ? null : trimmed,
      now: now()
    });
    if (!res.ok) {
      if (res.status === 400) {
        return reply(`⚠️ ${res.error}\nОтправьте другой комментарий или «отмена».`);
      }
      clearInput(scope);
      return reply(`⚠️ ${res.error}`, menuKeyboard(scope));
    }
    clearInput(scope);
    await notifyOwnerReport(res.report, res.created);
    return reply(reportResultText(res.report, res.created), reportResultKeyboard(res.report));
  }

  async function exportToChat(chatId: number): Promise<boolean> {
    try {
      const json = JSON.stringify(exportTelegramTransfer(db, mode, now(), String(chatId)));
      const form = new FormData();
      form.set("chat_id", String(chatId));
      form.set("document", new Blob([json], { type: "application/json" }), TRANSFER_FILENAME);
      await api("sendDocument", form);
      return true;
    } catch {
      return false;
    }
  }

  async function handlePreCheckout(q: PreCheckoutQuery) {
    if (stop.signal.aborted) return;
    const answer = (ok: boolean, error?: string) => {
      const payload: Record<string, unknown> = { pre_checkout_query_id: q.id, ok };
      if (!ok) payload.error_message = (error || "Не удалось проверить счёт").slice(0, 200);
      return track(api("answerPreCheckoutQuery", payload).catch(() => undefined));
    };
    const fromId = q.from?.id;
    if (!fromId || !Number.isSafeInteger(fromId) || fromId <= 0) {
      await answer(false, "Некорректный пользователь");
      return;
    }
    const res = verifyStarsPreCheckout(db, {
      payload: q.invoice_payload,
      amount: q.total_amount,
      currency: q.currency,
      telegramUserId: String(fromId)
    }, { now: now() });
    if (res.ok) await answer(true);
    else await answer(false, res.error);
  }

  async function handleSuccessfulPayment(sp: SuccessfulPayment, id?: number, from?: TelegramSender) {
    if (!id || !Number.isSafeInteger(id) || id <= 0 || stop.signal.aborted) return;
    const scope = recordContact(id, from ?? sp.from);
    const res = completeStarsPayment(db, {
      payload: sp.invoice_payload,
      telegramPaymentChargeId: sp.telegram_payment_charge_id,
      providerPaymentChargeId: sp.provider_payment_charge_id,
      amount: sp.total_amount,
      currency: sp.currency,
      telegramUserId: String(id)
    }, { now: now() });
    if (res.ok) {
      const state = getSubscriptionState(db, scope, now());
      const active = state.plan === "paid";
      const expires = state.expiresAt != null
        ? `\nПодписка действует до ${formatDeviceDate(state.expiresAt)}${active ? ` (осталось ${state.daysLeft} дн.)` : ""}.`
        : "";
      const features = active
        ? "\n\nОткрыты: безлимит активных поисков, синхронизация ПК ↔ сервер, Telegram-уведомления, дайджест и fast-режим." +
          "\nПродление ручное — автопродления нет."
        : "";
      const text = res.alreadyProcessed
        ? `✅ Платёж Telegram Stars уже был учтён.${expires}`
        : `✅ Оплата Telegram Stars получена: ${formatPrice(sp.total_amount)} ⭐.${expires}${features}\n\nСпасибо! Подписка продлена.`;
      return replyTo(id, scope, text, menuKeyboard(scope));
    }
    return replyTo(
      id,
      scope,
      `⚠️ Не удалось учесть оплату Stars: ${res.error}`,
      menuKeyboard(scope)
    );
  }

  async function handle(m: Message) {
    const id = m.from?.id;
    if (!id || !Number.isSafeInteger(id) || id <= 0 || m.from?.is_bot ||
        m.chat?.type !== "private" || m.chat.id !== id) return;
    const [command = "", code, extra] = (m.text ?? "").trim().split(/\s+/);
    const [cmd, username] = command.split("@");
    if (username && username.toLowerCase() !== getMeta(db, K.username)?.toLowerCase()) return;
    if (cmd === "/start" && code && !extra) consumeTelegramPairingCode(db, code, id, id, now());
    if (stop.signal.aborted) return;
    const scope = recordContact(id, m.from);
    const previewKey = profileKey(K.preview, scope);
    const inputKey = profileKey(K.input, scope);
    const isCurrent = () => !stop.signal.aborted && resolveUserId(db, id) === scope;
    const reply: ReplyFn = (text, reply_markup) => replyTo(id, scope, text, reply_markup);
    if (m.successful_payment) {
      return handleSuccessfulPayment(m.successful_payment, id, m.from);
    }
    if (cmd === "/start" && code && code.startsWith(DEVICE_LINK_START_PREFIX) && !extra) {
      const inspected = inspectDeviceLinkCode(db, code.slice(DEVICE_LINK_START_PREFIX.length), now());
      if (inspected.status === "pending") {
        return reply(
          "💻 Подтверждение привязки устройства\n\n" +
            `Устройство: ${inspected.deviceName}\nПлатформа: ${devicePlatformLabel(inspected.platform)}\n\n` +
            "После подтверждения этот пульт сможет синхронизировать с вашим аккаунтом поиски, настройки уведомлений " +
            "и отметки объявлений (избранное и статусы).\n" +
            "Подтверждайте только если вы сами создали эту ссылку в пульте.",
          {
            inline_keyboard: [
              [
                { text: "✅ Подтвердить", callback_data: `dl_yes:${inspected.requestId}` },
                { text: "❌ Отклонить", callback_data: `dl_no:${inspected.requestId}` }
              ],
              [{ text: "🏠 В меню", callback_data: "menu" }]
            ]
          }
        );
      }
      const message = inspected.status === "expired"
        ? "Срок действия ссылки привязки устройства истёк. Создайте новую ссылку в пульте."
        : inspected.status === "processed"
          ? "Эта заявка на привязку уже обработана. Если нужно привязать устройство заново, создайте новую ссылку в пульте."
          : "Ссылка привязки устройства недействительна. Создайте новую ссылку в пульте.";
      return reply(message, menuKeyboard(scope));
    }
    if (m.document) {
      const waiting = getMeta(db, previewKey) === "waiting";
      const doc = m.document;
      const looksLikeJson = !!doc.file_name?.toLowerCase().endsWith(".json") && (doc.file_size ?? 0) <= MAX;
      const waitingKaspi = legacyPayments && getMeta(db, inputKey) === "subscription:kaspi";
      const isPdf = !!doc.mime_type?.toLowerCase().includes("pdf") ||
        !!doc.file_name?.toLowerCase().endsWith(".pdf");
      // Во время ожидания Kaspi-чека PDF уходит в платёжный сервис, а JSON-перенос
      // по-прежнему обрабатывается как импорт настроек.
      if (!looksLikeJson && waitingKaspi) {
        if (!isPdf) return reply("Пришлите PDF-чек Kaspi, фото или ссылку/текст.");
        return handleKaspiReceipt(scope, {
          kind: "document",
          fileId: doc.file_id,
          fileName: doc.file_name,
          mimeType: doc.mime_type
        }, reply);
      }
      // Файл настроек можно просто прислать в чат, без предварительного /import.
      if (!waiting && !looksLikeJson) {
        return reply("Чтобы продолжить, напишите /start — открою меню.", menuKeyboard(scope));
      }
      try {
        if (!looksLikeJson) throw new Error();
        const file = await api<{ file_path: string; file_size?: number }>("getFile", { file_id: doc.file_id });
        if (!/^documents\/[\w-]+\.json$/i.test(file.file_path) || (file.file_size ?? 0) > MAX) throw new Error();
        const res = await request(`https://api.telegram.org/file/bot${token}/${file.file_path}`, {
          signal: signal(), redirect: "error"
        });
        const data = validateTelegramTransfer(await readDocument(res), mode);
        if (!isCurrent()) return;
        const report = previewTelegramTransfer(db, data, mode, scope);
        setMeta(db, previewKey, JSON.stringify(data));
        return reply(`Новых поисков: ${report.watchlistsAdded}, отметок: ${report.listingStatesApplied}. ` +
          "Настройки уведомлений будут заменены. /confirm_import или /cancel_import");
      } catch (err) {
        if (err instanceof TelegramError) throw err;
        if (isCurrent()) {
          return waiting
            ? reply("Не удалось проверить JSON SWEEP (до 1 МиБ). /cancel_import")
            : reply("Не удалось прочитать настройки из файла. Пришлите sweep-transfer-v1.json до 1 МиБ " +
                "или напишите /start — открою меню.", menuKeyboard(scope));
        }
        return;
      }
    }
    if (!command.startsWith("/")) {
      const pending = getMeta(db, inputKey);
      if (legacyPayments && pending === "subscription:kaspi") {
        return handleKaspiInput(scope, m, reply);
      }
      if (pending === "price:min" || pending === "price:max") {
        return handlePriceInput(scope, pending, m.text ?? "", reply);
      }
      if (pending === "delivery:interval") {
        return handleDeliveryInput(scope, m.text ?? "", reply);
      }
      if (pending === "discount:set") {
        return handleDiscountInput(scope, m.text ?? "", reply);
      }
      if (pending === "quiet:start" || pending === "quiet:end") {
        return handleQuietInput(scope, pending, m.text ?? "", reply);
      }
      if (pending?.startsWith("report_comment:")) {
        return handleReportCommentInput(scope, id, pending.slice("report_comment:".length), m.text ?? "", reply);
      }
      // На любое обычное сообщение отвечаем подсказкой, чтобы бот не выглядел молчащим.
      return reply("Чтобы продолжить, напишите /start — открою меню.", menuKeyboard(scope));
    }
    if (getMeta(db, inputKey)) clearInput(scope);
    switch (cmd) {
      case "/start": {
        if (!extra && (code === "stars" || code === "sub" || code === "subscription")) {
          if (code === "stars") {
            const invoice = createStarsInvoice(db, scope, { now: now() });
            if (!invoice.ok) {
              const view = screen("subscription", scope);
              return reply(`⚠️ ${invoice.error}\n\n${view.text}`, view.reply_markup);
            }
            const view = screen("subscription", scope);
            await reply(view.text, view.reply_markup);
            sendStarsInvoiceMessage(id, invoice.invoice);
            return;
          }
          const view = screen("subscription", scope);
          return reply(view.text, view.reply_markup);
        }
        return reply(MAIN_TEXT, menuKeyboard(scope));
      }
      case "/menu":
      case "/help": return reply(MAIN_TEXT, menuKeyboard(scope));
      case "/status": {
        const view = screen("status", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/searches": {
        const view = screen("searches", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/alerts": {
        const view = screen("alerts", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/favorites": {
        const view = screen("favorites", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/pause":
      case "/resume": {
        patchNotificationSettings(db, { enabled: cmd === "/resume" }, scope);
        return reply(
          cmd === "/resume" ? "Уведомления включены" : "Уведомления приостановлены",
          menuKeyboard(scope)
        );
      }
      case "/fast": {
        const arg = (code ?? "").toLowerCase();
        let next: boolean;
        if (!arg) next = !getFastModeState(db, process.env, scope, now()).enabled;
        else if (["вкл", "on", "1"].includes(arg)) next = true;
        else if (["выкл", "off", "0"].includes(arg)) next = false;
        else return reply("Напишите /fast, чтобы переключить fast-режим, или /fast вкл и /fast выкл.");
        if (!isPaidActive(db, scope, now())) {
          return reply(
            "⚡ Fast-режим доступен только на платном тарифе. Откройте раздел «Подписка», чтобы оформить подписку.",
            menuKeyboard(scope)
          );
        }
        await applyFastMode(next);
        const view = screen("settings", scope);
        return reply(`${next ? "Fast-режим включён" : "Fast-режим выключен"}.\n\n${view.text}`, view.reply_markup);
      }
      case "/settings": {
        const view = screen("settings", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/devices": {
        const view = screen("devices", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/subscription": {
        const view = screen("subscription", scope);
        return reply(view.text, view.reply_markup);
      }
      case "/app": {
        const url = miniAppUrl();
        if (!url) return reply("Мини-приложение ещё не настроено. Укажите публичный HTTPS-адрес сервера синхронизации.");
        return reply("SWEEP (24)", {
          inline_keyboard: [
            [{ text: "🚀 Открыть пульт", web_app: { url } }],
            [{ text: "🏠 В меню", callback_data: "menu" }]
          ]
        });
      }
      case "/export":
        enqueue(async () => {
          if (!(await exportToChat(id))) {
            await api("sendMessage", { chat_id: id, text: "Не удалось создать файл переноса (до 1 МиБ)" })
              .catch(() => undefined);
          }
        });
        return;
      case "/import":
        setMeta(db, previewKey, "waiting");
        return reply("Пришлите файл sweep-transfer-v1.json до 1 МиБ или /cancel_import");
      case "/cancel_import":
        cancelImport(scope);
        return reply("Импорт отменён");
      case "/confirm_import": {
        const raw = getMeta(db, previewKey);
        if (!raw || raw === "waiting") return reply("Сначала отправьте файл через /import");
        try {
          const report = withTransaction(db, () => {
            const result = importTelegramTransfer(db, raw, mode, now(), scope);
            cancelImport(scope);
            return result;
          });
          return reply(`Добавлено поисков: ${report.watchlistsAdded}, применено отметок: ${report.listingStatesApplied}`);
        } catch {
          return reply("Не удалось применить импорт. /cancel_import");
        }
      }
      default:
        return reply("Неизвестная команда. Напишите /start — открою меню.", menuKeyboard(scope));
    }
  }

  async function handleCallback(q: CallbackQuery) {
    // Сначала снимаем «часики» с кнопки, не дожидаясь редактирования сообщения.
    const answer = (text?: string) => {
      const payload = { callback_query_id: q.id, ...(text ? { text: text.slice(0, 200) } : {}) };
      void track(api("answerCallbackQuery", payload).catch(() => undefined));
    };
    const id = q.from?.id;
    const chatId = q.message?.chat?.id;
    if (!id || !Number.isSafeInteger(id) || id <= 0 || q.from?.is_bot ||
        q.message?.chat?.type !== "private" || chatId !== id) {
      answer();
      return;
    }
    if (stop.signal.aborted) return;
    const scope = recordContact(id, q.from);
    const messageId = q.message?.message_id;
    const edit = (text: string, reply_markup?: unknown) => {
      if (messageId == null) return;
      const payload = {
        chat_id: id, message_id: messageId, text: text.slice(0, 4000),
        disable_web_page_preview: true, reply_markup
      };
      enqueue(async () => {
        try {
          await api("editMessageText", payload);
        } catch (err) {
          // «Не изменено» значит, что сообщение на месте и уже показывает нужный экран.
          if (!(err instanceof TelegramError && err.description?.includes("message is not modified"))) return;
        }
        // Нажатие могло прийти по старому сообщению: убираем другие экраны бота,
        // чтобы не копить в чате несколько меню одновременно.
        const previous = readScreenIds(scope).filter((screenId) => screenId !== messageId);
        for (const screenId of previous) await deleteScreenMessage(id, screenId);
        writeScreenIds(scope, [messageId]);
      });
    };
    clearInput(scope);
    const action = q.data ?? "";
    if (!legacyPayments &&
        (action === "sub:usdt" || action === "sub:usdt:new" || action === "sub:usdt:check" || action === "sub:kaspi")) {
      answer("Доступна оплата Telegram Stars");
      const view = screen("subscription", scope);
      edit(`ℹ️ Оплата доступна через Telegram Stars.\n\n${view.text}`, view.reply_markup);
      return;
    }
    const reportCallback = parseListingReportCallback(action);
    if (reportCallback || action.startsWith("rpt:") || action.startsWith("rptc:")) {
      if (!reportCallback) {
        answer("Жалоба не найдена");
        edit("⚠️ Некорректная команда жалобы.", menuOnlyKeyboard());
        return;
      }
      if (!reportCallback.listingId || reportCallback.listingId.length > 200) {
        answer("Объявление не найдено");
        edit("⚠️ Объявление не найдено", menuOnlyKeyboard());
        return;
      }
      if (reportCallback.kind === "menu") {
        const row = getListingRow(db, reportCallback.listingId);
        if (!row) {
          answer("Объявление не найдено");
          edit("⚠️ Объявление не найдено или уже удалено.", menuOnlyKeyboard());
          return;
        }
        const title = row.title.length > 200 ? `${row.title.slice(0, 199)}…` : row.title;
        answer("Выберите причину");
        edit(
          `🚩 Пожаловаться на объявление\n${title}\n${formatPrice(row.price)} ₸ · ${row.city}\n\nВыберите причину:`,
          reportReasonKeyboard(reportCallback.listingId)
        );
        return;
      }
      if (reportCallback.kind === "comment") {
        if (!isListingReportReason(reportCallback.reason)) {
          answer("Неизвестная причина жалобы");
          edit("⚠️ Укажите причину жалобы из списка", menuOnlyKeyboard());
          return;
        }
        setMeta(db, profileKey(K.input, scope), `report_comment:${reportCallback.reason}:${reportCallback.listingId}`);
        answer("Жду комментарий");
        edit(
          "✏️ Комментарий к жалобе\nНапишите, что не так с объявлением (до 500 символов), или «отмена».",
          { inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "menu" }]] }
        );
        return;
      }
      const existing = getListingReportForUser(db, reportCallback.listingId, scope);
      const res = createOrUpdateListingReport(db, {
        listingId: reportCallback.listingId,
        userId: id,
        reason: reportCallback.reason,
        comment: existing?.comment ?? undefined,
        now: now()
      });
      if (!res.ok) {
        answer(res.error);
        edit(`⚠️ ${res.error}`, menuOnlyKeyboard());
        return;
      }
      answer(res.created ? "Жалоба отправлена" : "Жалоба обновлена");
      await notifyOwnerReport(res.report, res.created);
      edit(reportResultText(res.report, res.created), reportResultKeyboard(res.report));
      return;
    }
    if (action.startsWith("dl_yes:") || action.startsWith("dl_no:")) {
      const approve = action.startsWith("dl_yes:");
      const requestId = action.slice(action.indexOf(":") + 1);
      if (!DEVICE_REQUEST_ID_RE.test(requestId)) {
        answer("Заявка не найдена");
        return;
      }
      const info = { username: q.from?.username ?? null, firstName: q.from?.first_name ?? null };
      const res = approve
        ? confirmDeviceLink(db, requestId, id, info, now())
        : denyDeviceLink(db, requestId, id, info, now());
      if (res.ok) {
        if (approve) {
          answer("Устройство привязано");
          edit(
            `✅ Устройство «${res.deviceName}» (${devicePlatformLabel(res.platform)}) привязано к вашему Telegram-аккаунту.\n` +
              "Откройте пульт на устройстве — синхронизация запустится по кнопке «Синхронизировать» " +
              "или автоматически в течение 30 секунд.",
            {
              inline_keyboard: [
                [{ text: "💻 Подключенные устройства", callback_data: "devices" }],
                [{ text: "🏠 В меню", callback_data: "menu" }]
              ]
            }
          );
        } else {
          answer("Привязка отклонена");
          edit("❌ Привязка устройства отклонена. Пульт не получит доступ к вашему аккаунту.", {
            inline_keyboard: [[{ text: "🏠 В меню", callback_data: "menu" }]]
          });
        }
        return;
      }
      const reason = res.reason === "expired"
        ? "Срок действия ссылки истёк. Создайте новую ссылку в пульте."
        : res.reason === "processed"
          ? "Заявка уже обработана."
          : res.reason === "forbidden"
            ? "Нет доступа к заявке."
            : "Заявка не найдена или уже обработана.";
      answer(reason);
      edit(`⚠️ ${reason}`, { inline_keyboard: [[{ text: "🏠 В меню", callback_data: "menu" }]] });
      return;
    }
    if (action.startsWith("dl_rev:")) {
      const deviceId = action.slice("dl_rev:".length);
      if (!DEVICE_ID_RE.test(deviceId)) {
        answer("Устройство не найдено");
        return;
      }
      const revoked = revokeDevice(db, deviceId, scope);
      const view = screen("devices", scope);
      answer(revoked ? "Устройство отвязано" : "Устройство уже отвязано");
      edit(
        `${revoked ? "🗑 Устройство отвязано, доступ пульта отозван." : "Устройство не найдено."}\n\n${view.text}`,
        view.reply_markup
      );
      return;
    }
    if (action === "pair_new") {
      try {
        const created = createDevicePairCode(db, String(id), now());
        const serverOrigin = pairServerOrigin();
        answer("Код создан");
        edit(
          "➕ Подключить устройство\n\n" +
            `Код: ${created.code}\n` +
            `Действует до ${formatDeviceDate(created.expiresAt)} (10 минут). Код одноразовый.\n\n` +
            "На компьютере откройте SWEEP → «Настройки» → «Telegram и очередь»" +
            (serverOrigin
              ? " и введите код в поле «Код из бота».\n" +
                `Адрес сервера синхронизации:\n${serverOrigin}`
              : ", укажите адрес сервера синхронизации и введите код в поле «Код из бота»."),
          {
            inline_keyboard: [
              [{ text: "🔄 Новый код", callback_data: "pair_new" }],
              [{ text: "💻 Подключенные устройства", callback_data: "devices" }],
              [{ text: "🏠 В меню", callback_data: "menu" }]
            ]
          }
        );
      } catch {
        answer("Не удалось создать код");
        edit("⚠️ Не удалось создать код подключения. Попробуйте ещё раз.", {
          inline_keyboard: [[{ text: "🏠 В меню", callback_data: "menu" }]]
        });
      }
      return;
    }
    if (legacyPayments && (action === "sub:usdt" || action === "sub:usdt:new")) {
      const rotate = action === "sub:usdt:new";
      const res = createUsdtInvoice(db, scope, { now: now(), rotate });
      if (!res.ok) {
        answer(res.error);
        const view = screen("subscription", scope);
        edit(`⚠️ ${res.error}\n\n${view.text}`, view.reply_markup);
        return;
      }
      if (!res.reused) {
        try {
          await opts.onSubscriptionChanged?.();
        } catch {
          // хук фоновых контуров не должен ломать показ счёта
        }
      }
      answer(rotate ? "Новый счёт USDT создан" : "Счёт USDT готов");
      edit(usdtPromptText(res.invoice), usdtKeyboard(res.invoice));
      return;
    }
    if (legacyPayments && action === "sub:usdt:check") {
      answer("Проверяю оплату USDT…");
      try {
        const res = await checkUsdtPayment(db, scope, {
          now: now(),
          fetchImpl: opts.usdtFetchImpl,
          apiKey: opts.usdtApiKey
        });
        if (res.status === "paid") {
          try {
            await opts.onSubscriptionChanged?.();
          } catch {
            // активация уже в базе; хук лишь будит фоновые контуры
          }
          answer("Оплата USDT получена");
          const view = screen("subscription", scope);
          edit(`✅ Оплата USDT получена — подписка продлена.\n\n${view.text}`, view.reply_markup);
          return;
        }
        if (res.invoice) {
          answer(res.status === "pending" ? "Перевод пока не найден" : "Счёт не активен");
          edit(usdtPromptText(res.invoice, res.message), usdtKeyboard(res.invoice));
          return;
        }
        answer("Активного счёта нет");
        edit(`⚠️ ${res.message}`, {
          inline_keyboard: [
            [{ text: `💵 Создать счёт USDT (${formatUsdtAmount(getSubscriptionState(db, scope, now()).price.usdt)})`, callback_data: "sub:usdt" }],
            [{ text: "⬅️ Назад к подписке", callback_data: "subscription" }, { text: "🏠 В меню", callback_data: "menu" }]
          ]
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Не удалось проверить оплату USDT";
        answer("Ошибка проверки");
        edit(`⚠️ ${message}`, {
          inline_keyboard: [
            [{ text: "🔄 Проверить ещё раз", callback_data: "sub:usdt:check" }],
            [{ text: "⬅️ Назад к подписке", callback_data: "subscription" }, { text: "🏠 В меню", callback_data: "menu" }]
          ]
        });
      }
      return;
    }
    if (action === "sub:stars") {
      const invoice = createStarsInvoice(db, scope, { now: now() });
      if (!invoice.ok) {
        const view = screen("subscription", scope);
        answer(invoice.error);
        edit(`⚠️ ${invoice.error}\n\n${view.text}`, view.reply_markup);
        return;
      }
      answer("Счёт Stars отправлен");
      sendStarsInvoiceMessage(id, invoice.invoice);
      return;
    }
    if (legacyPayments && action === "sub:kaspi") {
      setMeta(db, profileKey(K.input, scope), "subscription:kaspi");
      answer("Жду чек Kaspi");
      edit(kaspiPromptText(scope), {
        inline_keyboard: [
          [{ text: "⬅️ Назад", callback_data: "subscription" }],
          [{ text: "🏠 В меню", callback_data: "menu" }]
        ]
      });
      return;
    }
    if (action === "price:min" || action === "price:max") {
      setMeta(db, profileKey(K.input, scope), action);
      answer("Жду число");
      edit(pricePrompt(action), {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "price" }]]
      });
      return;
    }
    if (action === "price:reset") {
      const res = patchNotificationSettings(db, { minPrice: null, maxPrice: null }, scope);
      const view = screen("price", scope);
      answer(res.ok ? "Цена сброшена" : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action === "delivery:instant" || action === "delivery:digest") {
      const nextMode = action === "delivery:digest" ? "digest" : "instant";
      const res = patchNotificationSettings(db, { mode: nextMode }, scope);
      const view = screen("delivery", scope);
      answer(res.ok ? (nextMode === "digest" ? "Дайджест" : "Сразу") : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action === "delivery:interval") {
      setMeta(db, profileKey(K.input, scope), "delivery:interval");
      answer("Жду число минут");
      edit(deliveryPrompt(), {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "delivery" }]]
      });
      return;
    }
    if (action === "discount:set") {
      setMeta(db, profileKey(K.input, scope), "discount:set");
      answer("Жду число процентов");
      edit(discountPrompt(), {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "discount" }]]
      });
      return;
    }
    if (action === "discount:reset") {
      const res = patchNotificationSettings(db, { minDiscountPct: null }, scope);
      const view = screen("discount", scope);
      answer(res.ok ? "Порог скидки сброшен" : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action === "quiet:toggle") {
      const current = getNotificationSettings(db, scope).quietHours.enabled;
      const next = !current;
      const res = patchNotificationSettings(db, { quietHours: { enabled: next } }, scope);
      const view = screen("quiet", scope);
      const done = next ? "Тихие часы включены" : "Тихие часы выключены";
      answer(res.ok ? done : res.error);
      edit(res.ok ? `${done}\n\n${view.text}` : `⚠️ ${res.error}\n\n${view.text}`, view.reply_markup);
      return;
    }
    if (action === "quiet:start" || action === "quiet:end") {
      setMeta(db, profileKey(K.input, scope), action);
      answer("Жду время");
      edit(quietPrompt(action), {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "quiet" }]]
      });
      return;
    }
    if (action === "fast_mode") {
      if (!isPaidActive(db, scope, now())) {
        const text = "⚡ Fast-режим доступен только на платном тарифе. Оформите подписку в разделе «Подписка».";
        const view = screen("settings", scope);
        answer("Нужен платный тариф");
        edit(`${text}\n\n${view.text}`, view.reply_markup);
        return;
      }
      const next = !getFastModeState(db, process.env, scope, now()).enabled;
      await applyFastMode(next);
      const text = next ? "Fast-режим включён" : "Fast-режим выключен";
      const view = screen("settings", scope);
      answer(text);
      edit(`${text}\n\n${view.text}`, view.reply_markup);
      return;
    }
    if (action === "filter:all" || action === "filter:deals") {
      const res = patchNotificationSettings(db, { filter: action === "filter:deals" ? "deals" : "all" }, scope);
      const view = screen("notify_filter", scope);
      answer(res.ok ? (action === "filter:deals" ? "Только выгодные" : "Все уведомления") : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action.startsWith("city:")) {
      const slug = action.slice("city:".length);
      let city: string | null;
      if (slug === "all") {
        city = null;
      } else {
        const found = cityBySlug.get(slug);
        if (!found) {
          answer("Город не найден");
          return;
        }
        city = found.name;
      }
      const res = patchNotificationSettings(db, { city }, scope);
      const view = screen("city", scope);
      answer(res.ok ? (city ? `Город: ${city}` : "Все города") : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action === "pause" || action === "resume") {
      patchNotificationSettings(db, { enabled: action === "resume" }, scope);
      const text = action === "resume" ? "Уведомления включены" : "Уведомления приостановлены";
      const view = screen("settings", scope);
      answer(text);
      edit(`${text}\n\n${view.text}`, view.reply_markup);
      return;
    }
    if (action === "export") {
      answer("Готовлю файл…");
      enqueue(async () => {
        if (!(await exportToChat(id))) {
          await api("sendMessage", { chat_id: id, text: "Не удалось создать файл переноса (до 1 МиБ)" })
            .catch(() => undefined);
        }
      });
      return;
    }
    if (action === "import") {
      setMeta(db, profileKey(K.preview, scope), "waiting");
      answer("Жду файл");
      edit("📥 Импорт данных\nПришлите сюда файл sweep-transfer-v1.json до 1 МиБ. " +
        "После подтверждения добавятся новые поиски и обновятся настройки уведомлений.", {
        inline_keyboard: [[{ text: "🏠 В меню", callback_data: "menu" }]]
      });
      return;
    }
    if (action === "menu") {
      answer();
      edit(MAIN_TEXT, menuKeyboard(scope));
      return;
    }
    const view = screen(action, scope);
    answer();
    edit(view.text, view.reply_markup);
  }

  async function poll() {
    let delay = 0;
    try {
      let offset = Number(getMeta(db, offsetKey));
      const startedAt = now();
      // Long polling: Telegram сам возвращает ответ сразу при новом сообщении и держит
      // запрос до 25 с, если обновлений нет. Это один запрос раз в ~25 с вместо
      // коротких опросов каждые полсекунды — меньше нагрузки на сеть и никаких
      // ложных таймаутов на медленном мобильном соединении.
      const updates = await api<Update[]>("getUpdates", {
        offset, timeout: 25, allowed_updates: ["message", "callback_query", "pre_checkout_query"]
      });
      // Пустой ответ, пришедший почти мгновенно (например, прокси/сеть вернули
      // ответ раньше сервера), не должен превращаться в плотный цикл запросов.
      if (updates.length) delay = 0;
      else if (now() - startedAt < 1_000) delay = 250;
      for (const update of updates) {
        stop.signal.throwIfAborted();
        if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) continue;
        try {
          if (update.message) await handle(update.message);
          else if (update.pre_checkout_query) await handlePreCheckout(update.pre_checkout_query);
          else if (update.successful_payment) {
            await handleSuccessfulPayment(
              update.successful_payment,
              update.successful_payment.from?.id,
              update.successful_payment.from
            );
          } else if (update.callback_query) await handleCallback(update.callback_query);
        } catch (error) {
          if (stop.signal.aborted) return;
          if (error instanceof TelegramError && [401, 409, 429].includes(error.status)) {
            if (error.status === 429) setMeta(db, offsetKey, String(update.update_id + 1));
            throw error;
          }
          opts.log?.("[telegram] Не удалось обработать сообщение");
        }
        stop.signal.throwIfAborted();
        offset = update.update_id + 1;
        setMeta(db, offsetKey, String(offset));
      }
      failures = 0;
      if (getMeta(db, K.error)) db.prepare("DELETE FROM meta WHERE key=?").run(K.error);
    } catch (err) {
      if (stop.signal.aborted) return;
      const status = err instanceof TelegramError ? err.status : 0;
      const message = status === 401 ? "401: токен отклонён" :
        status === 409 ? "409: конфликт опроса или активен webhook" :
        status === 429 ? "429: превышен лимит Telegram" : "Ошибка соединения с Telegram";
      if (getMeta(db, K.error) !== message) {
        setMeta(db, K.error, message);
        const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
        const detail = err instanceof TelegramError
          ? `HTTP ${err.status}${err.retryAfter ? ` retry_after=${err.retryAfter}` : ""}`
          : `${(err as Error)?.name ?? "Error"}: ${(err as Error)?.message ?? ""}${cause ? ` (${cause.code ?? cause.message ?? ""})` : ""}`;
        opts.log?.(`[telegram] ${message}${detail ? ` [${detail}]` : ""}`);
      }
      if (status === 401) return;
      // При обрыве связи не уходим в долгий backoff: после восстановления сети
      // бот снова начинает принимать нажатия максимум через 5 секунд.
      delay = Math.min(3_000, 300 * 2 ** Math.min(failures++, 4));
      if (status === 409) delay = Math.max(delay, 30_000);
      if (err instanceof TelegramError && status === 429 && err.retryAfter && Number.isFinite(err.retryAfter)) {
        delay = retryDelay(err.retryAfter);
      }
    }
    if (!stop.signal.aborted) {
      timer = setTimeout(run, delay);
      timer.unref?.();
    }
  }

  async function syncMenuButton() {
    const url = miniAppUrl();
    await api("setChatMenuButton", {
      menu_button: url ? { type: "web_app", text: "App", web_app: { url } } : { type: "default" }
    }).catch(() => undefined);
    const owner = Number(getMeta(db, K.owner));
    if (Number.isSafeInteger(owner) && owner > 0) {
      // Убираем индивидуальную кнопку, которую прежняя версия ставила владельцу.
      await api("setChatMenuButton", {
        chat_id: owner, menu_button: { type: "default" }
      }).catch(() => undefined);
    }
  }

  function run() {
    task = poll().catch(() => { opts.log?.("[telegram] Опрос остановлен из-за внутренней ошибки"); });
  }

  return {
    start() {
      if (started || !token || stop.signal.aborted) return;
      started = true;
      void api("setMyCommands", { commands: COMMANDS }).catch(() => undefined);
      // Постоянная кнопка Mini App рядом с полем ввода: пульт открывается в один тап,
      // без ручного ввода /app.
      void syncMenuButton();
      run();
    },
    stop() {
      clearTimeout(timer);
      stop.abort();
    },
    async whenIdle() {
      await task;
      await outbox;
      while (inflight.size) await Promise.allSettled([...inflight]);
      await outbox;
    }
  };
}
