import { createHmac, timingSafeEqual } from "node:crypto";
import { TELEGRAM_META as K, TELEGRAM_MINI_AUTH_CLOCK_SKEW_SEC, TELEGRAM_MINI_SESSION_TTL_SEC } from "../../shared/telegram";
import { getMeta, type Db } from "../db";
import { isTelegramUserId } from "../services/profiles";
import { getTelegramToken, type SecretCipher } from "../services/telegramConnection";

export function verifyTelegramInitData(initData: string, token: string, now = Date.now()): number | null {
  if (!token || !initData || initData.length > 16384) return null;
  try {
    const fields = new Map<string, string>();
    for (const pair of initData.split("&")) {
      const separator = pair.indexOf("=");
      if (separator < 1) return null;
      const key = decodeURIComponent(pair.slice(0, separator));
      const value = decodeURIComponent(pair.slice(separator + 1).replace(/\+/g, " "));
      if (!/^\w+$/.test(key) || fields.has(key) || /[\r\n\0]/.test(value)) return null;
      fields.set(key, value);
    }
    const hash = fields.get("hash") ?? "";
    const date = fields.get("auth_date") ?? "";
    if (!/^[a-f0-9]{64}$/i.test(hash) || !/^\d{1,12}$/.test(date)) return null;
    const age = Math.floor(now / 1000) - Number(date);
    // Не ограничиваем возраст подписанного initData: Telegram на Android может
    // восстановить WebView со старым tgWebAppData после очистки sessionStorage,
    // и тогда пульт без причины требовал заново писать /app. Подпись и пользователь
    // всё равно проверяются ниже; отсекаем только дату из будущего.
    if (age < -TELEGRAM_MINI_AUTH_CLOCK_SKEW_SEC) return null;
    fields.delete("hash");
    const data = [...fields.keys()].sort().map(key => `${key}=${fields.get(key)}`).join("\n");
    const secret = createHmac("sha256", "WebAppData").update(token).digest();
    const expected = createHmac("sha256", secret).update(data).digest();
    if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return null;
    const user = JSON.parse(fields.get("user") ?? "") as { id: number };
    return Number.isSafeInteger(user.id) && user.id > 0 ? user.id : null;
  } catch {
    return null;
  }
}

export function verifyTelegramMiniUser(initData: string, token: string, now = Date.now()): number | null {
  const id = verifyTelegramInitData(initData, token, now);
  return id !== null && Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function authorizeTelegramMiniApp(db: Db, initData: string, secretCipher?: SecretCipher, now = Date.now()) {
  return telegramMiniUserId(db, initData, secretCipher, now) !== null;
}

/** Пользователь с валидной подписью initData; null — подпись неверна или данные из будущего. */
export function telegramMiniUserId(db: Db, initData: string, secretCipher?: SecretCipher, now = Date.now()) {
  const token = getTelegramToken(db, secretCipher);
  return token ? verifyTelegramMiniUser(initData, token, now) : null;
}

function sessionSignature(db: Db, token: string, userId: string, exp: string): Buffer {
  const owner = getMeta(db, K.owner) ?? "";
  const chat = getMeta(db, K.chat) ?? "";
  return createHmac("sha256", token)
    .update(`sweep24-mini-session-v2:${userId}:${owner}:${chat}:${exp}`)
    .digest();
}

/**
 * Сессия Mini App привязана к подписанному Telegram ID и продлевается
 * на каждом запросе. Смена привязки владельца завершает текущие сессии.
 */
export function issueTelegramMiniSession(
  db: Db,
  secretCipher?: SecretCipher,
  now = Date.now(),
  userId = getMeta(db, K.owner)
): string | null {
  const token = getTelegramToken(db, secretCipher);
  if (!token || !userId || !isTelegramUserId(userId)) return null;
  const exp = String(Math.floor(now / 1000) + TELEGRAM_MINI_SESSION_TTL_SEC);
  const sig = sessionSignature(db, token, userId, exp).toString("hex");
  return `${userId}.${exp}.${sig}`;
}

export function verifyTelegramMiniSessionUser(
  db: Db,
  session: string,
  secretCipher?: SecretCipher,
  now = Date.now()
): string | null {
  const match = /^([1-9]\d{0,15})\.(\d{1,12})\.([a-f0-9]{64})$/.exec(session);
  if (!match) return null;
  const token = getTelegramToken(db, secretCipher);
  if (!token) return null;
  const [, userId, exp, sig] = match;
  const nowSec = Math.floor(now / 1000);
  const expires = Number(exp);
  if (expires < nowSec || expires > nowSec + TELEGRAM_MINI_SESSION_TTL_SEC) return null;
  const expected = sessionSignature(db, token, userId, exp);
  return timingSafeEqual(expected, Buffer.from(sig, "hex")) ? userId : null;
}

export function verifyTelegramMiniSession(db: Db, session: string, secretCipher?: SecretCipher, now = Date.now()): boolean {
  return verifyTelegramMiniSessionUser(db, session, secretCipher, now) !== null;
}
