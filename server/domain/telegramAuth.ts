import { createHmac, timingSafeEqual } from "node:crypto";
import { TELEGRAM_META as K, TELEGRAM_MINI_AUTH_MAX_AGE_SEC } from "../../shared/telegram";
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
