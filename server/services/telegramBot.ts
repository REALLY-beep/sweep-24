import { setTimeout as wait } from "node:timers/promises";
import {
  DEVICE_ID_RE,
  DEVICE_LINK_START_PREFIX,
  DEVICE_PAIR_LINK_PARAM,
  DEVICE_REQUEST_ID_RE,
  devicePlatformLabel
} from "../../shared/devices";
import { NOTIFICATION_LIMITS } from "../../shared/notifications";
import { TELEGRAM_META as K, TELEGRAM_TRANSFER_MAX_BYTES as MAX } from "../../shared/telegram";
import { getMeta, setMeta, withTransaction, type Db } from "../db";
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
import { DEFAULT_PROFILE_ID, ensureUserProfile, resolveUserId } from "./profiles";
import { getAlerts, getStats, getWatchlists, searchListings } from "./queries";
import { consumeTelegramPairingCode, fingerprint, getTelegramToken, type SecretCipher } from "./telegramConnection";
import {
  exportTelegramTransfer, importTelegramTransfer, previewTelegramTransfer, TRANSFER_FILENAME, validateTelegramTransfer
} from "./telegramTransfer";

interface BotOptions {
  mode: "demo" | "olx";
  secretCipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
  /** Вызывается после переключения fast-режима из бота (runtime будит циклы и диспетчер). */
  onFastModeChanged?: () => void | Promise<void>;
}

interface TelegramSender {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

interface Message {
  from?: TelegramSender;
  chat?: { type: string; id: number };
  text?: string;
  document?: { file_id: string; file_size?: number; file_name?: string };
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
interface Update { update_id: number; message?: Message; callback_query?: CallbackQuery }

class TelegramError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number) {
    super("Ошибка Telegram");
  }
}

function retryDelay(seconds: number) {
  return Math.min(2_147_483_647, Math.max(1000, seconds * 1000));
}

const MAIN_TEXT = "⛭ SWEEP (24) · пульт перехвата OLX.kz\nВыберите раздел.";
const COMMANDS = [
  { command: "start", description: "Меню" },
  { command: "status", description: "Статус и поиски" },
  { command: "alerts", description: "Сигналы и избранное" },
  { command: "settings", description: "Настройки" },
  { command: "devices", description: "Подключенные устройства" },
  { command: "fast", description: "Fast-режим" },
  { command: "help", description: "Меню и команды" }
];

function formatPrice(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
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
      ok: boolean; result: T; error_code?: number; parameters?: { retry_after?: number }
    } | null;
    stop.signal.throwIfAborted();
    if (!response.ok || !body?.ok) {
      const status = body?.error_code ?? response.status;
      const seconds = body?.parameters?.retry_after ?? Number(response.headers?.get("retry-after"));
      // Повторяем ответ, а не команду: импорт уже мог завершиться.
      if (method !== "getUpdates" && retry && status === 429) {
        await wait(retryDelay(seconds || 1), undefined, { signal: stop.signal });
        return api<T>(method, payload, false);
      }
      throw new TelegramError(status, seconds);
    }
    return body.result;
  }

  function profileKey(key: string, scope: string) {
    return scope === DEFAULT_PROFILE_ID ? key : `${key}:${scope}`;
  }

  function fastModeLine(): string {
    return `Fast-режим: ${getFastModeState(db).enabled ? "вкл" : "выкл"} (общий для пульта и бота)`;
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

  function menuKeyboard() {
    return {
      inline_keyboard: [
        [{ text: "📊 Статус", callback_data: "status" }, { text: "🔔 Сигналы", callback_data: "alerts" }],
        [{ text: "⚙️ Настройки", callback_data: "settings" }],
        [{ text: "💻 Подключенные устройства", callback_data: "devices" }]
      ]
    };
  }

  function sectionKeyboard(section: string, scope: string) {
    const url = miniAppUrl();
    const rows: unknown[][] = [];
    const nav: unknown[] = [];
    if (section) nav.push({ text: "🔄 Обновить", callback_data: section });
    const back = section === "searches" ? "status"
      : section === "favorites" ? "alerts"
      : section === "devices" ? "settings" : null;
    if (back) nav.push({ text: "⬅️ Назад", callback_data: back });
    if (nav.length) rows.push(nav);
    if (section === "status") {
      rows.push([{ text: "🔎 Поиски", callback_data: "searches" }]);
      if (url) rows.push([{ text: "🚀 Открыть пульт", web_app: { url } }]);
    }
    if (section === "alerts") {
      rows.push([{ text: "⭐ Избранное", callback_data: "favorites" }]);
    }
    if (section === "settings") {
      const s = getNotificationSettings(db, scope);
      rows.push([{ text: "🔔 Какие уведомления", callback_data: "notify_filter" }]);
      rows.push([{ text: "💰 Цена", callback_data: "price" }]);
      rows.push([{
        text: `⚡ Fast-режим: ${getFastModeState(db).enabled ? "вкл" : "выкл"}`,
        callback_data: "fast_mode"
      }]);
      rows.push([
        s.enabled
          ? { text: "⏸ Пауза", callback_data: "pause" }
          : { text: "▶️ Включить", callback_data: "resume" }
      ]);
      rows.push([{ text: "💻 Подключенные устройства", callback_data: "devices" }]);
      rows.push([{ text: "📤 Экспорт", callback_data: "export" }, { text: "📥 Импорт", callback_data: "import" }]);
    }
    if (section === "devices") {
      rows.push([{ text: "➕ Подключить устройство", callback_data: "pair_new" }]);
      for (const device of listDevices(db, scope).slice(0, 10)) {
        const shortName = device.name.length > 28 ? `${device.name.slice(0, 27)}…` : device.name;
        rows.push([{ text: `🗑 Отвязать: ${shortName}`, callback_data: `dl_rev:${device.id}` }]);
      }
    }
    rows.push([{ text: "⬅️ В меню", callback_data: "menu" }]);
    return { inline_keyboard: rows };
  }

  function filterKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    return {
      inline_keyboard: [
        [{ text: `${s.filter === "all" ? "✓ " : ""}Все`, callback_data: "filter:all" }],
        [{ text: `${s.filter === "deals" ? "✓ " : ""}Только выгодные`, callback_data: "filter:deals" }],
        [{ text: "⬅️ Назад", callback_data: "settings" }, { text: "⬅️ В меню", callback_data: "menu" }]
      ]
    };
  }

  function priceKeyboard(scope: string) {
    const s = getNotificationSettings(db, scope);
    return {
      inline_keyboard: [
        [{ text: `От: ${s.minPrice == null ? "без ограничения" : `${formatPrice(s.minPrice)} ₸`}`, callback_data: "price:min" }],
        [{ text: `До: ${s.maxPrice == null ? "без ограничения" : `${formatPrice(s.maxPrice)} ₸`}`, callback_data: "price:max" }],
        [{ text: "♻️ Сбросить цену", callback_data: "price:reset" }],
        [{ text: "⬅️ Назад", callback_data: "settings" }, { text: "⬅️ В меню", callback_data: "menu" }]
      ]
    };
  }

  const listText = (items: { title: string; price: number; city: string; previousPrice?: number | null }[]) =>
    items.map(formatListingLine).join("\n") || "Пока пусто";

  function statusText(scope: string) {
    const s = getStats(db, mode, now(), scope);
    return `${mode.toUpperCase()} · Объявлений: ${s.listingsTotal}, активных поисков: ${s.watchlistsActive}, ` +
      `сигналов за сутки: ${s.alerts24h}, в очереди: ${s.notificationsPending}\n${fastModeLine()}`;
  }

  function searchesText(scope: string) {
    return getWatchlists(db, scope).map(w => `${w.active ? "●" : "○"} ${w.name}`).join("\n") || "Нет поисков";
  }

  function alertsText(scope: string) {
    return listText(getAlerts(db, 10, scope).map(a => a.listing));
  }

  function favoritesText(scope: string) {
    return listText(searchListings(db, { favorite: true, limit: 10, now: now() }, scope).items);
  }

  function priceRangeText(s: ReturnType<typeof getNotificationSettings>): string {
    if (s.minPrice == null && s.maxPrice == null) return "без ограничений";
    if (s.minPrice != null && s.maxPrice != null) {
      return `от ${formatPrice(s.minPrice)} до ${formatPrice(s.maxPrice)} ₸`;
    }
    if (s.minPrice != null) return `от ${formatPrice(s.minPrice)} ₸`;
    return `до ${formatPrice(s.maxPrice as number)} ₸`;
  }

  function settingsText(scope: string) {
    const s = getNotificationSettings(db, scope);
    const q = s.quietHours;
    return `Уведомления: ${s.enabled ? "вкл" : "выкл"} · ${s.mode === "instant" ? "сразу" : `каждые ${s.digestMinutes} мин`}\n` +
      `Какие: ${s.filter === "deals" ? "только выгодные" : "все"}\n` +
      `Цена: ${priceRangeText(s)}\n` +
      `Тихие часы: ${q.enabled ? `${q.start}–${q.end}` : "выкл"}\n` +
      fastModeLine();
  }

  function filterText(scope: string) {
    const s = getNotificationSettings(db, scope);
    return `🔔 Какие уведомления\nСейчас: ${s.filter === "deals" ? "только выгодные" : "все"}\n\n` +
      "«Все» — любые новые совпадения с поисками.\n" +
      "«Только выгодные» — лоты с вердиктом «выгодный» и предупреждения «проверь».";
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

  function pairLink(code: string): string | null {
    const base = miniAppUrl();
    if (!base) return null;
    try {
      const url = new URL(base);
      url.hash = `${DEVICE_PAIR_LINK_PARAM}=${code}`;
      return url.toString();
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
      case "notify_filter": return { text: filterText(scope), reply_markup: filterKeyboard(scope) };
      case "price": return { text: priceText(scope), reply_markup: priceKeyboard(scope) };
      default: return { text: MAIN_TEXT, reply_markup: menuKeyboard() };
    }
  }

  function clearInput(scope: string) {
    db.prepare("DELETE FROM meta WHERE key=?").run(profileKey(K.input, scope));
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
    const reply = (text: string, reply_markup?: unknown) => {
      const payload = {
        chat_id: id, text: text.slice(0, 4000), disable_web_page_preview: true, reply_markup
      };
      enqueue(() => api("sendMessage", payload).catch(() => undefined));
      return Promise.resolve();
    };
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
              [{ text: "⬅️ В меню", callback_data: "menu" }]
            ]
          }
        );
      }
      const message = inspected.status === "expired"
        ? "Срок действия ссылки привязки устройства истёк. Создайте новую ссылку в пульте."
        : inspected.status === "processed"
          ? "Эта заявка на привязку уже обработана. Если нужно привязать устройство заново, создайте новую ссылку в пульте."
          : "Ссылка привязки устройства недействительна. Создайте новую ссылку в пульте.";
      return reply(message, menuKeyboard());
    }
    if (m.document) {
      const waiting = getMeta(db, previewKey) === "waiting";
      const doc = m.document;
      const looksLikeJson = !!doc.file_name?.toLowerCase().endsWith(".json") && (doc.file_size ?? 0) <= MAX;
      // Файл настроек можно просто прислать в чат, без предварительного /import.
      if (!waiting && !looksLikeJson) {
        return reply("Чтобы продолжить, напишите /start — открою меню.", menuKeyboard());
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
                "или напишите /start — открою меню.", menuKeyboard());
        }
        return;
      }
    }
    if (!command.startsWith("/")) {
      const pending = getMeta(db, inputKey);
      if (pending === "price:min" || pending === "price:max") {
        return handlePriceInput(scope, pending, m.text ?? "", reply);
      }
      // На любое обычное сообщение отвечаем подсказкой, чтобы бот не выглядел молчащим.
      return reply("Чтобы продолжить, напишите /start — открою меню.", menuKeyboard());
    }
    if (getMeta(db, inputKey)) clearInput(scope);
    switch (cmd) {
      case "/start":
      case "/menu":
      case "/help": return reply(MAIN_TEXT, menuKeyboard());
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
        return reply(cmd === "/resume" ? "Уведомления включены" : "Уведомления приостановлены", menuKeyboard());
      }
      case "/fast": {
        const arg = (code ?? "").toLowerCase();
        const current = getFastModeState(db).enabled;
        let next: boolean;
        if (!arg) next = !current;
        else if (["вкл", "on", "1"].includes(arg)) next = true;
        else if (["выкл", "off", "0"].includes(arg)) next = false;
        else return reply("Напишите /fast, чтобы переключить fast-режим, или /fast вкл и /fast выкл.");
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
      case "/app": {
        const url = miniAppUrl();
        if (!url) return reply("Мини-приложение ещё не настроено. Укажите публичный HTTPS-адрес сервера синхронизации.");
        return reply("SWEEP (24)", { inline_keyboard: [[{ text: "🚀 Открыть пульт", web_app: { url } }]] });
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
        return reply("Неизвестная команда. Напишите /start — открою меню.", menuKeyboard());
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
      enqueue(() => api("editMessageText", payload).catch(() => undefined));
    };
    clearInput(scope);
    const action = q.data ?? "";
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
                [{ text: "⬅️ В меню", callback_data: "menu" }]
              ]
            }
          );
        } else {
          answer("Привязка отклонена");
          edit("❌ Привязка устройства отклонена. Пульт не получит доступ к вашему аккаунту.", {
            inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "menu" }]]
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
      edit(`⚠️ ${reason}`, { inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "menu" }]] });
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
        const link = pairLink(created.code);
        answer("Код создан");
        edit(
          "➕ Подключить устройство\n\n" +
            `Код: ${created.code}\n` +
            `Действует до ${formatDeviceDate(created.expiresAt)} (10 минут). Код одноразовый.\n\n` +
            "На компьютере откройте SWEEP → «Настройки» → «Telegram и очередь», укажите адрес сервера " +
            "синхронизации и введите код в поле «Код из бота». " +
            (link
              ? `Либо вставьте на ПК ссылку:\n${link}`
              : "Если бот показывает ссылку — её можно вставить целиком."),
          {
            inline_keyboard: [
              [{ text: "🔄 Новый код", callback_data: "pair_new" }],
              [{ text: "💻 Подключенные устройства", callback_data: "devices" }],
              [{ text: "⬅️ В меню", callback_data: "menu" }]
            ]
          }
        );
      } catch {
        answer("Не удалось создать код");
        edit("⚠️ Не удалось создать код подключения. Попробуйте ещё раз.", {
          inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "menu" }]]
        });
      }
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
    if (action === "fast_mode") {
      const next = !getFastModeState(db).enabled;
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
        inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "menu" }]]
      });
      return;
    }
    if (action === "menu") {
      answer();
      edit(MAIN_TEXT, menuKeyboard());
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
        offset, timeout: 25, allowed_updates: ["message", "callback_query"]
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
          else if (update.callback_query) await handleCallback(update.callback_query);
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
