import { createHmac, timingSafeEqual } from "node:crypto";
import { TELEGRAM_META as K, TELEGRAM_MINI_AUTH_MAX_AGE_SEC, TELEGRAM_MINI_SESSION_TTL_SEC } from "../../shared/telegram";
import { getMeta, type Db } from "../db";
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
    if (age < 0 || age > TELEGRAM_MINI_AUTH_MAX_AGE_SEC) return null;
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

export function authorizeTelegramMiniApp(db: Db, initData: string, secretCipher?: SecretCipher, now = Date.now()) {
  const token = getTelegramToken(db, secretCipher);
  const id = token && verifyTelegramInitData(initData, token, now);
  return !!id && String(id) === getMeta(db, K.owner) && String(id) === getMeta(db, K.chat);
}

function sessionSignature(token: string, owner: string, chat: string, exp: string): Buffer {
  return createHmac("sha256", token)
    .update(`sweep24-mini-session:${owner}:${chat}:${exp}`)
    .digest();
}

/**
 * Сессия Mini App: Telegram подписывает initData один раз при открытии, и его
 * auth_date перестаёт проходить проверку через 5 минут, хотя пульт ещё открыт.
 * Поэтому после проверки initData сервер выдаёт короткую подписанную сессию,
 * которая продлевается на каждом запросе (скользящий срок действия).
 */
export function issueTelegramMiniSession(
  db: Db,
  secretCipher?: SecretCipher,
  now = Date.now()
): string | null {
  const token = getTelegramToken(db, secretCipher);
  const owner = getMeta(db, K.owner);
  const chat = getMeta(db, K.chat);
  if (!token || !owner || !chat || owner !== chat) return null;
  const exp = String(Math.floor(now / 1000) + TELEGRAM_MINI_SESSION_TTL_SEC);
  const sig = sessionSignature(token, owner, chat, exp).toString("hex");
  return `${exp}.${sig}`;
}

export function verifyTelegramMiniSession(
  db: Db,
  session: string,
  secretCipher?: SecretCipher,
  now = Date.now()
): boolean {
  if (!session || session.length > 100) return false;
  const token = getTelegramToken(db, secretCipher);
  const owner = getMeta(db, K.owner);
  const chat = getMeta(db, K.chat);
  if (!token || !owner || !chat || owner !== chat) return false;
  const match = /^(\d{1,12})\.([a-f0-9]{64})$/.exec(session);
  if (!match) return false;
  const [, exp, sig] = match;
  const nowSec = Math.floor(now / 1000);
  const expires = Number(exp);
  if (expires < nowSec || expires > nowSec + TELEGRAM_MINI_SESSION_TTL_SEC) return false;
  const expected = sessionSignature(token, owner, chat, exp);
  return timingSafeEqual(expected, Buffer.from(sig, "hex"));
}
