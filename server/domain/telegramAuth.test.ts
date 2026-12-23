import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { TELEGRAM_META as K, TELEGRAM_MINI_SESSION_TTL_SEC } from "../../shared/telegram";
import { openDb, setMeta } from "../db";
import type { SecretCipher } from "../services/telegramConnection";
import {
  issueTelegramMiniSession,
  verifyTelegramInitData,
  verifyTelegramMiniSession
} from "./telegramAuth";

const TOKEN = `0:${"fake-test-".repeat(2)}`;
const CIPHER: SecretCipher = {
  encrypt: () => "test-ciphertext",
  decrypt: (value) => (value === "test-ciphertext" ? TOKEN : "")
};
const NOW = 1_800_000_000_000;

function makeDb() {
  const db = openDb(":memory:");
  setMeta(db, K.provider, "personal");
  setMeta(db, K.token, "test-ciphertext");
  setMeta(db, K.owner, "101");
  setMeta(db, K.chat, "101");
  return db;
}

function signInitData(authDateSec: number, userId = 101): string {
  const fields: Record<string, string> = {
    auth_date: String(authDateSec),
    query_id: "AAE-test",
    user: JSON.stringify({ id: userId, first_name: "Test" })
  };
  const data = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(TOKEN).digest();
  const hash = createHmac("sha256", secret).update(data).digest("hex");
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .concat(`hash=${hash}`)
    .join("&");
}

describe("авторизация Telegram Mini App", () => {
  const dbs: ReturnType<typeof openDb>[] = [];
  afterEach(() => {
    for (const db of dbs.splice(0)) db.close();
  });

  it("выдаёт сессию и продлевает её в пределах срока", () => {
    const db = makeDb();
    dbs.push(db);
    const session = issueTelegramMiniSession(db, CIPHER, NOW);
    expect(session).toBeTruthy();
    expect(verifyTelegramMiniSession(db, session!, CIPHER, NOW)).toBe(true);
    expect(verifyTelegramMiniSession(db, session!, CIPHER, NOW + (TELEGRAM_MINI_SESSION_TTL_SEC - 1) * 1000)).toBe(true);
    expect(verifyTelegramMiniSession(db, session!, CIPHER, NOW + (TELEGRAM_MINI_SESSION_TTL_SEC + 1) * 1000)).toBe(false);
  });

  it("отклоняет подделанную сессию и сессию без владельца", () => {
    const db = makeDb();
    dbs.push(db);
    const session = issueTelegramMiniSession(db, CIPHER, NOW)!;
    expect(verifyTelegramMiniSession(db, session.replace(/.$/, (c) => (c === "0" ? "1" : "0")), CIPHER, NOW)).toBe(false);
    expect(verifyTelegramMiniSession(db, "", CIPHER, NOW)).toBe(false);
    setMeta(db, K.owner, "202");
    expect(verifyTelegramMiniSession(db, session, CIPHER, NOW)).toBe(false);
  });

  it("принимает давно подписанный initData и отклоняет только дату из будущего", () => {
    const authSec = Math.floor(NOW / 1000);
    const initData = signInitData(authSec);
    expect(verifyTelegramInitData(initData, TOKEN, NOW)).toBe(101);
    expect(verifyTelegramInitData(initData, TOKEN, NOW + 301_000)).toBe(101);
    expect(verifyTelegramInitData(initData, TOKEN, NOW + 30 * 24 * 3600_000)).toBe(101);
    expect(verifyTelegramInitData(signInitData(authSec + 301), TOKEN, NOW)).toBeNull();
    expect(verifyTelegramInitData(initData, TOKEN, NOW + 10 * 24 * 3600_000)).toBeTruthy();
    expect(verifyTelegramInitData(signInitData(authSec, 202), TOKEN, NOW)).toBe(202);
    expect(verifyTelegramInitData(initData, `${TOKEN}x`, NOW)).toBeNull();
  });
});
