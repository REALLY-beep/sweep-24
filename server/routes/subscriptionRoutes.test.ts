import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../app";
import { openDb, setMeta } from "../db";
import { TELEGRAM_META } from "../../shared/telegram";
import { DAY_MS, DEFAULT_TARIFF_SETTINGS, normalizeTariffSettings, type PaymentDTO } from "../../shared/subscription";
import { USDT_TON_MASTER_ADDRESS, encodeTonFriendlyAddress } from "../../shared/tonAddress";
import type { SecretCipher } from "../services/telegramConnection";
import {
  activateSubscription,
  banUser,
  writeTariffSettings
} from "../services/subscriptions";
import { createStarsInvoice, submitKaspiReceipt } from "../services/payments";
import {
  saveSubscriptionMirror,
  saveSubscriptionPaymentsMirror
} from "../services/subscriptionMirror";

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

async function makeSecureApp(
  opts: {
    paidOwner?: boolean;
    kaspiFetchImpl?: typeof fetch;
    usdtFetchImpl?: typeof fetch;
    usdtApiKey?: string;
    onSubscriptionChanged?: () => void | Promise<void>;
  } = {}
) {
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
    kaspiFetchImpl: opts.kaspiFetchImpl,
    usdtFetchImpl: opts.usdtFetchImpl,
    usdtApiKey: opts.usdtApiKey,
    onSubscriptionChanged: opts.onSubscriptionChanged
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

  it("зеркало серверной подписки используется для default, но не для других профилей", async () => {
    const { app, db } = await makeSecureApp({ paidOwner: false });
    const payment: PaymentDTO = {
      id: 9001,
      provider: "stars",
      status: "approved",
      amount: 600,
      currency: "XTR",
      days: 30,
      createdAt: NOW - 5000,
      updatedAt: NOW - 4000,
      paidAt: NOW - 4000,
      reviewedAt: NOW - 4000,
      note: null,
      operationId: "stars-op-1",
      receiptUrl: null,
      receiptKind: null,
      riskFlags: []
    };
    saveSubscriptionMirror(db, {
      syncedAt: NOW + 100,
      startedAt: NOW - 1000,
      expiresAt: NOW + 30 * DAY_MS,
      banned: false,
      banReason: null,
      tariff: normalizeTariffSettings({ ...DEFAULT_TARIFF_SETTINGS, starsAmount: 777 })
    });
    saveSubscriptionPaymentsMirror(db, { syncedAt: NOW + 100, items: [payment] });

    const info = await api(app, { ...LOCAL, method: "GET", url: "/api/subscription" });
    expect(info.statusCode).toBe(200);
    expect(info.json()).toMatchObject({
      plan: "paid",
      active: true,
      banned: false,
      startedAt: NOW - 1000,
      expiresAt: NOW + 30 * DAY_MS,
      price: { stars: 777 },
      tariff: { starsAmount: 777 },
      features: { sync: true, unlimitedWatchlists: true }
    });

    const payments = await api(app, { ...LOCAL, method: "GET", url: "/api/subscription/payments" });
    expect(payments.statusCode).toBe(200);
    expect(payments.json()).toEqual({ items: [payment] });

    // Зеркало владельца не протекает в профиль друга и в его историю платежей.
    const friendInfo = await api(app, {
      ...withInitData(LOCAL, Number(FRIEND)),
      method: "GET",
      url: "/api/subscription"
    });
    expect(friendInfo.statusCode).toBe(200);
    expect(friendInfo.json()).toMatchObject({ plan: "free", active: false, expiresAt: null, price: { stars: 600 } });
    const friendPayments = await api(app, {
      ...withInitData(LOCAL, Number(FRIEND)),
      method: "GET",
      url: "/api/subscription/payments"
    });
    expect(friendPayments.json()).toEqual({ items: [] });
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

describe("Маршруты подписки: USDT (TON)", () => {
  const WALLET = DEFAULT_TARIFF_SETTINGS.usdtAddress;
  const SENDER = encodeTonFriendlyAddress("0:" + "5".repeat(64)) as string;
  const TX_HASH = "b".repeat(64);

  function tonEvent(
    invoice: { paymentId: number; amount: number; memo: string },
    eventId = "route-evt-1"
  ) {
    return {
      event_id: eventId,
      timestamp: Math.floor(NOW / 1000),
      actions: [
        {
          type: "JettonTransfer",
          status: "ok",
          JettonTransfer: {
            sender: { address: SENDER },
            recipient: { address: WALLET },
            amount: String(Math.round(invoice.amount * 1_000_000)),
            jetton: { address: USDT_TON_MASTER_ADDRESS, decimals: "6", symbol: "USDT" },
            comment: invoice.memo
          }
        }
      ],
      base_transactions: [{ hash: TX_HASH, lt: "42" }]
    };
  }

  function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }

  it("POST /api/subscription/usdt: авторизация, строгое тело, создание/переиспользование/rotate, 403 и usdtInvoice в GET", async () => {
    const changed = vi.fn();
    const { app, db } = await makeSecureApp({ onSubscriptionChanged: changed });
    const friend = withInitData(REMOTE, 202);

    // Удалённый доступ без подписи запрещён.
    const anon = await api(app, { ...REMOTE, method: "POST", url: "/api/subscription/usdt", payload: {} });
    expect(anon.statusCode).toBe(401);
    expect(changed).not.toHaveBeenCalled();

    const invalid: { raw?: string; body?: unknown; error: string }[] = [
      { body: [], error: "Тело запроса должно быть JSON-объектом" },
      { raw: "null", error: "Тело запроса должно быть JSON-объектом" },
      { raw: "\"usdt\"", error: "Тело запроса должно быть JSON-объектом" },
      { body: { rotate: "yes" }, error: "Поле rotate должно быть boolean" },
      { body: { rotate: 1 }, error: "Поле rotate должно быть boolean" },
      { body: { extra: 1 }, error: "Неподдерживаемое поле: extra" },
      { body: { rotate: false, extra: 1 }, error: "Неподдерживаемое поле: extra" }
    ];
    for (const item of invalid) {
      const res = await api(app, {
        ...friend,
        method: "POST",
        url: "/api/subscription/usdt",
        ...(item.raw !== undefined
          ? { headers: { ...friend.headers, "content-type": "application/json" }, payload: item.raw }
          : { payload: item.body as object })
      });
      expect(res.statusCode, JSON.stringify(item.body ?? item.raw)).toBe(400);
      expect(res.json(), JSON.stringify(item.body ?? item.raw)).toEqual({ error: item.error });
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 0 });
    expect(changed).not.toHaveBeenCalled();

    // Пустое тело без Content-Type — допустимо: создаётся счёт 10.01 USDT.
    const created = await api(app, { ...friend, method: "POST", url: "/api/subscription/usdt" });
    expect(created.statusCode).toBe(200);
    const createdBody = created.json() as {
      ok: boolean;
      reused: boolean;
      invoice: { paymentId: number; amount: number; currency: string; days: number; address: string; memo: string; createdAt: number };
    };
    expect(createdBody).toMatchObject({
      ok: true,
      reused: false,
      invoice: {
        amount: 10.01,
        currency: "USDT",
        days: 30,
        address: WALLET,
        createdAt: NOW
      }
    });
    expect(createdBody.invoice.paymentId).toBeGreaterThan(0);
    expect(createdBody.invoice.memo).toMatch(/^sw24-usdt-[0-9a-f]{16}$/);
    expect(changed).toHaveBeenCalledTimes(1);

    // GET /api/subscription отдаёт активный счёт и цену USDT.
    const info = await api(app, { ...friend, method: "GET", url: "/api/subscription" });
    expect(info.statusCode).toBe(200);
    expect(info.json()).toMatchObject({
      usdtInvoice: createdBody.invoice,
      price: { stars: 600, kzt: 4500, usdt: 10, durationDays: 30 }
    });

    // Повторный POST {} переиспользует счёт и не будит runtime.
    const reused = await api(app, { ...friend, method: "POST", url: "/api/subscription/usdt", payload: {} });
    expect(reused.statusCode).toBe(200);
    expect(reused.json()).toEqual({ ok: true, reused: true, invoice: createdBody.invoice });
    expect(changed).toHaveBeenCalledTimes(1);

    // rotate=true отменяет прежний счёт и создаёт новый с другим memo.
    const rotated = await api(app, {
      ...friend,
      method: "POST",
      url: "/api/subscription/usdt",
      payload: { rotate: true }
    });
    expect(rotated.statusCode).toBe(200);
    const rotatedBody = rotated.json() as typeof createdBody;
    expect(rotatedBody.ok).toBe(true);
    expect(rotatedBody.reused).toBe(false);
    expect(rotatedBody.invoice.paymentId).not.toBe(createdBody.invoice.paymentId);
    expect(rotatedBody.invoice.memo).not.toBe(createdBody.invoice.memo);
    expect(rotatedBody.invoice.amount).toBe(10.01);
    expect(changed).toHaveBeenCalledTimes(2);
    const oldRow = db
      .prepare("SELECT status, note FROM payments WHERE id = ?")
      .get(createdBody.invoice.paymentId) as { status: string; note: string };
    expect(oldRow).toEqual({ status: "cancelled", note: "Заменён новым счётом USDT" });
    expect((await api(app, { ...friend, method: "GET", url: "/api/subscription" })).json()).toMatchObject({
      usdtInvoice: rotatedBody.invoice
    });

    // Забаненный профиль получает 403 и не создаёт счёт.
    banUser(db, "707", { reason: "Спам", now: NOW });
    const banned = await api(app, {
      ...withInitData(REMOTE, 707),
      method: "POST",
      url: "/api/subscription/usdt",
      payload: {}
    });
    expect(banned.statusCode).toBe(403);
    expect(banned.json()).toEqual({ error: "Отправка платежей ограничена: пользователь заблокирован" });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("POST /api/subscription/usdt/check: строгое тело, pending/paid/not_found, 502 при сбое TON API и хук активации", async () => {
    const fetchMock = vi.fn();
    const changed = vi.fn();
    const { app, db } = await makeSecureApp({
      usdtFetchImpl: fetchMock as unknown as typeof fetch,
      usdtApiKey: "route-ton-key",
      onSubscriptionChanged: changed
    });
    const friend = withInitData(REMOTE, 202);
    const check = (body?: unknown, extra: Partial<InjectOptions> = {}) =>
      api(app, {
        ...friend,
        method: "POST",
        url: "/api/subscription/usdt/check",
        ...(body !== undefined ? { payload: body as object } : {}),
        ...extra
      });

    const anon = await api(app, { ...REMOTE, method: "POST", url: "/api/subscription/usdt/check", payload: {} });
    expect(anon.statusCode).toBe(401);

    const invalid: { raw?: string; body?: unknown; error: string }[] = [
      { body: [], error: "Тело запроса должно быть JSON-объектом" },
      { raw: "null", error: "Тело запроса должно быть JSON-объектом" },
      { raw: "202", error: "Тело запроса должно быть JSON-объектом" },
      { body: { paymentId: 0 }, error: "Поле paymentId должно быть положительным целым числом" },
      { body: { paymentId: -5 }, error: "Поле paymentId должно быть положительным целым числом" },
      { body: { paymentId: 1.5 }, error: "Поле paymentId должно быть положительным целым числом" },
      { body: { paymentId: "1" }, error: "Поле paymentId должно быть положительным целым числом" },
      { body: { paymentId: Number.MAX_SAFE_INTEGER + 2 }, error: "Поле paymentId должно быть положительным целым числом" },
      { body: { extra: true }, error: "Неподдерживаемое поле: extra" }
    ];
    for (const item of invalid) {
      const rawCase = item.raw !== undefined;
      const res = await check(undefined, rawCase
        ? { headers: { ...friend.headers, "content-type": "application/json" }, payload: item.raw }
        : { payload: item.body as object });
      expect(res.statusCode, JSON.stringify(item.body ?? item.raw)).toBe(400);
      expect(res.json(), JSON.stringify(item.body ?? item.raw)).toEqual({ error: item.error });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();

    // Без счёта: not_found без обращения к сети.
    const empty = await check();
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      ok: true,
      status: "not_found",
      message: "Активного счёта USDT нет — создайте новый счёт.",
      payment: null,
      invoice: null,
      expiresAt: null
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Создаём счёт (хук #1).
    const created = await api(app, { ...friend, method: "POST", url: "/api/subscription/usdt", payload: {} });
    expect(created.statusCode).toBe(200);
    const invoice = (created.json() as { invoice: { paymentId: number; amount: number; memo: string; createdAt: number } }).invoice;
    expect(changed).toHaveBeenCalledTimes(1);

    // Перевод ещё не пришёл → pending.
    fetchMock.mockResolvedValueOnce(jsonResponse({ events: [] }));
    const pending = await check({});
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toMatchObject({
      ok: true,
      status: "pending",
      payment: { id: invoice.paymentId, provider: "usdt", status: "pending", amount: 10.01, currency: "USDT" },
      invoice,
      expiresAt: null
    });
    expect((pending.json() as { message: string }).message).toContain("Перевод USDT пока не найден");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [tonUrl, tonInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tonUrl).toBe(`https://tonapi.io/v2/accounts/${encodeURIComponent(WALLET)}/events?limit=10`);
    expect((tonInit.headers as Record<string, string>).Authorization).toBe("Bearer route-ton-key");
    expect(changed).toHaveBeenCalledTimes(1);

    // Сеть TON API недоступна → 502 с текстом ошибки, платёж и подписка не меняются.
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    const failed = await check({ paymentId: invoice.paymentId });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({ error: "Не удалось проверить оплату в сети TON: network down" });
    expect(changed).toHaveBeenCalledTimes(1);
    expect((await api(app, { ...friend, method: "GET", url: "/api/subscription" })).json()).toMatchObject({
      plan: "free",
      active: false,
      usdtInvoice: invoice
    });

    // Пришёл подходящий перевод → paid, подписка активирована, хук #2.
    fetchMock.mockResolvedValueOnce(jsonResponse({ events: [tonEvent(invoice)] }));
    const paid = await check({ paymentId: invoice.paymentId });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({
      ok: true,
      status: "paid",
      message: "✅ Оплата USDT получена — подписка продлена.",
      payment: {
        id: invoice.paymentId,
        provider: "usdt",
        status: "approved",
        amount: 10.01,
        currency: "USDT",
        days: 30,
        operationId: "route-evt-1",
        receiptUrl: `https://tonviewer.com/transaction/${TX_HASH}`,
        receiptKind: "url"
      },
      invoice,
      expiresAt: NOW + 30 * DAY_MS
    });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const info = await api(app, { ...friend, method: "GET", url: "/api/subscription" });
    expect(info.json()).toMatchObject({
      plan: "paid",
      active: true,
      expiresAt: NOW + 30 * DAY_MS,
      usdtInvoice: null
    });

    // Повторная проверка уже оплаченного счёта не ходит в сеть; хук пробуждения допустимо вызывается снова.
    const repeated = await check();
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toMatchObject({
      status: "paid",
      payment: { id: invoice.paymentId, status: "approved" },
      expiresAt: NOW + 30 * DAY_MS
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(changed).toHaveBeenCalledTimes(3);

    // Чужой/несуществующий paymentId — not_found без сети.
    const foreign = await check({ paymentId: 999_999 });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.json()).toMatchObject({
      status: "not_found",
      message: "Счёт USDT не найден.",
      payment: null,
      invoice: null,
      expiresAt: NOW + 30 * DAY_MS
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt'").get()).toEqual({ n: 1 });
  });
});
