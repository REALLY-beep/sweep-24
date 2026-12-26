import { createHash, randomBytes } from "node:crypto";
import { TELEGRAM_META as K, TELEGRAM_PAIRING_TTL_MS, type TelegramConnectionDTO, type TelegramLinkDTO } from "../../shared/telegram";
import { getMeta, setMeta, withTransaction, type Db } from "../db";
import { DEFAULT_PROFILE_ID, ensureUserProfile, mergeUserIntoDefaultProfile } from "./profiles";

export interface SecretCipher {
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

// Конвейер ingest и запросы статистики получают только Db. Адаптер живёт столько же, сколько база.
const adapters = new WeakMap<Db, SecretCipher>();
export function registerTelegramCipher(db: Db, cipher?: SecretCipher) {
  if (cipher) adapters.set(db, cipher);
}

export function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function clear(db: Db, ...keys: string[]) {
  const remove = db.prepare("DELETE FROM meta WHERE key = ?");
  for (const key of keys) remove.run(key);
}

const validToken = /^\d{1,16}:[\w-]{10,128}$/;
export function getTelegramToken(db: Db, secretCipher = adapters.get(db)): string | null {
  const encrypted = getMeta(db, K.token);
  if (!encrypted || !secretCipher || getMeta(db, K.provider) !== "personal") return null;
  try {
    const token = secretCipher.decrypt(encrypted);
    return validToken.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function telegramProvider(db?: Db): TelegramConnectionDTO["provider"] {
  const provider = db && getMeta(db, K.provider);
  if (provider === "personal") return provider;
  if ((provider && provider !== "legacy") || (db && getMeta(db, K.token))) return "disabled";
  return process.env.TELEGRAM_CHAT_ID && process.env.TELEGRAM_BOT_TOKEN ? "legacy" : "disabled";
}

export function getTelegramStatus(db: Db, secretCipher?: SecretCipher, now = Date.now()): TelegramConnectionDTO {
  const provider = telegramProvider(db);
  const expiresAt = Number(getMeta(db, K.expires));
  const configured = provider === "legacy" || !!getTelegramToken(db, secretCipher);
  return {
    provider, configured,
    linked: provider === "legacy" || (provider === "personal" && !!getMeta(db, K.owner) && !!getMeta(db, K.chat)),
    username: getMeta(db, K.username),
    linkedAt: Number(getMeta(db, K.linked)) || null,
    pairing: expiresAt > now && getMeta(db, K.hash) ? { expiresAt } : null,
    miniAppUrl: getMeta(db, K.mini),
    lastError: provider === "personal" && !configured ? "Не удалось расшифровать токен" : getMeta(db, K.error)
  };
}

function unlink(db: Db) {
  clear(db, K.owner, K.chat, K.linked, K.hash, K.expires, K.preview, K.input, K.screen, K.error);
  db.prepare("UPDATE notifications SET status='skipped', error='подключение отвязано' WHERE status='pending' AND user_id=?")
    .run(DEFAULT_PROFILE_ID);
}

function resetBotContacts(db: Db) {
  db.prepare("UPDATE user_profiles SET chat_id = ''").run();
  db.prepare("UPDATE notifications SET status='skipped', error='бот отключён' WHERE status='pending'").run();
  db.prepare("DELETE FROM meta WHERE key GLOB ? OR key GLOB ? OR key GLOB ?")
    .run(`${K.preview}:*`, `${K.input}:*`, `${K.screen}:*`);
}

interface Options {
  secretCipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export async function configureTelegramBot(db: Db, raw: string, opts: Options = {}) {
  const token = raw.trim();
  const cipher = opts.secretCipher ?? adapters.get(db);
  if (!cipher || !validToken.test(token)) throw new Error("Проверьте токен и доступность защищённого хранилища");
  let encrypted: string;
  let bot: { id: number; username: string; is_bot: boolean };
  try {
    const response = await (opts.fetchImpl ?? fetch)(`https://api.telegram.org/bot${token}/getMe`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000)
    });
    const data = await response.json() as { ok: boolean; result: typeof bot };
    bot = data.result;
    if (!response.ok || data.ok !== true || bot.is_bot !== true || !Number.isSafeInteger(bot.id) ||
        bot.id <= 0 || typeof bot.username !== "string" || !/^\w{3,32}$/.test(bot.username)) throw new Error();
    encrypted = cipher.encrypt(token);
    if (!encrypted || encrypted === token || cipher.decrypt(encrypted) !== token) throw new Error();
  } catch {
    throw new Error("Не удалось проверить или сохранить токен Telegram");
  }
  withTransaction(db, () => {
    if (getMeta(db, K.botId) !== String(bot.id)) {
      unlink(db);
      resetBotContacts(db);
      db.prepare("DELETE FROM meta WHERE key GLOB 'telegram.offset:*'").run();
    }
    clear(db, K.error, K.hash, K.expires);
    setMeta(db, K.provider, "personal");
    setMeta(db, K.token, encrypted);
    setMeta(db, K.botId, String(bot.id));
    setMeta(db, K.username, bot.username);
  });
  registerTelegramCipher(db, cipher);
  return getTelegramStatus(db, cipher, opts.now?.());
}

export function createTelegramLink(db: Db, opts: Options = {}): TelegramLinkDTO {
  return withTransaction(db, () => {
    const username = getMeta(db, K.username);
    if (!username || !getTelegramToken(db, opts.secretCipher) || getMeta(db, K.owner)) {
      throw new Error("Для привязки нужен свободный персональный бот");
    }
    const code = randomBytes(32).toString("base64url");
    const expiresAt = (opts.now?.() ?? Date.now()) + TELEGRAM_PAIRING_TTL_MS;
    setMeta(db, K.hash, fingerprint(code));
    setMeta(db, K.expires, String(expiresAt));
    return { url: `https://t.me/${username}?start=${code}`, expiresAt };
  });
}

export function consumeTelegramPairingCode(db: Db, code: string, userId: number, chatId: number, now = Date.now()) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || chatId !== userId || !/^[\w-]{43}$/.test(code)) return false;
  return withTransaction(db, () => {
    if (telegramProvider(db) !== "personal" || getMeta(db, K.owner) ||
        !(Number(getMeta(db, K.expires)) > now) || getMeta(db, K.hash) !== fingerprint(code)) return false;
    clear(db, K.hash, K.expires);
    ensureUserProfile(db, String(userId), { chatId }, now);
    mergeUserIntoDefaultProfile(db, String(userId));
    setMeta(db, K.owner, String(userId));
    setMeta(db, K.chat, String(chatId));
    setMeta(db, K.linked, String(now));
    return true;
  });
}

export function disconnectTelegram(db: Db, mode: "demo" | "olx" | "disabled" = "olx") {
  withTransaction(db, () => {
    unlink(db);
    if (mode === "disabled" || telegramProvider(db) !== "personal") setMeta(db, K.provider, "disabled");
  });
  return getTelegramStatus(db);
}

export function removeTelegramConfiguration(db: Db) {
  withTransaction(db, () => {
    unlink(db);
    resetBotContacts(db);
    // Снятие защиты публичного адреса требует отдельного явного действия.
    clear(db, K.token, K.botId, K.username);
    db.prepare("DELETE FROM meta WHERE key GLOB 'telegram.offset:*'").run();
    setMeta(db, K.provider, "disabled");
  });
  return getTelegramStatus(db);
}

export function setTelegramMiniAppUrl(db: Db, raw: string | null) {
  if (raw === null) clear(db, K.mini);
  else {
    try {
      const url = new URL(raw.trim());
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || raw.length > 2048) throw new Error();
      setMeta(db, K.mini, url.href);
    } catch {
      throw new Error("Укажите HTTPS-адрес без параметров и данных входа");
    }
  }
  return getTelegramStatus(db);
}
