import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app";
import { openDb, type Db } from "./db";
import { seededRnd } from "./domain/demo";
import { seedDemo } from "./domain/seed";
import { activateSubscription } from "./services/subscriptions";
import { getDiagnostics } from "./services/diagnostics";
import type { WatchlistDTO } from "../shared/types";
import type { NotificationStateDTO } from "../shared/notifications";

const NOW = 1_800_000_000_000;
const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
let savedEnv: Record<string, string | undefined> = {};

async function makeDemoApp(opts: { now?: () => number } = {}): Promise<{ app: FastifyInstance; db: Db }> {
  const db = openDb(":memory:");
  seedDemo(db, NOW, seededRnd(24));
  // Платный тариф владельца: сценарии проверяют уведомления, тестовую отправку и несколько активных поисков.
  activateSubscription(db, undefined, 365, { now: NOW - 1000 });
  const app = buildApp({ db, mode: "demo", version: "0.7.0", now: opts.now ?? (() => NOW) });
  await app.ready();
  return { app, db };
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("API уведомлений", () => {
  it("GET /api/notifications отдаёт дефолты и статус без Telegram", async () => {
    const { app, db } = await makeDemoApp();
    const res = await app.inject({ method: "GET", url: "/api/notifications" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as NotificationStateDTO;
    expect(body.settings).toEqual({
      enabled: true,
      mode: "instant",
      digestMinutes: 60,
      quietHours: { enabled: false, start: "23:00", end: "08:00" },
      filter: "all",
      minPrice: null,
      maxPrice: null,
      minDiscountPct: null,
      city: null
    });
    expect(body.status).toMatchObject({
      configured: false,
      enabled: false,
      mode: "instant",
      quietNow: false,
      pending: 0,
      sent24h: 0,
      failed24h: 0,
      lastSentAt: null,
      nextAttemptAt: null,
      lastError: null
    });
    await app.close();
    db.close();
  });

  it("PATCH /api/notifications/settings валидирует и сохраняет настройки", async () => {
    const { app, db } = await makeDemoApp();
    const badBodies: unknown[] = [
      { unknown: true },
      { enabled: "yes" },
      { mode: "hourly" },
      { digestMinutes: 10 },
      { digestMinutes: 2000 },
      { minDiscountPct: "10" },
      { minDiscountPct: 150 },
      { filter: "cheap" },
      { minPrice: -1 },
      { minPrice: "100" },
      { minPrice: 1.5 },
      { minPrice: 1_000_000_000_001 },
      { minPrice: 300, maxPrice: 100 },
      { maxPrice: "100" },
      { city: "Неизвестный город" },
      { city: "" },
      { city: "   " },
      { city: 123 },
      { quietHours: "23:00" },
      { quietHours: { enabled: "yes" } },
      { quietHours: { start: "25:00" } },
      { quietHours: { enabled: true, start: "10:00", end: "10:00" } }
    ];
    for (const payload of badBodies) {
      const res = await app.inject({ method: "PATCH", url: "/api/notifications/settings", payload: payload as object });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect((res.json() as { error: string }).error).toBeTruthy();
    }
    const notObject = await app.inject({ method: "PATCH", url: "/api/notifications/settings", payload: [1, 2] });
    expect(notObject.statusCode).toBe(400);

    const ok = await app.inject({
      method: "PATCH",
      url: "/api/notifications/settings",
      payload: {
        mode: "digest",
        digestMinutes: 45,
        quietHours: { enabled: true, start: "22:00", end: "07:00" },
        filter: "deals",
        minPrice: 100_000,
        maxPrice: 200_000,
        minDiscountPct: 15,
        city: "Алма-Ата"
      }
    });
    expect(ok.statusCode).toBe(200);
    const state = ok.json() as NotificationStateDTO;
    expect(state.settings).toEqual({
      enabled: true,
      mode: "digest",
      digestMinutes: 45,
      quietHours: { enabled: true, start: "22:00", end: "07:00" },
      filter: "deals",
      minPrice: 100_000,
      maxPrice: 200_000,
      minDiscountPct: 15,
      city: "Алматы"
    });
    expect(state.status.mode).toBe("digest");

    const got = await app.inject({ method: "GET", url: "/api/notifications" });
    expect((got.json() as NotificationStateDTO).settings).toEqual(state.settings);

    const reset = await app.inject({ method: "PATCH", url: "/api/notifications/settings", payload: { minDiscountPct: null } });
    expect(reset.statusCode).toBe(200);
    expect((reset.json() as NotificationStateDTO).settings.minDiscountPct).toBeNull();
    expect((reset.json() as NotificationStateDTO).settings.city).toBe("Алматы");

    const resetCity = await app.inject({ method: "PATCH", url: "/api/notifications/settings", payload: { city: null } });
    expect(resetCity.statusCode).toBe(200);
    expect((resetCity.json() as NotificationStateDTO).settings.city).toBeNull();

    const resetPrices = await app.inject({
      method: "PATCH",
      url: "/api/notifications/settings",
      payload: { minPrice: null, maxPrice: null, filter: "all" }
    });
    expect(resetPrices.statusCode).toBe(200);
    const resetSettings = (resetPrices.json() as NotificationStateDTO).settings;
    expect(resetSettings.minPrice).toBeNull();
    expect(resetSettings.maxPrice).toBeNull();
    expect(resetSettings.filter).toBe("all");
    await app.close();
    db.close();
  });

  it("POST /api/notifications/test: 409 без Telegram, 200 с отправкой и 429 на повтор раньше 30 с", async () => {
    let clock = NOW;
    const { app, db } = await makeDemoApp({ now: () => clock });
    const noTg = await app.inject({ method: "POST", url: "/api/notifications/test" });
    expect(noTg.statusCode).toBe(409);
    expect((noTg.json() as { error: string }).error).toMatch(/Telegram не настроен/);

    const badBody = await app.inject({ method: "POST", url: "/api/notifications/test", payload: { text: "hi" } });
    expect(badBody.statusCode).toBe(400);

    process.env.TELEGRAM_BOT_TOKEN = "token-123";
    process.env.TELEGRAM_CHAT_ID = "chat-1";
    process.env.TELEGRAM_ALLOW_DEMO = "1";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const sent = await app.inject({ method: "POST", url: "/api/notifications/test", payload: {} });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      text: string;
    };
    expect(body.text).toContain("DEMO");
    expect(body.text).toContain("проверка связи");
    expect(body.text).not.toContain("token-123");

    const tooSoon = await app.inject({ method: "POST", url: "/api/notifications/test" });
    expect(tooSoon.statusCode).toBe(429);
    expect((tooSoon.json() as { error: string }).error).toMatch(/через \d+ с/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clock += 30_000;
    const again = await app.inject({ method: "POST", url: "/api/notifications/test" });
    expect(again.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Отказ Telegram превращается в 502 с сообщением от API, но без токена
    clock += 30_000;
    fetchMock.mockImplementationOnce(
      async () => new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 })
    );
    const failed = await app.inject({ method: "POST", url: "/api/notifications/test" });
    expect(failed.statusCode).toBe(502);
    const failedBody = failed.json() as { error: string };
    expect(failedBody.error).toContain("chat not found");
    expect(failedBody.error).not.toContain("token-123");
    await app.close();
    db.close();
  });
});

describe("правила поисков в API", () => {
  it("POST/PATCH /api/watchlists поддерживают notify и minDiscountPct и валидируют поля", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "token";
    process.env.TELEGRAM_CHAT_ID = "chat";
    process.env.TELEGRAM_ALLOW_DEMO = "1";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { app, db } = await makeDemoApp();

    const badBodies: unknown[] = [
      { query: "iphone 13 pro до 300к", notify: "no" },
      { query: "iphone 13 pro до 300к", minDiscountPct: "10" },
      { query: "iphone 13 pro до 300к", minDiscountPct: 101 },
      { query: "iphone 13 pro до 300к", minDiscountPct: -101 }
    ];
    for (const payload of badBodies) {
      const res = await app.inject({ method: "POST", url: "/api/watchlists", payload: payload as object });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const created = await app.inject({
      method: "POST",
      url: "/api/watchlists",
      payload: { query: "iphone 13 pro до 500к", notify: false, minDiscountPct: 17.5 }
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as { watchlist: WatchlistDTO; retroMatched: number; checked: number };
    expect(body.watchlist.notify).toBe(false);
    expect(body.watchlist.minDiscountPct).toBe(17.5);
    const id = body.watchlist.id;

    // Ретро-матчинг при создании поиска не ставит уведомления в очередь и не шлёт в Telegram
    const notificationsCount = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n
    );
    expect(notificationsCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    const badPatches: unknown[] = [
      {},
      { active: "yes" },
      { notify: 1 },
      { minDiscountPct: "20" },
      { minDiscountPct: 500 },
      { active: true, extra: 1 }
    ];
    for (const payload of badPatches) {
      const res = await app.inject({ method: "PATCH", url: `/api/watchlists/${id}`, payload: payload as object });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const partialNotify = await app.inject({ method: "PATCH", url: `/api/watchlists/${id}`, payload: { notify: true } });
    expect(partialNotify.statusCode).toBe(200);
    const partialDiscount = await app.inject({
      method: "PATCH",
      url: `/api/watchlists/${id}`,
      payload: { minDiscountPct: null }
    });
    expect(partialDiscount.statusCode).toBe(200);
    const list = await app.inject({ method: "GET", url: "/api/watchlists" });
    const updated = (list.json() as { items: WatchlistDTO[] }).items.find((w) => w.id === id)!;
    expect(updated.active).toBe(true);
    expect(updated.notify).toBe(true);
    expect(updated.minDiscountPct).toBeNull();

    const missing = await app.inject({ method: "PATCH", url: "/api/watchlists/999999", payload: { notify: false } });
    expect(missing.statusCode).toBe(404);
    await app.close();
    db.close();
  });

  it("stats, coverage и diagnostics используют единый статус канала уведомлений", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "token";
    process.env.TELEGRAM_CHAT_ID = "chat";
    process.env.TELEGRAM_ALLOW_DEMO = "1";
    const { app, db } = await makeDemoApp();

    const stats = await app.inject({ method: "GET", url: "/api/stats" });
    expect(stats.json()).toMatchObject({ telegram: true, telegramConfigured: true, notificationsPending: 0 });
    const coverage = await app.inject({ method: "GET", url: "/api/coverage" });
    expect(coverage.json()).toMatchObject({ telegram: true, telegramConfigured: true, notificationsPending: 0 });

    const patch = await app.inject({ method: "PATCH", url: "/api/notifications/settings", payload: { enabled: false } });
    expect(patch.statusCode).toBe(200);
    const statsOff = await app.inject({ method: "GET", url: "/api/stats" });
    expect(statsOff.json()).toMatchObject({ telegram: false, telegramConfigured: true });
    const coverageOff = await app.inject({ method: "GET", url: "/api/coverage" });
    expect(coverageOff.json()).toMatchObject({ telegram: false, telegramConfigured: true });

    const diag = getDiagnostics(db, { mode: "demo", version: "0.7.0", startedAt: NOW - 1000, now: NOW });
    const tg = diag.checks.find((c) => c.id === "telegram")!;
    expect(tg.status).toBe("info");
    expect(tg.summary).toMatch(/выключены/);

    await app.inject({ method: "PATCH", url: "/api/notifications/settings", payload: { enabled: true, mode: "digest" } });
    const diagOn = getDiagnostics(db, { mode: "demo", version: "0.7.0", startedAt: NOW - 1000, now: NOW });
    const tgOn = diagOn.checks.find((c) => c.id === "telegram")!;
    expect(tgOn.status).toBe("ok");
    expect(tgOn.summary).toBe("Бот подключён");
    expect(tgOn.detail).toContain("дайджестом");
    await app.close();
    db.close();
  });
});
