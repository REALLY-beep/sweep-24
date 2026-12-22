import { setTimeout as wait } from "node:timers/promises";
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
interface Update { update_id: number; message?: Message }

class TelegramError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number) {
    super("Ошибка Telegram");
  }
}

function retryDelay(seconds: number) {
  return Math.min(2_147_483_647, Math.max(1000, seconds * 1000));
}

const menu = [
  "SWEEP (24) · /status — сводка", "/searches — поиски", "/alerts — сигналы", "/favorites — избранное",
  "/settings — уведомления", "/pause и /resume — выключить и включить уведомления",
  "/export и /import — перенос данных", "/app — открыть пульт", "/help — команды"
].join("\n");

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

  function signal(ms = 15_000) {
    return AbortSignal.any([stop.signal, AbortSignal.timeout(ms)]);
  }

  async function api<T = unknown>(method: string, payload: Record<string, unknown> | FormData, retry = true): Promise<T> {
    stop.signal.throwIfAborted();
    const multipart = payload instanceof FormData;
    const response = await request(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST", redirect: "error", signal: signal(method === "getUpdates" ? 35_000 : 15_000),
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

  async function handle(m: Message) {
    const id = m.from?.id;
    if (!id || !Number.isSafeInteger(id) || id <= 0 || m.from?.is_bot ||
        m.chat?.type !== "private" || m.chat.id !== id) return;
    const [command, code, extra] = (m.text ?? "").trim().split(/\s+/);
    const [cmd, username] = command.split("@");
    if (username && username.toLowerCase() !== getMeta(db, K.username)?.toLowerCase()) return;
    if (cmd === "/start" && code && !extra) consumeTelegramPairingCode(db, code, id, id, now());
    const owner = () => !stop.signal.aborted && getMeta(db, K.owner) === String(id) && getMeta(db, K.chat) === String(id);
    if (!owner()) return;
    const reply = (text: string, reply_markup?: unknown) => api("sendMessage", {
      chat_id: id, text: text.slice(0, 4000), disable_web_page_preview: true, reply_markup
    });
    const list = (items: { title: string; price: number; city: string }[]) =>
      reply(items.map(l => `${l.title} · ${l.price} ₸ · ${l.city}`).join("\n") || "Пока пусто");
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
    switch (cmd) {
      case "/start":
      case "/help": return reply(menu);
      case "/status": {
        const s = getStats(db, mode, now());
        return reply(`${mode.toUpperCase()} · Объявлений: ${s.listingsTotal}, активных поисков: ${s.watchlistsActive}, ` +
          `сигналов за сутки: ${s.alerts24h}, в очереди: ${s.notificationsPending}`);
      }
      case "/searches": return reply(getWatchlists(db).map(w => `${w.active ? "●" : "○"} ${w.name}`).join("\n") || "Нет поисков");
      case "/alerts": return list(getAlerts(db, 10).map(a => a.listing));
      case "/favorites": return list(searchListings(db, { favorite: true, limit: 10, now: now() }).items);
      case "/pause":
      case "/resume":
        patchNotificationSettings(db, { enabled: cmd === "/resume" });
        return reply(cmd === "/resume" ? "Уведомления включены" : "Уведомления приостановлены");
      case "/settings": {
        const s = getNotificationSettings(db);
        const q = s.quietHours;
        return reply(`Уведомления: ${s.enabled ? "вкл" : "выкл"}, ${s.mode === "instant" ? "сразу" : `каждые ${s.digestMinutes} мин`}. ` +
          `Тихие часы: ${q.enabled ? `${q.start}–${q.end}` : "выкл"}`);
      }
      case "/app": {
        const url = getMeta(db, K.mini);
        if (!url?.startsWith("https://")) return reply("Мини-приложение ещё не настроено. На ПК откройте «Настройки» → «Telegram и очередь» → «Мини-приложение». Для запуска нужен публичный HTTPS-адрес. Уведомления уже могут работать без него.");
        return reply("SWEEP (24)", { inline_keyboard: [[{ text: "Открыть пульт", web_app: { url } }]] });
      }
      case "/export": {
        const form = new FormData();
        form.set("chat_id", String(id));
        try {
          const json = JSON.stringify(exportTelegramTransfer(db, mode, now()));
          form.set("document", new Blob([json], { type: "application/json" }), TRANSFER_FILENAME);
        } catch {
          return reply("Не удалось создать файл переноса (до 1 МиБ)");
        }
        return api("sendDocument", form);
      }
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

  async function poll() {
    let delay = 100;
    try {
      let offset = Number(getMeta(db, offsetKey));
      const updates = await api<Update[]>("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] });
      for (const update of updates) {
        stop.signal.throwIfAborted();
        if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) continue;
        try {
          if (update.message) await handle(update.message);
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
        opts.log?.(`[telegram] ${message}`);
      }
      if (status === 401) return;
      delay = Math.min(60_000, 1000 * 2 ** Math.min(failures++, 6));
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
      run();
    },
    stop() {
      clearTimeout(timer);
      stop.abort();
    },
    async whenIdle() { await task; }
  };
}
