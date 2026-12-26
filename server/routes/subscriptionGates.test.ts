import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, HTTPMethods, InjectOptions } from "fastify";
import { buildApp, type AppOptions } from "../app";
import { getMeta, openDb, setMeta, type Db } from "../db";
import { TELEGRAM_DEVICE_TOKEN_HEADER } from "../../shared/devices";
import { TELEGRAM_META } from "../../shared/telegram";
import { DAY_MS } from "../../shared/subscription";
import { emptySyncSnapshot } from "../../shared/sync";
import { confirmDeviceLink, inspectDeviceLinkCode } from "../services/deviceAuth";
import { activateSubscription, banUser } from "../services/subscriptions";
import { ensureUserProfile } from "../services/profiles";
import { createWatchlist, getWatchlists } from "../services/queries";
import { enqueueListingNotification, type ListingNotificationSnapshot } from "../services/notifications";
import { getSyncRevision } from "../services/syncRevision";
import type { SecretCipher } from "../services/telegramConnection";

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

async function makeApp(opts: {
  checkQueryWatchlists?: AppOptions["checkQueryWatchlists"];
  telegramFetchImpl?: AppOptions["telegramFetchImpl"];
} = {}) {
  const db = openDb(":memory:");
  // Персональный бот владельца: нужен для привязки устройств и Telegram-профилей.
  setMeta(db, TELEGRAM_META.provider, "personal");
  setMeta(db, TELEGRAM_META.username, "sweep24_kz_bot");
  setMeta(db, TELEGRAM_META.token, CIPHER_FIXTURE);
  setMeta(db, TELEGRAM_META.owner, OWNER);
  let clock = NOW;
  const app = buildApp({
    db,
    mode: "olx",
    version: "1.0.0",
    secretCipher: cipher,
    now: () => clock,
    checkQueryWatchlists: opts.checkQueryWatchlists,
    telegramFetchImpl: opts.telegramFetchImpl
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  return {
    app,
    db,
    setNow: (value: number) => {
      clock = value;
    }
  };
}

interface RequestOptions {
  headers?: Record<string, string | string[]>;
  body?: unknown;
}

function remoteInject(method: HTTPMethods, url: string, opts: RequestOptions = {}): InjectOptions {
  return {
    remoteAddress: "192.0.2.10",
    method,
    url,
    headers: { host: "remote.example.test", ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { payload: opts.body as object } : {})
  };
}

function localInject(method: HTTPMethods, url: string, opts: RequestOptions = {}): InjectOptions {
  return {
    remoteAddress: "127.0.0.1",
    method,
    url,
    headers: { host: "localhost:8790", ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { payload: opts.body as object } : {})
  };
}

async function linkDevice(app: FastifyInstance, db: Db, at: number, userId: number) {
  const created = await app.inject(remoteInject("POST", "/api/device-links", {
    body: { name: "ПК Друга", platform: "windows" }
  }));
  if (created.statusCode !== 201) throw new Error(`device-links: ${created.statusCode} ${created.body}`);
  const start = created.json() as { requestId: string; pollToken: string; url: string };
  const code = (new URL(start.url).searchParams.get("start") ?? "").replace(/^dl_/, "");
  const inspected = inspectDeviceLinkCode(db, code, at);
  if (inspected.status !== "pending") throw new Error(`Ожидалась заявка, получено: ${inspected.status}`);
  const confirmed = confirmDeviceLink(db, inspected.requestId, userId, { username: "friend", firstName: "Друг" }, at);
  if (!confirmed.ok) throw new Error(`Не удалось подтвердить заявку: ${confirmed.reason}`);
  const polled = await app.inject(remoteInject("POST", "/api/device-links/poll", {
    body: { requestId: start.requestId, pollToken: start.pollToken }
  }));
  if (polled.statusCode !== 200) throw new Error(`poll: ${polled.statusCode} ${polled.body}`);
  const body = polled.json() as { status: string; deviceToken: string; device: { id: string } };
  if (body.status !== "linked") throw new Error(`Ожидалась привязка, получено: ${body.status}`);
  return { token: body.deviceToken, id: body.device.id };
}

describe("Гейт синхронизации на платный тариф", () => {
  it("GET/POST /api/sync на бесплатном тарифе отвечают 402, на платном работают, /api/devices не гейтится", async () => {
    const { app, db, setNow } = await makeApp();
    const linked = await linkDevice(app, db, NOW, Number(FRIEND));
    const headers = { [TELEGRAM_DEVICE_TOKEN_HEADER]: linked.token };

    // Бесплатный профиль: синхронизация закрыта до чтения тела и валидации снимка.
    for (const [method, url, body] of [
      ["GET", "/api/sync", undefined],
      ["POST", "/api/sync", { snapshot: emptySyncSnapshot() }],
      ["POST", "/api/sync", { garbage: true }]
    ] as [HTTPMethods, string, unknown][]) {
      const res = await app.inject(remoteInject(method, url, { headers, ...(body !== undefined ? { body } : {}) }));
      expect(res.statusCode, `${method} ${url}`).toBe(402);
      expect(res.json(), `${method} ${url}`).toEqual({ error: "Синхронизация доступна на платном тарифе" });
    }
    expect(getMeta(db, "sync_server_revision")).toBeNull();
    expect(getSyncRevision(db, FRIEND)).toBe(0);

    // Список устройств доступен и на бесплатном тарифе.
    const devices = await app.inject(remoteInject("GET", "/api/devices", { headers }));
    expect(devices.statusCode).toBe(200);
    expect((devices.json() as { items: { id: string; lastSyncAt: number | null }[] }).items).toEqual([
      expect.objectContaining({ id: linked.id, lastSyncAt: null })
    ]);

    // Платный тариф открывает чтение и запись снимка.
    activateSubscription(db, FRIEND, 30, { now: NOW });
    const got = await app.inject(remoteInject("GET", "/api/sync", { headers }));
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual({ revision: 0, snapshot: emptySyncSnapshot() });
    const pushed = await app.inject(remoteInject("POST", "/api/sync", {
      headers,
      body: { snapshot: emptySyncSnapshot() }
    }));
    expect(pushed.statusCode).toBe(200);
    expect(pushed.json()).toMatchObject({ revision: 1 });
    expect(getSyncRevision(db, FRIEND)).toBe(1);
    const devicesAfter = await app.inject(remoteInject("GET", "/api/devices", { headers }));
    expect((devicesAfter.json() as { items: { id: string; lastSyncAt: number | null }[] }).items[0]).toMatchObject({
      id: linked.id,
      lastSyncAt: NOW
    });

    // За миллисекунду до окончания ещё активна, в момент окончания — уже 402.
    setNow(NOW + 30 * DAY_MS - 1);
    expect((await app.inject(remoteInject("GET", "/api/sync", { headers }))).statusCode).toBe(200);
    setNow(NOW + 30 * DAY_MS);
    const expiredGet = await app.inject(remoteInject("GET", "/api/sync", { headers }));
    expect(expiredGet.statusCode).toBe(402);
    expect(expiredGet.json()).toEqual({ error: "Синхронизация доступна на платном тарифе" });
    const expiredPost = await app.inject(remoteInject("POST", "/api/sync", {
      headers,
      body: { snapshot: emptySyncSnapshot() }
    }));
    expect(expiredPost.statusCode).toBe(402);
    // Ревизия и устройства после окончания подписки сохраняются.
    expect(getSyncRevision(db, FRIEND)).toBe(1);
    expect((await app.inject(remoteInject("GET", "/api/devices", { headers }))).statusCode).toBe(200);

    // Ручное продление снова открывает синхронизацию, бан — закрывает.
    activateSubscription(db, FRIEND, 30, { now: NOW + 30 * DAY_MS });
    expect((await app.inject(remoteInject("GET", "/api/sync", { headers }))).statusCode).toBe(200);
    banUser(db, FRIEND, { reason: "Спам", now: NOW + 30 * DAY_MS + 1 });
    const banned = await app.inject(remoteInject("GET", "/api/sync", { headers }));
    expect(banned.statusCode).toBe(402);
    expect(banned.json()).toEqual({ error: "Синхронизация доступна на платном тарифе" });
  });

  it("POST /api/sync/run локально: бесплатному 402, платному без привязки — 409", async () => {
    const { app, db, setNow } = await makeApp();
    const free = await app.inject(localInject("POST", "/api/sync/run"));
    expect(free.statusCode).toBe(402);
    expect(free.json()).toEqual({ error: "Синхронизация доступна на платном тарифе" });

    // Валидация тела и локальности остаётся раньше проверки тарифа.
    expect((await app.inject(localInject("POST", "/api/sync/run", { body: { extra: 1 } }))).statusCode).toBe(400);
    expect((await app.inject(remoteInject("POST", "/api/sync/run"))).statusCode).toBe(403);

    activateSubscription(db, undefined, 30, { now: NOW });
    const paidUnlinked = await app.inject(localInject("POST", "/api/sync/run"));
    expect(paidUnlinked.statusCode).toBe(409);
    expect(paidUnlinked.json()).toEqual({ error: "Сначала привяжите устройство к Telegram-аккаунту" });

    // После окончания подписки снова 402.
    setNow(NOW + 30 * DAY_MS);
    const expired = await app.inject(localInject("POST", "/api/sync/run"));
    expect(expired.statusCode).toBe(402);
    expect(expired.json()).toEqual({ error: "Синхронизация доступна на платном тарифе" });
  });
});

describe("Гейт уведомлений на платный тариф", () => {
  it("enqueueListingNotification не ставит сигналы бесплатному и ставит платному", () => {
    const db = openDb(":memory:");
    cleanups.push(() => db.close());
    setMeta(db, TELEGRAM_META.provider, "personal");
    setMeta(db, TELEGRAM_META.token, CIPHER_FIXTURE);
    setMeta(db, TELEGRAM_META.owner, OWNER);
    ensureUserProfile(db, FRIEND, { chatId: FRIEND, username: "friend", firstName: "Друг" }, NOW - 5000);
    const wl = createWatchlist(db, "iphone 13 pro 256", NOW, { name: "Айфон" }, FRIEND);
    if (!wl.ok) throw new Error(wl.error);
    const watchlistId = wl.data.watchlist.id;
    const snapshot = (id: string): ListingNotificationSnapshot => ({
      id,
      title: "iPhone 13 Pro 256GB",
      price: 150_000,
      city: "Алматы",
      discountPct: 25,
      verdict: "deal",
      score: 85,
      url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
      source: "olx"
    });
    const count = () =>
      Number((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ?").get(FRIEND) as { n: number }).n);

    // Бесплатный профиль: будь то без подписки или с истёкшей — очередь не пополняется.
    expect(enqueueListingNotification(db, snapshot("lot-free"), [watchlistId], NOW, cipher, FRIEND)).toBe(false);
    expect(count()).toBe(0);
    activateSubscription(db, FRIEND, 30, { now: NOW - 40 * DAY_MS });
    expect(enqueueListingNotification(db, snapshot("lot-expired"), [watchlistId], NOW, cipher, FRIEND)).toBe(false);
    expect(count()).toBe(0);

    // Платный профиль: сигнал ставится в очередь.
    activateSubscription(db, FRIEND, 30, { now: NOW - 1000 });
    expect(enqueueListingNotification(db, snapshot("lot-paid"), [watchlistId], NOW, cipher, FRIEND)).toBe(true);
    expect(count()).toBe(1);
    expect(db.prepare("SELECT status, user_id, listing_id FROM notifications WHERE user_id = ?").get(FRIEND)).toEqual({
      status: "pending",
      user_id: FRIEND,
      listing_id: "lot-paid"
    });

    // После истечения подписки новые лоты не ставятся, старая очередь остаётся.
    const expiresAt = NOW - 1000 + 30 * DAY_MS;
    expect(enqueueListingNotification(db, snapshot("lot-after"), [watchlistId], expiresAt, cipher, FRIEND)).toBe(false);
    expect(count()).toBe(1);
  });

  it("POST /api/notifications/test: бесплатному 402, платному без Telegram 409, платному с Telegram отправляет", async () => {
    const telegramFetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
    );
    const { app, db } = await makeApp({ telegramFetchImpl });
    ensureUserProfile(db, FRIEND, { chatId: FRIEND, username: "friend", firstName: "Друг" }, NOW - 5000);
    const friendHeaders = { "x-telegram-init-data": signInitData(Number(FRIEND)) };

    // Бесплатный владелец (локальный пульт) — 402.
    const freeOwner = await app.inject(localInject("POST", "/api/notifications/test"));
    expect(freeOwner.statusCode).toBe(402);
    expect(freeOwner.json()).toEqual({ error: "Проверка уведомлений доступна на платном тарифе" });

    // Бесплатный Telegram-пользователь — тоже 402, до проверки получателя.
    const freeFriend = await app.inject(remoteInject("POST", "/api/notifications/test", { headers: friendHeaders }));
    expect(freeFriend.statusCode).toBe(402);
    expect(freeFriend.json()).toEqual({ error: "Проверка уведомлений доступна на платном тарифе" });
    expect(telegramFetchImpl).not.toHaveBeenCalled();

    // Истёкшая подписка владельца — 402.
    activateSubscription(db, undefined, 30, { now: NOW - 31 * DAY_MS });
    const expiredOwner = await app.inject(localInject("POST", "/api/notifications/test"));
    expect(expiredOwner.statusCode).toBe(402);

    // Платный владелец без настроенного чата — 409 «Telegram не настроен».
    activateSubscription(db, undefined, 30, { now: NOW - 1000 });
    const ownerNoTelegram = await app.inject(localInject("POST", "/api/notifications/test"));
    expect(ownerNoTelegram.statusCode).toBe(409);
    expect(ownerNoTelegram.json()).toEqual({ error: "Telegram не настроен" });

    // Платный пользователь с привязанным чатом: сообщение уходит в его чат.
    activateSubscription(db, FRIEND, 30, { now: NOW - 1000 });
    const sent = await app.inject(remoteInject("POST", "/api/notifications/test", { headers: friendHeaders }));
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ ok: true });
    expect(telegramFetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = telegramFetchImpl.mock.calls[0];
    expect(String(url)).toContain("https://api.telegram.org/bot");
    expect(JSON.parse(String(init!.body))).toMatchObject({ chat_id: FRIEND });

    // Непустое тело отклоняется до гейта.
    const badBody = await app.inject(localInject("POST", "/api/notifications/test", { body: { extra: 1 } }));
    expect(badBody.statusCode).toBe(400);
  });
});

describe("Лимит активных поисков на бесплатном тарифе (API)", () => {
  it("второй поиск создаётся на паузе, включение сверх лимита — 409, на платном лимит снимается", async () => {
    const hook = vi.fn(async () => ({ matched: 0 }));
    const { app, db, setNow } = await makeApp({ checkQueryWatchlists: hook });
    const create = (query: string, name: string) =>
      app.inject(localInject("POST", "/api/watchlists", { body: { query, name } }));
    const patch = (id: number, body: Record<string, unknown>) =>
      app.inject(localInject("PATCH", `/api/watchlists/${id}`, { body }));

    const first = await create("iphone 13 pro 256", "Айфон");
    expect(first.statusCode).toBe(201);
    const firstBody = first.json() as {
      watchlist: { id: number; active: boolean; name: string | null };
      retroMatched: number;
      checked: number;
      matched: number;
      pausedByLimit?: boolean;
    };
    expect(firstBody.watchlist).toMatchObject({ active: true, name: "Айфон" });
    expect(firstBody.pausedByLimit).toBeUndefined();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith({ watchlistId: firstBody.watchlist.id, queue: false });

    // Второй активный поиск на free создаётся на паузе и без ретро-проверки.
    const second = await create("samsung galaxy s23 ultra 256", "Самсунг");
    expect(second.statusCode).toBe(201);
    const secondBody = second.json() as typeof firstBody;
    expect(secondBody.pausedByLimit).toBe(true);
    expect(secondBody.watchlist).toMatchObject({ active: false, name: "Самсунг" });
    expect(secondBody.retroMatched).toBe(0);
    expect(secondBody.checked).toBe(0);
    expect(secondBody.matched).toBe(0);
    expect(hook).toHaveBeenCalledTimes(1);

    // Переименование приостановленного поиска не активирует его и не упирается в лимит.
    const rename = await patch(secondBody.watchlist.id, { name: "Галакси" });
    expect(rename.statusCode).toBe(200);
    expect(rename.json()).toEqual({ ok: true });

    const limitMessage =
      "На бесплатном тарифе активен только один поиск. Поставьте другой на паузу или оформите подписку SWEEP (24).";
    const conflict = await patch(secondBody.watchlist.id, { active: true });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: limitMessage, code: "watchlist_limit" });
    expect(getWatchlists(db, "default").filter((w) => w.active).map((w) => w.id)).toEqual([firstBody.watchlist.id]);

    // Освободили слот — второй включается; первый теперь включить нельзя.
    expect((await patch(firstBody.watchlist.id, { active: false })).statusCode).toBe(200);
    expect((await patch(secondBody.watchlist.id, { active: true })).statusCode).toBe(200);
    const conflictBack = await patch(firstBody.watchlist.id, { active: true });
    expect(conflictBack.statusCode).toBe(409);
    expect(conflictBack.json()).toEqual({ error: limitMessage, code: "watchlist_limit" });

    // Третий при занятом слоте — снова на паузе, хук не вызывается.
    const third = await create("xiaomi 13t pro 512", "Сяоми");
    expect(third.statusCode).toBe(201);
    const thirdBody = third.json() as typeof firstBody;
    expect(thirdBody.pausedByLimit).toBe(true);
    expect(thirdBody.watchlist.active).toBe(false);
    expect(hook).toHaveBeenCalledTimes(1);

    // Свободный слот — новый поиск активен и проверяется хуком.
    await patch(secondBody.watchlist.id, { active: false });
    const fourth = await create("google pixel 8 pro 256", "Пиксель");
    expect(fourth.statusCode).toBe(201);
    const fourthBody = fourth.json() as typeof firstBody;
    expect(fourthBody.watchlist.active).toBe(true);
    expect(fourthBody.pausedByLimit).toBeUndefined();
    expect(hook).toHaveBeenCalledTimes(2);

    // Платный тариф: включаем старый поиск и создаём ещё один — лимита нет.
    activateSubscription(db, undefined, 30, { now: NOW });
    expect((await patch(thirdBody.watchlist.id, { active: true })).statusCode).toBe(200);
    expect(
      getWatchlists(db, "default")
        .filter((w) => w.active)
        .map((w) => w.id)
        .sort((a, b) => a - b)
    ).toEqual([thirdBody.watchlist.id, fourthBody.watchlist.id].sort((a, b) => a - b));

    const fifth = await create("macbook air m2 256", "Макбук");
    expect(fifth.statusCode).toBe(201);
    const fifthBody = fifth.json() as typeof firstBody;
    expect(fifthBody.watchlist.active).toBe(true);
    expect(fifthBody.pausedByLimit).toBeUndefined();
    expect(hook).toHaveBeenCalledTimes(3);
    expect(getWatchlists(db, "default").filter((w) => w.active)).toHaveLength(3);

    // Подписка закончилась — новые поиски снова встают на паузу.
    setNow(NOW + 30 * DAY_MS);
    const sixth = await create("iphone 15 128", "Айфон 15");
    expect(sixth.statusCode).toBe(201);
    const sixthBody = sixth.json() as typeof firstBody;
    expect(sixthBody.pausedByLimit).toBe(true);
    expect(sixthBody.watchlist.active).toBe(false);
    expect(hook).toHaveBeenCalledTimes(3);
    expect(getWatchlists(db, "default").filter((w) => w.active)).toHaveLength(3);
  });
});
