import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HTTPMethods, InjectOptions } from "fastify";
import { buildApp } from "../app";
import { openDb, setMeta, type Db } from "../db";
import { TELEGRAM_META } from "../../shared/telegram";
import { DAY_MS, SUBSCRIPTION_LIMITS } from "../../shared/subscription";
import type { SecretCipher } from "../services/telegramConnection";
import { ensureUserProfile } from "../services/profiles";
import {
  activateSubscription,
  banUser,
  getSubscriptionRecord
} from "../services/subscriptions";
import { createStarsInvoice, getPaymentRow, submitKaspiReceipt } from "../services/payments";
import { listAdminAudit } from "../services/admin";

const NOW = 1_800_000_000_000;
const OWNER = "101";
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

async function makeAdminApp() {
  const db = openDb(":memory:");
  setMeta(db, TELEGRAM_META.provider, "personal");
  setMeta(db, TELEGRAM_META.token, CIPHER_FIXTURE);
  setMeta(db, TELEGRAM_META.owner, OWNER);
  setMeta(db, TELEGRAM_META.chat, OWNER);
  setMeta(db, TELEGRAM_META.mini, "https://console.example.test/panel");
  let clock = NOW;
  const onSubscriptionChanged = vi.fn(async () => undefined);
  const app = buildApp({
    db,
    mode: "olx",
    version: "1.0.0",
    secretCipher: cipher,
    now: () => clock,
    onSubscriptionChanged
  });
  await app.ready();
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  return {
    app,
    db,
    onSubscriptionChanged,
    setNow: (value: number) => {
      clock = value;
    }
  };
}

function localOwner(method: HTTPMethods, url: string, payload?: unknown): InjectOptions {
  return {
    remoteAddress: "127.0.0.1",
    method,
    url,
    headers: { host: "localhost:8790", "x-telegram-init-data": signInitData(101) },
    ...(payload !== undefined ? { payload: payload as object } : {})
  };
}

function remote(method: HTTPMethods, url: string, opts: { userId?: number; payload?: unknown } = {}): InjectOptions {
  const headers: Record<string, string> = { host: "console.example.test" };
  if (opts.userId !== undefined) headers["x-telegram-init-data"] = signInitData(opts.userId);
  return {
    remoteAddress: "192.0.2.10",
    method,
    url,
    headers,
    ...(opts.payload !== undefined ? { payload: opts.payload as object } : {})
  };
}

function addWatchlist(db: Db, userId: string, createdAt: number, active: boolean): number {
  const res = db
    .prepare(
      `INSERT INTO watchlists(user_id, query, parsed_json, active, notify, created_at, updated_at)
       VALUES (?, ?, '{}', ?, 1, ?, ?)`
    )
    .run(userId, `запрос ${createdAt}`, active ? 1 : 0, createdAt, createdAt);
  return Number(res.lastInsertRowid);
}

const ALL_ADMIN_ROUTES: [HTTPMethods, string, unknown?][] = [
  ["GET", "/api/admin/me"],
  ["GET", "/api/admin/stats"],
  ["GET", "/api/admin/settings"],
  ["PATCH", "/api/admin/settings", { starsAmount: 700 }],
  ["GET", "/api/admin/users"],
  ["POST", "/api/admin/users/202/subscription", { days: 30 }],
  ["DELETE", "/api/admin/users/202/subscription"],
  ["POST", "/api/admin/users/202/ban", { reason: "Спам" }],
  ["POST", "/api/admin/users/202/unban"],
  ["GET", "/api/admin/payments"],
  ["POST", "/api/admin/payments/1/approve"],
  ["POST", "/api/admin/payments/1/reject"],
  ["GET", "/api/admin/reports"],
  ["POST", "/api/admin/reports/1/resolve"],
  ["POST", "/api/admin/reports/1/dismiss"]
];

describe("Маршруты админки: доступ", () => {
  it("все /api/admin/* требуют Telegram-личность владельца; локальному пульту нужен initData или сессия", async () => {
    const { app, db, setNow } = await makeAdminApp();

    // Удалённые запросы без Telegram-подписи отсекает общий apiAuth (mini app настроен) — 401.
    for (const [method, url, payload] of ALL_ADMIN_ROUTES) {
      const res = await app.inject(remote(method, url, payload !== undefined ? { payload } : {}));
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json(), `${method} ${url}`).toEqual({ error: "Откройте пульт заново через Telegram" });
    }

    // Удалённый пользователь не владелец — 403 даже с валидным initData.
    for (const [method, url, payload] of ALL_ADMIN_ROUTES) {
      const res = await app.inject(remote(method, url, { userId: 202, ...(payload !== undefined ? { payload } : {}) }));
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json(), `${method} ${url}`).toEqual({ error: "Доступ только для администратора" });
    }

    // Локальный пульт без Telegram-заголовков — тоже 401: админка требует Telegram-вход.
    for (const [method, url, payload] of ALL_ADMIN_ROUTES) {
      const base: InjectOptions = {
        remoteAddress: "127.0.0.1",
        method,
        url,
        headers: { host: "localhost:8790" },
        ...(payload !== undefined ? { payload: payload as object } : {})
      };
      const noAuth = await app.inject(base);
      expect(noAuth.statusCode, `local ${method} ${url}`).toBe(401);
      expect(noAuth.json(), `local ${method} ${url}`).toEqual({ error: "Требуется вход через Telegram" });
      // Невалидные заголовки не дают личности, но и не ломают запрос.
      const badAuth = await app.inject({
        ...base,
        headers: {
          host: "localhost:8790",
          "x-telegram-init-data": "garbage",
          "x-sweep-session": "garbage"
        }
      });
      expect(badAuth.statusCode, `local bad-auth ${method} ${url}`).toBe(401);
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM admin_audit").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM user_bans").get()).toEqual({ n: 0 });

    // Локальный запрос с валидным initData владельца проходит, создаёт профиль и выдаёт сессию.
    const me = await app.inject(localOwner("GET", "/api/admin/me"));
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ ownerId: OWNER, isAdmin: true });
    const session = String(me.headers["x-sweep-session"]);
    expect(session).toMatch(/^101\.\d+\.[a-f0-9]{64}$/);
    expect(db.prepare("SELECT user_id FROM user_profiles WHERE user_id = ?").get(OWNER)).toEqual({ user_id: OWNER });

    // Сессия продлевается на каждом запросе: сдвиг часов даёт новый срок.
    setNow(NOW + 60_000);
    const bySession = await app.inject({
      remoteAddress: "127.0.0.1",
      method: "GET",
      url: "/api/admin/me",
      headers: { host: "localhost:8790", "x-sweep-session": session }
    });
    expect(bySession.statusCode).toBe(200);
    expect(bySession.json()).toEqual({ ownerId: OWNER, isAdmin: true });
    const refreshed = String(bySession.headers["x-sweep-session"]);
    expect(refreshed).toMatch(/^101\.\d+\.[a-f0-9]{64}$/);
    expect(Number(refreshed.split(".")[1])).toBe(Number(session.split(".")[1]) + 60);

    // Чужая сессия/подпись на локальном запросе: личности нет → 401.
    const forged = await app.inject({
      remoteAddress: "127.0.0.1",
      method: "GET",
      url: "/api/admin/me",
      headers: { host: "localhost:8790", "x-sweep-session": session.replace(/^101\./, "202.") }
    });
    expect(forged.statusCode).toBe(401);

    // Удалённый владелец с initData — 200.
    const remoteOwner = await app.inject(remote("GET", "/api/admin/me", { userId: 101 }));
    expect(remoteOwner.statusCode).toBe(200);
    expect(remoteOwner.json()).toEqual({ ownerId: OWNER, isAdmin: true });
  });
});

describe("Маршруты админки: статистика и настройки тарифа", () => {
  it("GET /api/admin/stats и /api/admin/settings; PATCH настроек валидирует, пишет аудит и не меняет дату без изменений", async () => {
    const { app, db } = await makeAdminApp();
    const stats = await app.inject(localOwner("GET", "/api/admin/stats"));
    expect(stats.statusCode).toBe(200);
    expect(stats.json()).toEqual({
      now: NOW,
      registrations: 1,
      activeSubscriptions: 0,
      expiredSubscriptions: 0,
      bannedUsers: 0,
      renewals: 0,
      approvedPayments: 0,
      pendingPayments: 0,
      rejectedPayments: 0,
      starsPayments: 0,
      kaspiPayments: 0,
      usdtPayments: 0,
      adminPayments: 0,
      revenueStars: 0,
      revenueKzt: 0,
      revenueUsdt: 0,
      conversionPct: 0,
      paidConversionPct: 0,
      watchlistsActive: 0,
      watchlistsTotal: 0,
      remindersSent: 0
    });

    const initial = await app.inject(localOwner("GET", "/api/admin/settings"));
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({
      tariff: {
        starsAmount: 600,
        kaspiAmountKzt: 4500,
        durationDays: 30,
        reminderDaysBefore: 3,
        kaspiRecipient: "SWEEP (24)",
        kaspiPhone: "",
        kaspiDetails: "Перевод Kaspi на номер получателя. В комментарии укажите ваш Telegram ID.",
        usdtAmount: 10,
        usdtAddress: "UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5"
      },
      updatedAt: null
    });

    const badPatches: unknown[] = [
      [],
      {},
      { starsAmount: 0 },
      { kaspiAmountKzt: -5 },
      { durationDays: 30, extra: 1 },
      { reminderDaysBefore: 100 }
    ];
    for (const payload of badPatches) {
      const res = await app.inject(localOwner("PATCH", "/api/admin/settings", payload));
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect((res.json() as { error: string }).error).toBeTruthy();
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM admin_audit").get()).toEqual({ n: 0 });
    expect((await app.inject(localOwner("GET", "/api/admin/settings"))).json()).toMatchObject({ updatedAt: null });

    const patch = { starsAmount: 900, reminderDaysBefore: 4, kaspiPhone: " +7 777 123 45 67 " };
    const updated = await app.inject(localOwner("PATCH", "/api/admin/settings", patch));
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({
      tariff: {
        starsAmount: 900,
        kaspiAmountKzt: 4500,
        durationDays: 30,
        reminderDaysBefore: 4,
        kaspiRecipient: "SWEEP (24)",
        kaspiPhone: "+7 777 123 45 67",
        kaspiDetails: "Перевод Kaspi на номер получателя. В комментарии укажите ваш Telegram ID.",
        usdtAmount: 10,
        usdtAddress: "UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5"
      },
      updatedAt: NOW,
      changed: ["starsAmount", "reminderDaysBefore", "kaspiPhone"]
    });
    const audit = listAdminAudit(db, 1)[0];
    expect(audit).toMatchObject({
      adminUserId: OWNER,
      action: "settings.update",
      targetType: "tariff",
      targetId: "subscription.tariff",
      createdAt: NOW
    });
    expect(JSON.parse(audit.details!)).toMatchObject({
      changed: ["starsAmount", "reminderDaysBefore", "kaspiPhone"],
      tariff: { starsAmount: 900, reminderDaysBefore: 4, kaspiPhone: "+7 777 123 45 67" }
    });
    expect((await app.inject(localOwner("GET", "/api/admin/settings"))).json()).toMatchObject({
      tariff: { starsAmount: 900, kaspiPhone: "+7 777 123 45 67" },
      updatedAt: NOW
    });

    // Патч с теми же значениями (в другом порядке/с пробелами) не меняет дату и не пишет аудит.
    const same = await app.inject(
      localOwner("PATCH", "/api/admin/settings", { kaspiPhone: "+7 777 123 45 67", reminderDaysBefore: 4, starsAmount: 900 })
    );
    expect(same.statusCode).toBe(200);
    expect(same.json()).toMatchObject({ updatedAt: NOW, changed: [] });
    expect(listAdminAudit(db)).toHaveLength(1);
  });
});

describe("Маршруты админки: пользователи и подписки", () => {
  it("POST/DELETE /api/admin/users/:id/subscription выдают и отзывают подписку, уведомляют runtime и пишут аудит", async () => {
    const { app, db, onSubscriptionChanged } = await makeAdminApp();
    ensureUserProfile(db, "202", { chatId: "202", username: "friend", firstName: "Друг" }, NOW - 5000);
    ensureUserProfile(db, "303", { chatId: "303", username: "other", firstName: "Другой" }, NOW - 4000);

    // Ошибки валидации тела/идентификатора не меняют состояние и не будят runtime.
    const badGrants: { userId: string; payload: unknown }[] = [
      { userId: "202", payload: [] },
      { userId: "202", payload: {} },
      { userId: "202", payload: { days: 30, extra: 1 } },
      { userId: "202", payload: { days: "30" } },
      { userId: "202", payload: { days: 0 } },
      { userId: "202", payload: { days: 1.5 } },
      { userId: "202", payload: { days: 3651 } },
      { userId: "202", payload: { days: 30, note: 42 } },
      { userId: "abc", payload: { days: 30 } }
    ];
    for (const item of badGrants) {
      const res = await app.inject(localOwner("POST", `/api/admin/users/${item.userId}/subscription`, item.payload));
      expect(res.statusCode, JSON.stringify(item)).toBe(400);
      expect((res.json() as { error: string }).error).toBeTruthy();
    }
    expect(getSubscriptionRecord(db, "202")).toBeNull();
    expect(onSubscriptionChanged).not.toHaveBeenCalled();
    expect(listAdminAudit(db)).toHaveLength(0);

    const granted = await app.inject(
      localOwner("POST", "/api/admin/users/202/subscription", { days: 30, note: "  Ручная выдача  " })
    );
    expect(granted.statusCode).toBe(200);
    expect(granted.json()).toMatchObject({
      user: {
        userId: "202",
        telegramUserId: "202",
        username: "friend",
        firstName: "Друг",
        subscription: {
          plan: "paid",
          active: true,
          banned: false,
          startedAt: NOW,
          expiresAt: NOW + 30 * DAY_MS,
          activeWatchlists: 0,
          totalWatchlists: 0
        },
        paymentsCount: 1,
        approvedPaymentsCount: 1,
        lastPaymentAt: NOW
      },
      payment: {
        provider: "admin",
        status: "approved",
        amount: 0,
        currency: "KZT",
        days: 30,
        note: "Ручная выдача",
        paidAt: NOW,
        reviewedAt: NOW,
        reviewedBy: OWNER,
        userId: "202",
        telegramUserId: "202"
      }
    });
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      adminUserId: OWNER,
      action: "subscription.grant",
      targetType: "user",
      targetId: "202",
      createdAt: NOW
    });

    // Владелец по Telegram id пишется в общий профиль default.
    const ownerGrant = await app.inject(localOwner("POST", "/api/admin/users/101/subscription", { days: 5 }));
    expect(ownerGrant.statusCode).toBe(200);
    expect(ownerGrant.json()).toMatchObject({
      user: { userId: "default", telegramUserId: OWNER, subscription: { plan: "paid", active: true, expiresAt: NOW + 5 * DAY_MS } },
      payment: { provider: "admin", days: 5, userId: "default", telegramUserId: OWNER }
    });

    // Отзыв: просрочка, применение free-лимита (новый активный остаётся, старый на паузе) и отмена pending-платежей.
    const older = addWatchlist(db, "202", NOW + 1, true);
    const newer = addWatchlist(db, "202", NOW + 2, true);
    const pending = createStarsInvoice(db, "202", { now: NOW + 3 });
    if (!pending.ok) throw new Error("unreachable");
    const beforeRevoke = onSubscriptionChanged.mock.calls.length;

    const badDelete = await app.inject(localOwner("DELETE", "/api/admin/users/202/subscription", { extra: 1 }));
    expect(badDelete.statusCode).toBe(400);
    expect(badDelete.json()).toEqual({ error: "Тело запроса должно быть пустым" });
    const badDeleteUser = await app.inject(localOwner("DELETE", "/api/admin/users/abc/subscription"));
    expect(badDeleteUser.statusCode).toBe(400);
    expect(badDeleteUser.json()).toEqual({ error: "Некорректный идентификатор пользователя" });

    const revoked = await app.inject(localOwner("DELETE", "/api/admin/users/202/subscription", {}));
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({
      user: {
        userId: "202",
        subscription: {
          plan: "free",
          active: false,
          startedAt: NOW,
          expiresAt: NOW,
          activeWatchlists: 1,
          totalWatchlists: 2
        }
      }
    });
    expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(NOW);
    expect(db.prepare("SELECT id, active FROM watchlists WHERE user_id = '202' ORDER BY id").all()).toEqual([
      { id: older, active: 0 },
      { id: newer, active: 1 }
    ]);
    expect(getPaymentRow(db, pending.invoice.paymentId)).toMatchObject({
      status: "cancelled",
      note: "Подписка отозвана администратором"
    });
    expect(onSubscriptionChanged.mock.calls.length).toBe(beforeRevoke + 1);
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      action: "subscription.revoke",
      targetId: "202",
      createdAt: NOW
    });

    // Повторный отзыв идемпотентен и не пишет новый аудит.
    const auditsBefore = listAdminAudit(db).length;
    const again = await app.inject(localOwner("DELETE", "/api/admin/users/202/subscription"));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ user: { subscription: { plan: "free", active: false } } });
    expect(listAdminAudit(db)).toHaveLength(auditsBefore);
  });

  it("POST ban/unban банит и разбанивает, применяет лимиты, отменяет pending и пишет аудит", async () => {
    const { app, db, onSubscriptionChanged } = await makeAdminApp();
    ensureUserProfile(db, "202", { chatId: "202", username: "friend", firstName: "Друг" }, NOW - 5000);
    activateSubscription(db, "202", 30, { now: NOW - 1000 });
    const older = addWatchlist(db, "202", NOW + 1, true);
    const newer = addWatchlist(db, "202", NOW + 2, true);
    const pending = createStarsInvoice(db, "202", { now: NOW + 3 });
    if (!pending.ok) throw new Error("unreachable");

    const badBans: { userId: string; payload: unknown }[] = [
      { userId: "202", payload: [] },
      { userId: "202", payload: {} },
      { userId: "202", payload: { reason: "   " } },
      { userId: "202", payload: { reason: 42 } },
      { userId: "202", payload: { reason: "Спам", extra: 1 } },
      { userId: "abc", payload: { reason: "Спам" } }
    ];
    for (const item of badBans) {
      const res = await app.inject(localOwner("POST", `/api/admin/users/${item.userId}/ban`, item.payload));
      expect(res.statusCode, JSON.stringify(item)).toBe(400);
    }
    expect(onSubscriptionChanged).not.toHaveBeenCalled();

    const banned = await app.inject(
      localOwner("POST", "/api/admin/users/202/ban", { reason: "  Мошенничество  " })
    );
    expect(banned.statusCode).toBe(200);
    expect(banned.json()).toMatchObject({
      user: {
        userId: "202",
        subscription: {
          plan: "free",
          active: false,
          banned: true,
          banReason: "Мошенничество",
          bannedAt: NOW,
          activeWatchlists: 1,
          totalWatchlists: 2
        }
      }
    });
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);
    expect(getPaymentRow(db, pending.invoice.paymentId)?.status).toBe("cancelled");
    expect(db.prepare("SELECT id, active FROM watchlists WHERE user_id = '202' ORDER BY id").all()).toEqual([
      { id: older, active: 0 },
      { id: newer, active: 1 }
    ]);
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      action: "user.ban",
      targetType: "user",
      targetId: "202",
      createdAt: NOW
    });

    // Снятие бана: тело должно быть пустым, несуществующий бан — 404.
    const badUnban = await app.inject(localOwner("POST", "/api/admin/users/202/unban", { extra: 1 }));
    expect(badUnban.statusCode).toBe(400);
    expect(badUnban.json()).toEqual({ error: "Тело запроса должно быть пустым" });
    const badUnbanUser = await app.inject(localOwner("POST", "/api/admin/users/abc/unban"));
    expect(badUnbanUser.statusCode).toBe(400);
    expect(badUnbanUser.json()).toEqual({ error: "Некорректный идентификатор пользователя" });
    const notBanned = await app.inject(localOwner("POST", "/api/admin/users/303/unban"));
    expect(notBanned.statusCode).toBe(404);
    expect(notBanned.json()).toEqual({ error: "Пользователь не находится в бане" });
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);

    const unbanned = await app.inject(localOwner("POST", "/api/admin/users/202/unban"));
    expect(unbanned.statusCode).toBe(200);
    expect(unbanned.json()).toMatchObject({
      user: {
        userId: "202",
        subscription: {
          plan: "paid",
          active: true,
          banned: false,
          banReason: null,
          bannedAt: null,
          activeWatchlists: 1,
          totalWatchlists: 2
        }
      }
    });
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(2);
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      action: "user.unban",
      targetType: "user",
      targetId: "202",
      createdAt: NOW
    });
  });

  it("GET /api/admin/users ищет без учёта регистра, пагинирует и отклоняет плохие параметры", async () => {
    const { app, db } = await makeAdminApp();
    ensureUserProfile(db, "202", { chatId: "202", username: "friend", firstName: "Алиса" }, NOW - 5000);
    ensureUserProfile(db, "303", { chatId: "303", username: "bob", firstName: "Борис" }, NOW - 4000);
    activateSubscription(db, "202", 30, { now: NOW - 1000 });
    const pending = createStarsInvoice(db, "303", { now: NOW });
    if (!pending.ok) throw new Error("unreachable");
    // Владелец тоже есть в списке (default, Telegram id 101).
    expect(db.prepare("SELECT user_id FROM user_profiles WHERE user_id = ?").get(OWNER)).toBeUndefined();

    const all = await app.inject(localOwner("GET", "/api/admin/users"));
    expect(all.statusCode).toBe(200);
    const allBody = all.json() as {
      items: { userId: string; telegramUserId: string | null; username: string | null; subscription: { plan: string; banned: boolean } }[];
      total: number;
      limit: number;
      offset: number;
    };
    expect(allBody.total).toBe(3); // 202, 303 и владелец (default)
    expect(allBody.items.map((u) => u.userId).sort()).toEqual(["202", "303", "default"]);
    expect(allBody.limit).toBe(50);
    expect(allBody.offset).toBe(0);
    // Владелец вошёл локально с initData: apiAuth создал профиль 101 без username/имени.
    expect(allBody.items.find((u) => u.userId === "default")).toMatchObject({
      telegramUserId: OWNER,
      username: null,
      firstName: null
    });
    expect(allBody.items.find((u) => u.userId === "303")?.subscription.plan).toBe("free");

    const byUsername = await app.inject(localOwner("GET", "/api/admin/users?query=@FRIEND"));
    expect(byUsername.statusCode).toBe(200);
    expect((byUsername.json() as { items: { userId: string }[] }).items.map((u) => u.userId)).toEqual(["202"]);
    const byNameCyrillic = await app.inject(
      localOwner("GET", `/api/admin/users?query=${encodeURIComponent("борис")}`)
    );
    expect(byNameCyrillic.statusCode).toBe(200);
    expect((byNameCyrillic.json() as { items: { userId: string }[] }).items.map((u) => u.userId)).toEqual(["303"]);
    const byTelegramId = await app.inject(localOwner("GET", "/api/admin/users?query=101"));
    expect((byTelegramId.json() as { items: { userId: string }[] }).items.map((u) => u.userId)).toEqual(["default"]);
    const none = await app.inject(localOwner("GET", "/api/admin/users?query=nobody-here"));
    expect(none.json()).toMatchObject({ items: [], total: 0 });

    const page = await app.inject(localOwner("GET", "/api/admin/users?limit=1&offset=0"));
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({ total: allBody.total, limit: 1, offset: 0 });
    expect((page.json() as { items: unknown[] }).items).toHaveLength(1);

    const badParams: [string, string][] = [
      ["limit=0", "Параметр limit вне допустимого диапазона (1..200)"],
      ["limit=201", "Параметр limit вне допустимого диапазона (1..200)"],
      ["limit=abc", "Параметр limit должен быть целым неотрицательным числом"],
      ["offset=-1", "Параметр offset должен быть целым неотрицательным числом"],
      ["offset=1000000001", "Параметр offset вне допустимого диапазона (0..1000000000)"],
      ["limit=1&limit=2", "Параметр limit должен быть указан один раз строкой"],
      ["query=a&query=b", "Параметр query должен быть указан один раз строкой"],
      [
        `query=${"a".repeat(SUBSCRIPTION_LIMITS.adminQueryMax + 1)}`,
        `Поисковая строка длиннее ${SUBSCRIPTION_LIMITS.adminQueryMax} символов`
      ]
    ];
    for (const [query, error] of badParams) {
      const res = await app.inject(localOwner("GET", `/api/admin/users?${query}`));
      expect(res.statusCode, query).toBe(400);
      expect((res.json() as { error: string }).error, query).toBe(error);
    }
    // Пустые значения — значения по умолчанию.
    const defaults = await app.inject(localOwner("GET", "/api/admin/users?query=&limit=&offset="));
    expect(defaults.statusCode).toBe(200);
    expect(defaults.json()).toMatchObject({ limit: 50, offset: 0 });
  });
});

describe("Маршруты админки: платежи и чеки", () => {
  it("GET /api/admin/payments фильтрует, ищет и пагинирует; POST approve/reject обрабатывают платежи", async () => {
    const { app, db, onSubscriptionChanged } = await makeAdminApp();
    ensureUserProfile(db, "202", { chatId: "202", username: "alice", firstName: "Алиса" }, NOW - 5000);
    ensureUserProfile(db, "303", { chatId: "303", username: "bob", firstName: "Боб" }, NOW - 4000);
    ensureUserProfile(db, "606", { chatId: "606", username: "race", firstName: "Гонка" }, NOW - 3000);

    const kaspi202 = await submitKaspiReceipt(
      db,
      "202",
      { kind: "photo", fileId: "F-202", fileName: "202.jpg", mimeType: "image/jpeg" },
      { now: NOW }
    );
    if (!kaspi202.ok) throw new Error("unreachable");
    const kaspi303 = await submitKaspiReceipt(
      db,
      "303",
      { kind: "photo", fileId: "F-303", fileName: "303.pdf", mimeType: "application/pdf" },
      { now: NOW + 1000 }
    );
    if (!kaspi303.ok) throw new Error("unreachable");
    const stars404 = createStarsInvoice(db, "404", { now: NOW + 2000 });
    if (!stars404.ok) throw new Error("unreachable");
    const rejected505 = await submitKaspiReceipt(db, "505", { text: "мусор" }, { now: NOW + 3000 });
    if (rejected505.ok) throw new Error("unreachable");
    const starsOwner = createStarsInvoice(db, OWNER, { now: NOW + 4000 });
    if (!starsOwner.ok) throw new Error("unreachable");
    const allIds = [
      starsOwner.invoice.paymentId,
      rejected505.payment!.id,
      stars404.invoice.paymentId,
      kaspi303.payment.id,
      kaspi202.payment.id
    ];

    const all = await app.inject(localOwner("GET", "/api/admin/payments"));
    expect(all.statusCode).toBe(200);
    const allBody = all.json() as {
      items: Record<string, unknown>[];
      total: number;
      limit: number;
      offset: number;
    };
    expect(allBody.total).toBe(5);
    expect(allBody.limit).toBe(50);
    expect(allBody.offset).toBe(0);
    expect(allBody.items.map((p) => p.id)).toEqual(allIds);
    expect(allBody.items[0]).toMatchObject({
      id: starsOwner.invoice.paymentId,
      userId: "default",
      telegramUserId: OWNER,
      provider: "stars",
      status: "pending",
      amount: 600,
      currency: "XTR",
      days: 30,
      riskFlags: []
    });
    expect(allBody.items[1]).toMatchObject({
      id: rejected505.payment!.id,
      userId: "505",
      provider: "kaspi",
      status: "rejected",
      reviewedBy: "system",
      riskFlags: ["operation_id_missing"]
    });
    expect(allBody.items[4]).toMatchObject({
      id: kaspi202.payment.id,
      userId: "202",
      telegramUserId: "202",
      username: "alice",
      firstName: "Алиса",
      provider: "kaspi",
      status: "pending",
      amount: 4500,
      currency: "KZT",
      days: 30,
      rawText: null,
      fileName: "202.jpg",
      mimeType: "image/jpeg",
      fileId: "F-202",
      publicPageStatus: "not_checked",
      reviewedBy: null,
      riskFlags: ["manual_review"],
      note: null,
      receiptDate: null
    });

    const pendingKaspi = await app.inject(localOwner("GET", "/api/admin/payments?provider=kaspi&status=pending"));
    expect(pendingKaspi.statusCode).toBe(200);
    expect((pendingKaspi.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([
      kaspi303.payment.id,
      kaspi202.payment.id
    ]);
    const rejected = await app.inject(localOwner("GET", "/api/admin/payments?status=rejected"));
    expect((rejected.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([rejected505.payment!.id]);
    const stars = await app.inject(localOwner("GET", "/api/admin/payments?provider=stars"));
    expect((stars.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual([
      starsOwner.invoice.paymentId,
      stars404.invoice.paymentId
    ]);
    expect((await app.inject(localOwner("GET", "/api/admin/payments?status=all&provider=all"))).json()).toMatchObject({
      total: 5
    });
    expect((await app.inject(localOwner("GET", "/api/admin/payments?status=&provider="))).json()).toMatchObject({
      total: 5
    });

    const searchCases: [string, number[]][] = [
      ["@ALICE", [kaspi202.payment.id]],
      [encodeURIComponent("алиса"), [kaspi202.payment.id]],
      [encodeURIComponent("боб"), [kaspi303.payment.id]],
      ["default", [starsOwner.invoice.paymentId]],
      ["404", [stars404.invoice.paymentId]],
      ["sw24_", [starsOwner.invoice.paymentId, stars404.invoice.paymentId]]
    ];
    for (const [query, ids] of searchCases) {
      const res = await app.inject(localOwner("GET", `/api/admin/payments?query=${query}`));
      expect(res.statusCode, query).toBe(200);
      expect((res.json() as { items: { id: number }[] }).items.map((p) => p.id), query).toEqual(ids);
    }
    const page = await app.inject(localOwner("GET", "/api/admin/payments?limit=2&offset=1"));
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({ total: 5, limit: 2, offset: 1 });
    expect((page.json() as { items: { id: number }[] }).items.map((p) => p.id)).toEqual(allIds.slice(1, 3));

    const badPaymentQueries: [string, string][] = [
      ["status=bogus", "Неизвестный статус платежа"],
      ["provider=bogus", "Неизвестный провайдер платежа"],
      ["limit=0", "Параметр limit вне допустимого диапазона (1..200)"],
      ["offset=-1", "Параметр offset должен быть целым неотрицательным числом"],
      ["limit=1&limit=2", "Параметр limit должен быть указан один раз строкой"],
      ["status=all&status=pending", "Параметр status должен быть указан один раз строкой"],
      [
        `query=${"a".repeat(SUBSCRIPTION_LIMITS.adminQueryMax + 1)}`,
        `Поисковая строка длиннее ${SUBSCRIPTION_LIMITS.adminQueryMax} символов`
      ]
    ];
    for (const [query, error] of badPaymentQueries) {
      const res = await app.inject(localOwner("GET", `/api/admin/payments?${query}`));
      expect(res.statusCode, query).toBe(400);
      expect((res.json() as { error: string }).error, query).toBe(error);
    }

    // Одобрение ручного Kaspi-чека: статус approved, подписка активируется, runtime будится.
    const badApprove: [string, unknown, number, string][] = [
      ["abc/approve", { note: "x" }, 400, "Некорректный идентификатор платежа"],
      ["0/approve", undefined, 400, "Некорректный идентификатор платежа"],
      ["01/reject", undefined, 400, "Некорректный идентификатор платежа"],
      ["999999/approve", undefined, 404, "Платёж не найден"]
    ];
    for (const [suffix, payload, status, error] of badApprove) {
      const res = await app.inject(localOwner("POST", `/api/admin/payments/${suffix}`, payload));
      expect(res.statusCode, suffix).toBe(status);
      expect(res.json(), suffix).toEqual({ error });
    }
    for (const payload of [[], { note: 42 }, { note: "x", extra: 1 }]) {
      const res = await app.inject(
        localOwner("POST", `/api/admin/payments/${kaspi202.payment.id}/approve`, payload)
      );
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(onSubscriptionChanged).not.toHaveBeenCalled();

    const approved = await app.inject(
      localOwner("POST", `/api/admin/payments/${kaspi202.payment.id}/approve`, { note: "  Чек проверен  " })
    );
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({
      payment: {
        id: kaspi202.payment.id,
        provider: "kaspi",
        status: "approved",
        amount: 4500,
        currency: "KZT",
        days: 30,
        note: "Чек проверен",
        reviewedBy: OWNER,
        reviewedAt: NOW,
        paidAt: NOW,
        userId: "202",
        telegramUserId: "202"
      }
    });
    expect(getSubscriptionRecord(db, "202")).toMatchObject({
      startedAt: NOW,
      expiresAt: NOW + 30 * DAY_MS
    });
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      adminUserId: OWNER,
      action: "payment.approve",
      targetType: "payment",
      targetId: String(kaspi202.payment.id),
      createdAt: NOW
    });
    expect(JSON.parse(listAdminAudit(db, 1)[0].details!)).toEqual({
      userId: "202",
      provider: "kaspi",
      amount: 4500,
      currency: "KZT",
      days: 30
    });

    // Повторное решение по обработанному платежу — 409.
    for (const decision of ["approve", "reject"]) {
      const again = await app.inject(
        localOwner("POST", `/api/admin/payments/${kaspi202.payment.id}/${decision}`)
      );
      expect(again.statusCode, decision).toBe(409);
      expect(again.json()).toEqual({ error: "Платёж уже обработан" });
    }

    // Отклонение с заметкой: подписка не активируется, runtime не будится, пишется аудит.
    const rejected303 = await app.inject(
      localOwner("POST", `/api/admin/payments/${kaspi303.payment.id}/reject`, { note: "  Нечитаемый чек  " })
    );
    expect(rejected303.statusCode).toBe(200);
    expect(rejected303.json()).toMatchObject({
      payment: {
        id: kaspi303.payment.id,
        status: "rejected",
        note: "Нечитаемый чек",
        reviewedBy: OWNER,
        reviewedAt: NOW,
        paidAt: null
      }
    });
    expect(getSubscriptionRecord(db, "303")).toBeNull();
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);
    expect(listAdminAudit(db, 1)[0]).toMatchObject({
      action: "payment.reject",
      targetId: String(kaspi303.payment.id)
    });
    expect(JSON.parse(listAdminAudit(db, 1)[0].details!)).toMatchObject({
      userId: "303",
      provider: "kaspi",
      riskFlags: ["manual_review"],
      note: "Нечитаемый чек"
    });

    // Отклонение Stars-счёта без тела подставляет причину по умолчанию.
    const rejectedStars = await app.inject(
      localOwner("POST", `/api/admin/payments/${stars404.invoice.paymentId}/reject`)
    );
    expect(rejectedStars.statusCode).toBe(200);
    expect(rejectedStars.json()).toMatchObject({
      payment: { status: "rejected", note: "Отклонено администратором", paidAt: null }
    });

    // Бан отменяет pending-чек: одобрение после бана уже невозможно.
    const race = await submitKaspiReceipt(
      db,
      "606",
      { kind: "photo", fileId: "F-606", fileName: "606.png", mimeType: "image/png" },
      { now: NOW + 5000 }
    );
    if (!race.ok) throw new Error("unreachable");
    banUser(db, "606", { reason: "Спам", now: NOW + 6000 });
    expect(getPaymentRow(db, race.payment.id)).toMatchObject({
      status: "cancelled",
      note: "Пользователь забанен"
    });
    const raceApprove = await app.inject(
      localOwner("POST", `/api/admin/payments/${race.payment.id}/approve`)
    );
    expect(raceApprove.statusCode).toBe(409);
    expect(raceApprove.json()).toEqual({ error: "Платёж уже обработан" });
    expect(getPaymentRow(db, race.payment.id)?.status).toBe("cancelled");
    expect(getSubscriptionRecord(db, "606")).toBeNull();
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);

    // Защита на случай, если pending-чек забаненного пользователя всё же сохранился.
    ensureUserProfile(db, "707", { chatId: "707", username: "stale", firstName: "Устаревший" }, NOW + 5500);
    const stale = await submitKaspiReceipt(
      db,
      "707",
      { kind: "photo", fileId: "F-707", fileName: "707.jpg", mimeType: "image/jpeg" },
      { now: NOW + 5600 }
    );
    if (!stale.ok) throw new Error("unreachable");
    db.prepare(
      "INSERT INTO user_bans(user_id, reason, banned_at, banned_by) VALUES (?, ?, ?, ?)"
    ).run("707", "Спам", NOW + 6000, OWNER);
    const staleApprove = await app.inject(
      localOwner("POST", `/api/admin/payments/${stale.payment.id}/approve`)
    );
    expect(staleApprove.statusCode).toBe(409);
    expect(staleApprove.json()).toEqual({ error: "Пользователь забанен — сначала снимите бан" });
    expect(getPaymentRow(db, stale.payment.id)?.status).toBe("pending");
    expect(getSubscriptionRecord(db, "707")).toBeNull();
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);

    // После разбана тот же чек можно одобрить.
    db.prepare("DELETE FROM user_bans WHERE user_id = '707'").run();
    const unbanApprove = await app.inject(
      localOwner("POST", `/api/admin/payments/${stale.payment.id}/approve`)
    );
    expect(unbanApprove.statusCode).toBe(200);
    expect(unbanApprove.json()).toMatchObject({
      payment: { id: stale.payment.id, status: "approved", reviewedBy: OWNER, paidAt: NOW }
    });
    expect(getSubscriptionRecord(db, "707")).toMatchObject({
      startedAt: NOW,
      expiresAt: NOW + 30 * DAY_MS
    });
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(2);
  });
});
