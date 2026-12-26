import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../app";
import { openDb, setMeta } from "../db";
import { TELEGRAM_META } from "../../shared/telegram";
import type { SecretCipher } from "../services/telegramConnection";
import {
  activateSubscription,
  banUser,
  writeTariffSettings
} from "../services/subscriptions";
import { createStarsInvoice, submitKaspiReceipt } from "../services/payments";

const NOW = 1_800_000_000_000;
const OWNER = "101";
const FRIEND = "202";
const TOKEN_FIXTURE = "0:fake-test-token";
const CIPHER_FIXTURE = "test-ciphertext";

const cipher: SecretCipher = {
  encrypt: () => CIPHER_FIXTURE,
  decrypt: (value) => (value === CIPHER_FIXTURE ? TOKEN_FIXTURE : "")
};

function signInitData(userId: number): string {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(NOW / 1000)),
    query_id: "AAE-test",
    user: JSON.stringify({ id: userId, first_name: "Test" })
  };
  const data = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(TOKEN_FIXTURE).digest();
  const hash = createHmac("sha256", secret).update(data).digest("hex");
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .concat(`hash=${hash}`)
    .join("&");
}

const LOCAL = { remoteAddress: "127.0.0.1", headers: { host: "localhost:8790" } };
const REMOTE = { remoteAddress: "192.0.2.10", headers: { host: "console.example.test" } };

function withInitData(base: { remoteAddress: string; headers: Record<string, string> }, userId: number): InjectOptions {
  return { ...base, headers: { ...base.headers, "x-telegram-init-data": signInitData(userId) } };
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // Закрытие тестового стенда не должно маскировать ошибку теста.
    }
  }
});

async function makeSecureApp(opts: { paidOwner?: boolean; kaspiFetchImpl?: typeof fetch } = {}) {
  const db = openDb(":memory:");
  setMeta(db, TELEGRAM_META.provider, "personal");
  setMeta(db, TELEGRAM_META.token, CIPHER_FIXTURE);
  setMeta(db, TELEGRAM_META.owner, OWNER);
  setMeta(db, TELEGRAM_META.chat, OWNER);
  setMeta(db, TELEGRAM_META.mini, "https://console.example.test/panel");
  if (opts.paidOwner !== false) activateSubscription(db, undefined, 30, { now: NOW - 1000 });
  const app = buildApp({
    db,
    mode: "olx",
    version: "1.0.0",
    secretCipher: cipher,
    now: () => NOW,
    kaspiFetchImpl: opts.kaspiFetchImpl
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  return { app, db };
}

function api(app: FastifyInstance, opts: InjectOptions) {
  return app.inject(opts);
}

describe("Маршруты подписки: состояние профиля", () => {
  it("GET /api/subscription: локальный пульт видит владельца, initData даёт Telegram-личность и isAdmin", async () => {
    const { app, db } = await makeSecureApp();

    // Локальный пульт без Telegram-заголовков — профиль владельца (default), но не админ.
    const local = await api(app, { ...LOCAL, method: "GET", url: "/api/subscription" });
    expect(local.statusCode).toBe(200);
    expect(local.json()).toMatchObject({
      plan: "paid",
      active: true,
      banned: false,
      isAdmin: false,
      price: { stars: 600, kzt: 4500, durationDays: 30 },
      limits: { maxActiveWatchlists: null, activeWatchlists: 0, totalWatchlists: 0 },
      features: {
        unlimitedWatchlists: true,
        sync: true,
        telegramNotifications: true,
        digest: true,
        fastMode: true
      }
    });
    expect(local.headers["x-sweep-session"]).toBeUndefined();

    // Невалидные заголовки на локальном запросе не блокируют пульт и не меняют личность.
    const badLocal = await api(app, {
      ...LOCAL,
      method: "GET",
      url: "/api/subscription",
      headers: { ...LOCAL.headers, "x-telegram-init-data": "garbage", "x-sweep-session": "garbage" }
    });
    expect(badLocal.statusCode).toBe(200);
    expect(badLocal.json()).toMatchObject({ plan: "paid", active: true, isAdmin: false });
    expect(badLocal.headers["x-sweep-session"]).toBeUndefined();

    // Локальный запрос с подписанным initData владельца: Telegram-личность + сессия.
    const ownerLocal = await api(app, { ...withInitData(LOCAL, 101), method: "GET", url: "/api/subscription" });
    expect(ownerLocal.statusCode).toBe(200);
    expect(ownerLocal.json()).toMatchObject({ plan: "paid", active: true, isAdmin: true });
    const session = String(ownerLocal.headers["x-sweep-session"]);
    expect(session).toMatch(/^101\.\d+\.[a-f0-9]{64}$/);
    expect(db.prepare("SELECT user_id FROM user_profiles WHERE user_id = ?").get(OWNER)).toEqual({ user_id: OWNER });

    // Дальше достаточно сессии: личность сохраняется.
    const bySession = await api(app, {
      ...LOCAL,
      method: "GET",
      url: "/api/subscription",
      headers: { ...LOCAL.headers, "x-sweep-session": session }
    });
    expect(bySession.statusCode).toBe(200);
    expect(bySession.json()).toMatchObject({ isAdmin: true, plan: "paid" });
    expect(String(bySession.headers["x-sweep-session"])).toMatch(/^101\./);

    // Локальный запрос с initData другого пользователя — его профиль (free), не владельца.
    const friendLocal = await api(app, { ...withInitData(LOCAL, 202), method: "GET", url: "/api/subscription" });
    expect(friendLocal.statusCode).toBe(200);
    expect(friendLocal.json()).toMatchObject({
      plan: "free",
      active: false,
      isAdmin: false,
      limits: { maxActiveWatchlists: 1, activeWatchlists: 0, totalWatchlists: 0 },
      features: {
        unlimitedWatchlists: false,
        sync: false,
        telegramNotifications: false,
        digest: false,
        fastMode: false
      }
    });
    expect(String(friendLocal.headers["x-sweep-session"])).toMatch(/^202\./);
    expect(db.prepare("SELECT user_id FROM user_profiles WHERE user_id = ?").get(FRIEND)).toEqual({ user_id: FRIEND });

    // Удалённый доступ без Telegram-подписи запрещён.
    const anon = await api(app, { ...REMOTE, method: "GET", url: "/api/subscription" });
    expect(anon.statusCode).toBe(401);
    expect(anon.json()).toEqual({ error: "Откройте пульт заново через Telegram" });

    // Удалённый владелец — админ; удалённый друг — обычный free-пользователь.
    const ownerRemote = await api(app, { ...withInitData(REMOTE, 101), method: "GET", url: "/api/subscription" });
    expect(ownerRemote.statusCode).toBe(200);
    expect(ownerRemote.json()).toMatchObject({ isAdmin: true, plan: "paid", active: true });
    const friendRemote = await api(app, { ...withInitData(REMOTE, 202), method: "GET", url: "/api/subscription" });
    expect(friendRemote.statusCode).toBe(200);
    expect(friendRemote.json()).toMatchObject({ isAdmin: false, plan: "free", active: false });
  });

  it("GET /api/subscription отражает актуальный тариф из настроек", async () => {
    const { app, db } = await makeSecureApp();
    writeTariffSettings(db, { starsAmount: 777, kaspiAmountKzt: 5555, durationDays: 14, reminderDaysBefore: 2 }, NOW);
    const res = await api(app, { ...withInitData(REMOTE, 202), method: "GET", url: "/api/subscription" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      plan: "free",
      active: false,
      price: { stars: 777, kzt: 5555, durationDays: 14 },
      tariff: {
        starsAmount: 777,
        kaspiAmountKzt: 5555,
        durationDays: 14,
        reminderDaysBefore: 2
      }
    });
  });

  it("GET /api/subscription/payments отдаёт только платежи своего профиля", async () => {
    const { app, db } = await makeSecureApp();
    const starsFriend = createStarsInvoice(db, FRIEND, { now: NOW - 3000 });
    if (!starsFriend.ok) throw new Error("unreachable");
    const kaspiFriend = await submitKaspiReceipt(
      db,
      FRIEND,
      { kind: "photo", fileId: "FILE-P", fileName: "p.jpg", mimeType: "image/jpeg" },
      { now: NOW - 2000 }
    );
    if (!kaspiFriend.ok) throw new Error("unreachable");
    const starsOwner = createStarsInvoice(db, OWNER, { now: NOW - 1000 });
    if (!starsOwner.ok) throw new Error("unreachable");

    const friend = await api(app, { ...withInitData(REMOTE, 202), method: "GET", url: "/api/subscription/payments" });
    expect(friend.statusCode).toBe(200);
    const friendItems = (friend.json() as { items: { id: number; provider: string; status: string; userId?: string }[] }).items;
    expect(friendItems.map((p) => p.id)).toEqual([kaspiFriend.payment.id, starsFriend.invoice.paymentId]);
    expect(friendItems[0]).toMatchObject({
      id: kaspiFriend.payment.id,
      provider: "kaspi",
      status: "pending",
      amount: 4500,
      currency: "KZT",
      days: 30,
      createdAt: NOW - 2000,
      riskFlags: ["manual_review"]
    });
    expect(friendItems.every((p) => !("userId" in p))).toBe(true);

    // Локальный пульт без заголовков — владелец (default).
    const ownerLocal = await api(app, { ...LOCAL, method: "GET", url: "/api/subscription/payments" });
    expect(ownerLocal.statusCode).toBe(200);
    expect((ownerLocal.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([
      starsOwner.invoice.paymentId
    ]);
    // Локальный с initData друга — его платежи, а не владельца.
    const friendLocal = await api(app, {
      ...withInitData(LOCAL, 202),
      method: "GET",
      url: "/api/subscription/payments"
    });
    expect((friendLocal.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([
      kaspiFriend.payment.id,
      starsFriend.invoice.paymentId
    ]);

    const anon = await api(app, { ...REMOTE, method: "GET", url: "/api/subscription/payments" });
    expect(anon.statusCode).toBe(401);
  });
});

describe("Маршруты подписки: отправка Kaspi-чека", () => {
  it("POST /api/subscription/kaspi требует авторизацию и строго проверяет тело", async () => {
    const { app, db } = await makeSecureApp();

    const anon = await api(app, { ...REMOTE, method: "POST", url: "/api/subscription/kaspi", payload: { text: "x" } });
    expect(anon.statusCode).toBe(401);

    const friend = withInitData(REMOTE, 202);
    const cases: { body?: unknown; raw?: string; error: string }[] = [
      { body: [], error: "Тело запроса должно быть JSON-объектом" },
      { raw: "null", error: "Тело запроса должно быть JSON-объектом" },
      { raw: "\"text\"", error: "Тело запроса должно быть JSON-объектом" },
      { body: { text: 123 }, error: "Поле text должно быть строкой" },
      { body: { url: 42 }, error: "Поле url должно быть строкой" },
      { body: { fileId: false }, error: "Поле fileId должно быть строкой" },
      { body: { fileName: [] }, error: "Поле fileName должно быть строкой" },
      { body: { mimeType: 1 }, error: "Поле mimeType должно быть строкой" },
      { body: { fingerprint: 1 }, error: "Поле fingerprint должно быть строкой" },
      { body: { kind: "bogus" }, error: "Поле kind должно быть одним из: text, url, qr, photo, document, manual" },
      { body: { kind: 42 }, error: "Поле kind должно быть одним из: text, url, qr, photo, document, manual" },
      { body: { manual: "yes" }, error: "Поле manual должно быть boolean" },
      { body: { text: "x", extra: 1 }, error: "Неподдерживаемое поле: extra" },
      { body: {}, error: "Пришлите текст, ссылку, QR, фото или PDF чека Kaspi" },
      { body: { text: "   " }, error: "Пришлите текст, ссылку, QR, фото или PDF чека Kaspi" }
    ];
    for (const item of cases) {
      const res = await api(app, {
        ...friend,
        method: "POST",
        url: "/api/subscription/kaspi",
        ...(item.raw !== undefined
          ? { headers: { ...friend.headers, "content-type": "application/json" }, payload: item.raw }
          : { payload: item.body as object })
      });
      expect(res.statusCode, JSON.stringify(item.body ?? item.raw)).toBe(400);
      expect(res.json(), JSON.stringify(item.body ?? item.raw)).toEqual({ error: item.error });
    }
    expect((db.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM user_bans").get() as { n: number }).n).toBe(0);
  });

  it("ручной чек (фото/PDF) принимается как pending, дубль своего возвращается, чужой дубль банит", async () => {
    const { app, db } = await makeSecureApp();
    const photo = { kind: "photo", fileId: "FILE-1", fileName: "receipt.jpg", mimeType: "image/jpeg" };
    const first = await api(app, {
      ...withInitData(REMOTE, 202),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: photo
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      ok: true,
      duplicate: false,
      message: "Чек принят и ожидает ручной проверки администратора.",
      payment: expect.objectContaining({
        id: expect.any(Number),
        provider: "kaspi",
        status: "pending",
        amount: 4500,
        currency: "KZT",
        days: 30,
        createdAt: NOW,
        updatedAt: NOW,
        paidAt: null,
        reviewedAt: null,
        note: null,
        operationId: null,
        receiptUrl: null,
        receiptKind: "photo",
        riskFlags: ["manual_review"]
      })
    });
    const paymentId = (first.json() as { payment: { id: number } }).payment.id;

    // Повторная отправка того же чека тем же пользователем — идемпотентный дубль.
    const again = await api(app, {
      ...withInitData(REMOTE, 202),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { fileId: "FILE-1", fileName: "receipt.jpg", mimeType: "image/jpeg" }
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      ok: true,
      duplicate: true,
      message: "Этот чек уже отправлен и ожидает проверки.",
      payment: { id: paymentId, status: "pending" }
    });
    expect((db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'kaspi'").get() as { n: number }).n).toBe(1);

    // Тот же чек от другого пользователя — отказ 400, бан и запись rejected.
    const other = await api(app, {
      ...withInitData(REMOTE, 303),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: photo
    });
    expect(other.statusCode).toBe(400);
    expect(other.json()).toMatchObject({
      error: "Этот чек уже использован другим пользователем. Отправка чеков заблокирована.",
      banned: true,
      payment: { provider: "kaspi", status: "rejected", riskFlags: ["duplicate_fingerprint"] }
    });

    // Забаненный пользователь дальше получает 403 на любую отправку.
    const banned = await api(app, {
      ...withInitData(REMOTE, 303),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { kind: "photo", fileId: "FILE-2", fileName: "other.jpg", mimeType: "image/jpeg" }
    });
    expect(banned.statusCode).toBe(403);
    expect(banned.json()).toEqual({
      error: "Отправка чеков ограничена: пользователь заблокирован",
      banned: true
    });
  });

  it("официальная ссылка проверяется через kaspiFetchImpl: verified, дубль, unverified и mismatch с баном", async () => {
    const pageFor = (op: string) =>
      new Response(`<html><body><h1>Чек Kaspi</h1><p>Операция ${op}</p><p>Сумма 4 500 ₸</p></body></html>`, {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    const fetchMock = vi.fn(async () => pageFor("123456789012"));
    const { app, db } = await makeSecureApp({ kaspiFetchImpl: fetchMock as unknown as typeof fetch });

    const receipt = (op: string) =>
      `Kaspi Bank\nНомер операции: ${op}\nСумма перевода: 4 500 ₸\nДата операции: 10.01.2027 12:00\nhttps://kaspi.kz/receipts/${op}`;

    const verified = await api(app, {
      ...withInitData(REMOTE, 202),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { text: receipt("123456789012") }
    });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({
      ok: true,
      duplicate: false,
      message: "Чек принят и ожидает проверки администратором.",
      payment: {
        provider: "kaspi",
        status: "pending",
        amount: 4500,
        currency: "KZT",
        days: 30,
        operationId: "123456789012",
        receiptUrl: "https://kaspi.kz/receipts/123456789012",
        receiptKind: "text",
        riskFlags: []
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = (fetchMock.mock.calls[0] as unknown as [string, RequestInit]);
    expect(calledUrl).toBe("https://kaspi.kz/receipts/123456789012");
    expect(calledInit.method).toBe("GET");

    // Тот же чек повторно не ходит в сеть и не создаёт вторую запись.
    const duplicate = await api(app, {
      ...withInitData(REMOTE, 202),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { text: receipt("123456789012") }
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({ ok: true, duplicate: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Сетевая ошибка проверки страницы не банит: чек остаётся pending с флагом unverified.
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    const unverified = await api(app, {
      ...withInitData(REMOTE, 404),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { text: receipt("223456789012") }
    });
    expect(unverified.statusCode).toBe(200);
    expect(unverified.json()).toMatchObject({
      ok: true,
      duplicate: false,
      payment: {
        status: "pending",
        operationId: "223456789012",
        riskFlags: ["public_page_unverified"]
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Публичная страница сообщает, что чек не найден — отказ 400 и бан.
    fetchMock.mockResolvedValueOnce(
      new Response("<html><body>Чек не найден</body></html>", { status: 200, headers: { "content-type": "text/html" } })
    );
    const mismatch = await api(app, {
      ...withInitData(REMOTE, 505),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { text: receipt("323456789012") }
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json()).toMatchObject({
      error: "Чек не прошёл проверку публичной страницы Kaspi. Отправка чеков заблокирована.",
      banned: true,
      payment: { status: "rejected", riskFlags: ["public_page_mismatch"] }
    });
    expect(db.prepare("SELECT reason FROM user_bans WHERE user_id = '505'").get()).toEqual({
      reason: "Поддельный чек Kaspi (несовпадение публичной страницы)"
    });
    const afterMismatch = await api(app, {
      ...withInitData(REMOTE, 505),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { text: receipt("423456789012") }
    });
    expect(afterMismatch.statusCode).toBe(403);
  });

  it("неофициальный «kaspi»-домен — 400 с баном; без fetchImpl страница чека unverified", async () => {
    const fetchMock = vi.fn();
    const { app } = await makeSecureApp({ kaspiFetchImpl: fetchMock as unknown as typeof fetch });
    const fakeDomain = await api(app, {
      ...withInitData(REMOTE, 606),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: {
        text:
          "Номер операции: 523456789012\nСумма перевода: 4 500 ₸\nДата операции: 10.01.2027 12:00\n" +
          "https://kaspi-pay.example/receipt/523456789012"
      }
    });
    expect(fakeDomain.statusCode).toBe(400);
    expect(fakeDomain.json()).toMatchObject({
      error: "Чек не прошёл проверку: ссылка ведёт на неофициальный домен Kaspi. Отправка чеков заблокирована.",
      banned: true,
      payment: { status: "rejected", riskFlags: ["unofficial_domain"] }
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Приложение без kaspiFetchImpl не проверяет публичную страницу и помечает чек unverified.
    const noFetch = await makeSecureApp();
    const res = await api(noFetch.app, {
      ...withInitData(REMOTE, 707),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: {
        text:
          "Номер операции: 623456789012\nСумма перевода: 4 500 ₸\nДата операции: 10.01.2027 12:00\n" +
          "https://kaspi.kz/receipts/623456789012"
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      duplicate: false,
      payment: { status: "pending", riskFlags: ["public_page_unverified"] }
    });
  });

  it("забаненный профиль не может отправить чек (403)", async () => {
    const { app, db } = await makeSecureApp();
    banUser(db, FRIEND, { reason: "Спам", now: NOW - 100 });
    const res = await api(app, {
      ...withInitData(REMOTE, 202),
      method: "POST",
      url: "/api/subscription/kaspi",
      payload: { kind: "photo", fileId: "FILE-X", fileName: "x.jpg", mimeType: "image/jpeg" }
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      error: "Отправка чеков ограничена: пользователь заблокирован",
      banned: true
    });
    expect((db.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number }).n).toBe(0);
  });
});
