import { setTimeout as wait } from "node:timers/promises";
import { NOTIFICATION_LIMITS } from "../../shared/notifications";
import { TELEGRAM_META as K, TELEGRAM_TRANSFER_MAX_BYTES as MAX } from "../../shared/telegram";
import { getMeta, setMeta, withTransaction, type Db } from "../db";
import { getNotificationSettings, patchNotificationSettings } from "./notifications";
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
}

interface Message {
  from?: { id: number; is_bot?: boolean };
  chat?: { type: string; id: number };
  text?: string;
  document?: { file_id: string; file_size?: number; file_name?: string };
}
interface CallbackQuery {
  id: string;
  from?: { id?: number; is_bot?: boolean };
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
  { command: "help", description: "Меню и команды" }
];

function formatPrice(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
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
    const timeout = method === "getUpdates" ? 4_000 : method === "sendDocument" ? 25_000 : 8_000;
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

  function cancelImport() {
    db.prepare("DELETE FROM meta WHERE key=?").run(K.preview);
  }

  const miniAppUrl = () => {
    const url = getMeta(db, K.mini);
    return url?.startsWith("https://") ? url : null;
  };

  function menuKeyboard() {
    return {
      inline_keyboard: [
        [{ text: "📊 Статус", callback_data: "status" }, { text: "🔔 Сигналы", callback_data: "alerts" }],
        [{ text: "⚙️ Настройки", callback_data: "settings" }]
      ]
    };
  }

  function sectionKeyboard(section?: string) {
    const url = miniAppUrl();
    const rows: unknown[][] = [];
    const nav: unknown[] = [];
    if (section) nav.push({ text: "🔄 Обновить", callback_data: section });
    const back = section === "searches" ? "status" : section === "favorites" ? "alerts" : null;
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
      const s = getNotificationSettings(db);
      rows.push([{ text: "🔔 Какие уведомления", callback_data: "notify_filter" }]);
      rows.push([{ text: "💰 Цена", callback_data: "price" }]);
      rows.push([
        s.enabled
          ? { text: "⏸ Пауза", callback_data: "pause" }
          : { text: "▶️ Включить", callback_data: "resume" }
      ]);
      rows.push([{ text: "📤 Экспорт", callback_data: "export" }, { text: "📥 Импорт", callback_data: "import" }]);
    }
    rows.push([{ text: "⬅️ В меню", callback_data: "menu" }]);
    return { inline_keyboard: rows };
  }

  function filterKeyboard() {
    const s = getNotificationSettings(db);
    return {
      inline_keyboard: [
        [{ text: `${s.filter === "all" ? "✓ " : ""}Все`, callback_data: "filter:all" }],
        [{ text: `${s.filter === "deals" ? "✓ " : ""}Только выгодные`, callback_data: "filter:deals" }],
        [{ text: "⬅️ Назад", callback_data: "settings" }, { text: "⬅️ В меню", callback_data: "menu" }]
      ]
    };
  }

  function priceKeyboard() {
    const s = getNotificationSettings(db);
    return {
      inline_keyboard: [
        [{ text: `От: ${s.minPrice == null ? "без ограничения" : `${formatPrice(s.minPrice)} ₸`}`, callback_data: "price:min" }],
        [{ text: `До: ${s.maxPrice == null ? "без ограничения" : `${formatPrice(s.maxPrice)} ₸`}`, callback_data: "price:max" }],
        [{ text: "♻️ Сбросить цену", callback_data: "price:reset" }],
        [{ text: "⬅️ Назад", callback_data: "settings" }, { text: "⬅️ В меню", callback_data: "menu" }]
      ]
    };
  }

  const listText = (items: { title: string; price: number; city: string }[]) =>
    items.map(l => `${l.title} · ${l.price} ₸ · ${l.city}`).join("\n") || "Пока пусто";

  function statusText() {
    const s = getStats(db, mode, now());
    return `${mode.toUpperCase()} · Объявлений: ${s.listingsTotal}, активных поисков: ${s.watchlistsActive}, ` +
      `сигналов за сутки: ${s.alerts24h}, в очереди: ${s.notificationsPending}`;
  }

  function searchesText() {
    return getWatchlists(db).map(w => `${w.active ? "●" : "○"} ${w.name}`).join("\n") || "Нет поисков";
  }

  function alertsText() {
    return listText(getAlerts(db, 10).map(a => a.listing));
  }

  function favoritesText() {
    return listText(searchListings(db, { favorite: true, limit: 10, now: now() }).items);
  }

  function priceRangeText(s: ReturnType<typeof getNotificationSettings>): string {
    if (s.minPrice == null && s.maxPrice == null) return "без ограничений";
    if (s.minPrice != null && s.maxPrice != null) {
      return `от ${formatPrice(s.minPrice)} до ${formatPrice(s.maxPrice)} ₸`;
    }
    if (s.minPrice != null) return `от ${formatPrice(s.minPrice)} ₸`;
    return `до ${formatPrice(s.maxPrice as number)} ₸`;
  }

  function settingsText() {
    const s = getNotificationSettings(db);
    const q = s.quietHours;
    return `Уведомления: ${s.enabled ? "вкл" : "выкл"} · ${s.mode === "instant" ? "сразу" : `каждые ${s.digestMinutes} мин`}\n` +
      `Какие: ${s.filter === "deals" ? "только выгодные" : "все"}\n` +
      `Цена: ${priceRangeText(s)}\n` +
      `Тихие часы: ${q.enabled ? `${q.start}–${q.end}` : "выкл"}`;
  }

  function filterText() {
    const s = getNotificationSettings(db);
    return `🔔 Какие уведомления\nСейчас: ${s.filter === "deals" ? "только выгодные" : "все"}\n\n` +
      "«Все» — любые новые совпадения с поисками.\n" +
      "«Только выгодные» — лоты с вердиктом «выгодный» и предупреждения «проверь».";
  }

  function priceText() {
    const s = getNotificationSettings(db);
    return `💰 Цена объявлений\nОт: ${s.minPrice == null ? "без ограничения" : `${formatPrice(s.minPrice)} ₸`}\n` +
      `До: ${s.maxPrice == null ? "без ограничения" : `${formatPrice(s.maxPrice)} ₸`}\n\n` +
      "Выберите границу, чтобы изменить её. Границы включительно.";
  }

  function pricePrompt(kind: "price:min" | "price:max") {
    const title = kind === "price:min" ? "минимальную" : "максимальную";
    return `Введите ${title} цену в тенге (например, 50000 или 50к).\n` +
      "Отправьте «-» или «сброс», чтобы убрать ограничение. «отмена» — вернуться назад.";
  }

  function screen(section: string): { text: string; reply_markup: unknown } {
    switch (section) {
      case "status": return { text: statusText(), reply_markup: sectionKeyboard("status") };
      case "searches": return { text: searchesText(), reply_markup: sectionKeyboard("searches") };
      case "alerts": return { text: alertsText(), reply_markup: sectionKeyboard("alerts") };
      case "favorites": return { text: favoritesText(), reply_markup: sectionKeyboard("favorites") };
      case "settings": return { text: settingsText(), reply_markup: sectionKeyboard("settings") };
      case "notify_filter": return { text: filterText(), reply_markup: filterKeyboard() };
      case "price": return { text: priceText(), reply_markup: priceKeyboard() };
      default: return { text: MAIN_TEXT, reply_markup: menuKeyboard() };
    }
  }

  function clearInput() {
    db.prepare("DELETE FROM meta WHERE key=?").run(K.input);
  }

  async function handlePriceInput(
    kind: "price:min" | "price:max",
    text: string,
    reply: (text: string, reply_markup?: unknown) => Promise<unknown>
  ) {
    const parsed = parsePriceInput(text);
    if (parsed.kind === "error") {
      return reply(`${parsed.message}\nОтправьте число, «-» для сброса или «отмена».`);
    }
    if (parsed.kind === "cancel") {
      clearInput();
      const view = screen("price");
      return reply(`Ввод отменён.\n\n${view.text}`, view.reply_markup);
    }
    const field = kind === "price:min" ? "minPrice" : "maxPrice";
    const res = patchNotificationSettings(db, { [field]: parsed.kind === "reset" ? null : parsed.value });
    if (!res.ok) {
      return reply(`Не удалось сохранить цену: ${res.error}\nОтправьте другое число или «-» для сброса.`);
    }
    clearInput();
    const view = screen("price");
    const label = kind === "price:min" ? "Минимальная цена" : "Максимальная цена";
    const done = parsed.kind === "reset" ? `${label} сброшена.` : `${label}: ${formatPrice(parsed.value)} ₸.`;
    return reply(`${done}\n\n${view.text}`, view.reply_markup);
  }

  async function exportToChat(chatId: number): Promise<boolean> {
    try {
      const json = JSON.stringify(exportTelegramTransfer(db, mode, now()));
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
    const owner = () => !stop.signal.aborted && getMeta(db, K.owner) === String(id) && getMeta(db, K.chat) === String(id);
    if (!owner()) return;
    const reply = (text: string, reply_markup?: unknown) => {
      const payload = {
        chat_id: id, text: text.slice(0, 4000), disable_web_page_preview: true, reply_markup
      };
      enqueue(() => api("sendMessage", payload).catch(() => undefined));
      return Promise.resolve();
    };
    if (m.document) {
      if (getMeta(db, K.preview) !== "waiting") return;
      const doc = m.document;
      try {
        if (!doc.file_name?.toLowerCase().endsWith(".json") || (doc.file_size ?? 0) > MAX) throw new Error();
        const file = await api<{ file_path: string; file_size?: number }>("getFile", { file_id: doc.file_id });
        if (!/^documents\/[\w-]+\.json$/i.test(file.file_path) || (file.file_size ?? 0) > MAX) throw new Error();
        const res = await request(`https://api.telegram.org/file/bot${token}/${file.file_path}`, {
          signal: signal(), redirect: "error"
        });
        const data = validateTelegramTransfer(await readDocument(res), mode);
        if (!owner() || getMeta(db, K.preview) !== "waiting") return;
        const report = previewTelegramTransfer(db, data, mode);
        setMeta(db, K.preview, JSON.stringify(data));
        return reply(`Новых поисков: ${report.watchlistsAdded}, отметок: ${report.listingStatesApplied}. ` +
          "Настройки уведомлений будут заменены. /confirm_import или /cancel_import");
      } catch (err) {
        if (err instanceof TelegramError) throw err;
        if (owner()) return reply("Не удалось проверить JSON SWEEP (до 1 МиБ). /cancel_import");
        return;
      }
    }
    if (!command.startsWith("/")) {
      const pending = getMeta(db, K.input);
      if (pending === "price:min" || pending === "price:max") {
        return handlePriceInput(pending, m.text ?? "", reply);
      }
      return;
    }
    if (getMeta(db, K.input)) clearInput();
    switch (cmd) {
      case "/start":
      case "/menu":
      case "/help": return reply(MAIN_TEXT, menuKeyboard());
      case "/status": {
        const view = screen("status");
        return reply(view.text, view.reply_markup);
      }
      case "/searches": {
        const view = screen("searches");
        return reply(view.text, view.reply_markup);
      }
      case "/alerts": {
        const view = screen("alerts");
        return reply(view.text, view.reply_markup);
      }
      case "/favorites": {
        const view = screen("favorites");
        return reply(view.text, view.reply_markup);
      }
      case "/pause":
      case "/resume": {
        patchNotificationSettings(db, { enabled: cmd === "/resume" });
        return reply(cmd === "/resume" ? "Уведомления включены" : "Уведомления приостановлены", menuKeyboard());
      }
      case "/settings": {
        const view = screen("settings");
        return reply(view.text, view.reply_markup);
      }
      case "/app": {
        const url = miniAppUrl();
        if (!url) return reply("Мини-приложение ещё не настроено. На ПК откройте «Настройки» → «Telegram и очередь» → «Мини-приложение». Для запуска нужен публичный HTTPS-адрес. Уведомления уже могут работать без него.");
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
        setMeta(db, K.preview, "waiting");
        return reply("Пришлите файл sweep-transfer-v1.json до 1 МиБ или /cancel_import");
      case "/cancel_import":
        cancelImport();
        return reply("Импорт отменён");
      case "/confirm_import": {
        const raw = getMeta(db, K.preview);
        if (!raw || raw === "waiting") return reply("Сначала отправьте файл через /import");
        try {
          const report = withTransaction(db, () => {
            const result = importTelegramTransfer(db, raw, mode, now());
            cancelImport();
            return result;
          });
          return reply(`Добавлено поисков: ${report.watchlistsAdded}, применено отметок: ${report.listingStatesApplied}`);
        } catch {
          return reply("Не удалось применить импорт. /cancel_import");
        }
      }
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
    if (stop.signal.aborted || getMeta(db, K.owner) !== String(id) || getMeta(db, K.chat) !== String(id)) {
      answer("Чат не привязан к этому боту");
      return;
    }
    const messageId = q.message?.message_id;
    const edit = (text: string, reply_markup?: unknown) => {
      if (messageId == null) return;
      const payload = {
        chat_id: id, message_id: messageId, text: text.slice(0, 4000),
        disable_web_page_preview: true, reply_markup
      };
      enqueue(() => api("editMessageText", payload).catch(() => undefined));
    };
    clearInput();
    const action = q.data ?? "";
    if (action === "price:min" || action === "price:max") {
      setMeta(db, K.input, action);
      answer("Жду число");
      edit(pricePrompt(action), {
        inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "price" }]]
      });
      return;
    }
    if (action === "price:reset") {
      const res = patchNotificationSettings(db, { minPrice: null, maxPrice: null });
      const view = screen("price");
      answer(res.ok ? "Цена сброшена" : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action === "filter:all" || action === "filter:deals") {
      const res = patchNotificationSettings(db, { filter: action === "filter:deals" ? "deals" : "all" });
      const view = screen("notify_filter");
      answer(res.ok ? (action === "filter:deals" ? "Только выгодные" : "Все уведомления") : res.error);
      edit(view.text, view.reply_markup);
      return;
    }
    if (action === "pause" || action === "resume") {
      patchNotificationSettings(db, { enabled: action === "resume" });
      const text = action === "resume" ? "Уведомления включены" : "Уведомления приостановлены";
      const view = screen("settings");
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
      setMeta(db, K.preview, "waiting");
      answer("Жду файл");
      edit("📥 Импорт данных\nПришлите сюда файл sweep-transfer-v1.json до 1 МиБ. " +
        "Отправка файла заменит поиски и настройки уведомлений после подтверждения.", {
        inline_keyboard: [[{ text: "⬅️ В меню", callback_data: "menu" }]]
      });
      return;
    }
    if (action === "menu") {
      answer();
      edit(MAIN_TEXT, menuKeyboard());
      return;
    }
    const view = screen(action);
    answer();
    edit(view.text, view.reply_markup);
  }

  async function poll() {
    let delay = 500;
    try {
      let offset = Number(getMeta(db, offsetKey));
      // Короткий опрос вместо long polling: на мобильной сети «долгие» соединения
      // иногда зависают до таймаута, и нажатия в боте ждут десятки секунд.
      const updates = await api<Update[]>("getUpdates", {
        offset, timeout: 0, allowed_updates: ["message", "callback_query"]
      });
      if (updates.length) delay = 50;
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

  function run() {
    task = poll().catch(() => { opts.log?.("[telegram] Опрос остановлен из-за внутренней ошибки"); });
  }

  return {
    start() {
      if (started || !token || stop.signal.aborted) return;
      started = true;
      void api("setMyCommands", { commands: COMMANDS }).catch(() => undefined);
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
