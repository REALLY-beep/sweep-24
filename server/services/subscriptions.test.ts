import { describe, expect, it } from "vitest";
import { getMeta, openDb, setMeta, type Db } from "../db";
import { DAY_MS, SUBSCRIPTION_TARIFF_META_KEY, SUBSCRIPTION_TARIFF_UPDATED_META_KEY } from "../../shared/subscription";
import { TELEGRAM_META as K } from "../../shared/telegram";
import {
  activateSubscription,
  banUser,
  countSubscriptionReminders,
  enforceSubscriptionLimits,
  expireSubscriptionNow,
  getDueSubscriptionReminders,
  getOwnerUserId,
  getSubscriptionInfo,
  getSubscriptionRecord,
  getSubscriptionState,
  getTariffSettings,
  getTariffUpdatedAt,
  getUserBan,
  isAdminTelegramUser,
  isPaidActive,
  markSubscriptionReminderSent,
  reconcileAllWatchlistLimits,
  reconcileWatchlistLimit,
  runSubscriptionMaintenance,
  saveTariffSettings,
  skipPendingNotificationsForUser,
  telegramIdForScope,
  unbanUser,
  writeTariffSettings
} from "./subscriptions";
import { getSyncRevision } from "./syncRevision";
import { ensureUserProfile } from "./profiles";

const NOW = 1_800_000_000_000;
const DAY = DAY_MS;

function makeDb(opts: { owner?: string } = {}): Db {
  const db = openDb(":memory:");
  if (opts.owner !== undefined) {
    setMeta(db, K.owner, opts.owner);
    setMeta(db, K.chat, opts.owner);
  }
  return db;
}

function addWatchlist(db: Db, userId: string, createdAt: number, active = true): number {
  const res = db
    .prepare(
      `INSERT INTO watchlists(user_id, query, parsed_json, active, notify, created_at, updated_at)
       VALUES (?, ?, '{}', ?, 1, ?, ?)`
    )
    .run(userId, `запрос ${createdAt}`, active ? 1 : 0, createdAt, createdAt);
  return Number(res.lastInsertRowid);
}

function isActive(db: Db, id: number): boolean {
  const row = db.prepare("SELECT active FROM watchlists WHERE id = ?").get(id) as { active: number };
  return Number(row.active) === 1;
}

function addNotification(db: Db, userId: string, key: string, status = "pending", error: string | null = null): void {
  db.prepare(
    `INSERT INTO notifications(user_id, dedupe_key, listing_id, kind, priority, status, attempts,
       next_attempt_at, created_at, text, digest_line, error)
     VALUES (?, ?, ?, 'alert', 3, ?, 0, ?, ?, 'текст', 'строка', ?)`
  ).run(userId, key, `listing-${key}`, status, NOW, NOW, error);
}

function notificationStatus(db: Db, key: string): { status: string; error: string | null } {
  return db.prepare("SELECT status, error FROM notifications WHERE dedupe_key = ?").get(key) as {
    status: string;
    error: string | null;
  };
}

function addPayment(db: Db, userId: string, provider: "stars" | "kaspi" | "admin", status: string, now: number): number {
  const currency = provider === "stars" ? "XTR" : "KZT";
  const amount = provider === "stars" ? 600 : 4500;
  const res = db
    .prepare(
      `INSERT INTO payments(user_id, provider, status, amount, currency, days, created_at, updated_at, risk_flags)
       VALUES (?, ?, ?, ?, ?, 30, ?, ?, '[]')`
    )
    .run(userId, provider, status, amount, currency, now, now);
  return Number(res.lastInsertRowid);
}

function paymentRow(db: Db, id: number): { status: string; note: string | null } {
  return db.prepare("SELECT status, note FROM payments WHERE id = ?").get(id) as {
    status: string;
    note: string | null;
  };
}

describe("Подписка: настройки тарифа", () => {
  it("по умолчанию действуют 600 Stars / 4 500 ₸ / 30 дней, битый JSON заменяется дефолтами", () => {
    const db = makeDb();
    try {
      expect(getTariffSettings(db)).toMatchObject({
        starsAmount: 600,
        kaspiAmountKzt: 4500,
        durationDays: 30,
        reminderDaysBefore: 3
      });
      expect(getTariffUpdatedAt(db)).toBeNull();

      setMeta(db, SUBSCRIPTION_TARIFF_META_KEY, "{не json");
      expect(getTariffSettings(db).starsAmount).toBe(600);
      expect(getTariffSettings(db).durationDays).toBe(30);

      setMeta(db, SUBSCRIPTION_TARIFF_META_KEY, JSON.stringify({ starsAmount: 900, durationDays: -5 }));
      expect(getTariffSettings(db)).toMatchObject({ starsAmount: 900, durationDays: 30, kaspiAmountKzt: 4500 });
    } finally {
      db.close();
    }
  });

  it("saveTariffSettings сохраняет изменения и дату только при реальном изменении", () => {
    const db = makeDb();
    try {
      const first = saveTariffSettings(db, { starsAmount: 700, durationDays: 60 }, NOW);
      expect(first).toMatchObject({ ok: true, changed: ["starsAmount", "durationDays"] });
      if (!first.ok) throw new Error("unreachable");
      expect(first.settings).toMatchObject({ starsAmount: 700, durationDays: 60 });
      expect(getTariffUpdatedAt(db)).toBe(NOW);
      expect(getMeta(db, SUBSCRIPTION_TARIFF_META_KEY)).toContain('"starsAmount":700');

      const same = saveTariffSettings(db, { starsAmount: 700 }, NOW + 1000);
      expect(same).toMatchObject({ ok: true, changed: [] });
      expect(getTariffUpdatedAt(db)).toBe(NOW);

      const second = saveTariffSettings(db, { starsAmount: 700, kaspiAmountKzt: 5000 }, NOW + 2000);
      expect(second).toMatchObject({ ok: true, changed: ["kaspiAmountKzt"] });
      expect(getTariffUpdatedAt(db)).toBe(NOW + 2000);
      expect(getTariffSettings(db).kaspiAmountKzt).toBe(5000);

      const bad = saveTariffSettings(db, { starsAmount: 0 }, NOW + 3000);
      expect(bad.ok).toBe(false);
      expect(getTariffSettings(db).starsAmount).toBe(700);
      expect(getTariffUpdatedAt(db)).toBe(NOW + 2000);

      const unknown = saveTariffSettings(db, { starsAmount: 800, hacker: 1 }, NOW + 4000);
      expect(unknown.ok).toBe(false);
      expect(getTariffSettings(db).starsAmount).toBe(700);
      expect(getTariffUpdatedAt(db)).toBe(NOW + 2000);
    } finally {
      db.close();
    }
  });

  it("writeTariffSettings — прямая запись с нормализацией и отметкой времени", () => {
    const db = makeDb();
    try {
      const saved = writeTariffSettings(db, { kaspiPhone: "+7 701 123 45 67", reminderDaysBefore: 5 }, NOW);
      expect(saved.kaspiPhone).toBe("+7 701 123 45 67");
      expect(saved.reminderDaysBefore).toBe(5);
      expect(getTariffUpdatedAt(db)).toBe(NOW);
      expect(getMeta(db, SUBSCRIPTION_TARIFF_UPDATED_META_KEY)).toBe(String(NOW));
    } finally {
      db.close();
    }
  });
});

describe("Подписка: владелец и профили", () => {
  it("владелец из meta — администратор; Telegram id вычисляется по scope", () => {
    const db = makeDb({ owner: "100" });
    try {
      expect(getOwnerUserId(db)).toBe("100");
      expect(isAdminTelegramUser(db, "100")).toBe(true);
      expect(isAdminTelegramUser(db, "100")).toBe(true);
      expect(isAdminTelegramUser(db, "200")).toBe(false);
      expect(isAdminTelegramUser(db, null)).toBe(false);

      expect(telegramIdForScope(db, undefined)).toBe("100");
      expect(telegramIdForScope(db, "default")).toBe("100");
      expect(telegramIdForScope(db, "100")).toBe("100");
      expect(telegramIdForScope(db, "200")).toBe("200");
      expect(telegramIdForScope(db, 200)).toBe("200");
      expect(telegramIdForScope(db, "not-a-number")).toBeNull();
    } finally {
      db.close();
    }

    const noOwner = makeDb();
    try {
      expect(getOwnerUserId(noOwner)).toBeNull();
      expect(isAdminTelegramUser(noOwner, "100")).toBe(false);
      expect(telegramIdForScope(noOwner, "default")).toBeNull();
      expect(telegramIdForScope(noOwner, "200")).toBe("200");
    } finally {
      noOwner.close();
    }

    const badOwner = makeDb({ owner: "abc" });
    try {
      expect(getOwnerUserId(badOwner)).toBeNull();
      expect(isAdminTelegramUser(badOwner, "abc")).toBe(false);
    } finally {
      badOwner.close();
    }
  });
});

describe("Подписка: активация, срок и состояние", () => {
  it("активация продлевает от max(now, expires_at), сохраняет начало периода и последний платёж", () => {
    const db = makeDb({ owner: "100" });
    try {
      const first = activateSubscription(db, "200", 30, { now: NOW });
      expect(first).toEqual({
        startedAt: NOW,
        expiresAt: NOW + 30 * DAY,
        previousExpiresAt: null,
        extended: false
      });
      expect(getSubscriptionRecord(db, "200")).toEqual({
        userId: "200",
        startedAt: NOW,
        expiresAt: NOW + 30 * DAY,
        lastPaymentId: null,
        updatedAt: NOW
      });

      const second = activateSubscription(db, "200", 10, { now: NOW + 5 * DAY, paymentId: 7 });
      expect(second).toEqual({
        startedAt: NOW,
        expiresAt: NOW + 40 * DAY,
        previousExpiresAt: NOW + 30 * DAY,
        extended: true
      });
      expect(getSubscriptionRecord(db, "200")?.lastPaymentId).toBe(7);

      // Без paymentId последний платёж не затирается.
      activateSubscription(db, "200", 1, { now: NOW + 6 * DAY });
      expect(getSubscriptionRecord(db, "200")?.lastPaymentId).toBe(7);
      expect(getSubscriptionRecord(db, "200")?.expiresAt).toBe(NOW + 41 * DAY);

      // После истечения период начинается заново от now; дни округляются вниз.
      const restartAt = NOW + 100 * DAY;
      const third = activateSubscription(db, "200", 2.9, { now: restartAt });
      expect(third).toEqual({
        startedAt: restartAt,
        expiresAt: restartAt + 2 * DAY,
        previousExpiresAt: NOW + 41 * DAY,
        extended: false
      });

      // Владелец по Telegram id пишется в общий профиль default.
      activateSubscription(db, "100", 30, { now: NOW });
      expect(getSubscriptionRecord(db, undefined)?.expiresAt).toBe(NOW + 30 * DAY);
      expect(getSubscriptionRecord(db, "100")?.userId).toBe("default");

      expect(() => activateSubscription(db, "200", Number.NaN, { now: NOW })).toThrow("Некорректная длительность");
      expect(() => activateSubscription(db, "200", Number.POSITIVE_INFINITY, { now: NOW })).toThrow(
        "Некорректная длительность"
      );
    } finally {
      db.close();
    }
  });

  it("isPaidActive и getSubscriptionState учитывают срок, бан, поиски и набор платных функций", () => {
    const db = makeDb({ owner: "100" });
    try {
      expect(isPaidActive(db, "200", NOW)).toBe(false);
      const free = getSubscriptionState(db, "200", NOW);
      expect(free).toMatchObject({
        plan: "free",
        active: false,
        banned: false,
        banReason: null,
        startedAt: null,
        expiresAt: null,
        remainingMs: 0,
        daysLeft: 0,
        price: { stars: 600, kzt: 4500, durationDays: 30 },
        limits: { maxActiveWatchlists: 1, activeWatchlists: 0, totalWatchlists: 0 },
        features: {
          unlimitedWatchlists: false,
          sync: false,
          telegramNotifications: false,
          digest: false,
          fastMode: false
        }
      });

      const a = addWatchlist(db, "200", NOW - 3000, true);
      const b = addWatchlist(db, "200", NOW - 2000, true);
      const c = addWatchlist(db, "200", NOW - 1000, false);
      expect(a).toBeGreaterThan(0);
      expect(b).toBeGreaterThan(0);
      expect(c).toBeGreaterThan(0);
      expect(getSubscriptionState(db, "200", NOW).limits).toEqual({
        maxActiveWatchlists: 1,
        activeWatchlists: 2,
        totalWatchlists: 3
      });

      activateSubscription(db, "200", 30, { now: NOW });
      expect(isPaidActive(db, "200", NOW)).toBe(true);
      expect(isPaidActive(db, "200", NOW + 30 * DAY - 1)).toBe(true);
      expect(isPaidActive(db, "200", NOW + 30 * DAY)).toBe(false);

      const paid = getSubscriptionState(db, "200", NOW + 1);
      expect(paid.plan).toBe("paid");
      expect(paid.active).toBe(true);
      expect(paid.daysLeft).toBe(30);
      expect(paid.remainingMs).toBe(30 * DAY - 1);
      expect(paid.limits.maxActiveWatchlists).toBeNull();
      expect(paid.features).toEqual({
        unlimitedWatchlists: true,
        sync: true,
        telegramNotifications: true,
        digest: true,
        fastMode: true
      });

      // Ровно в момент окончания подписка уже неактивна, но история периода сохраняется.
      const atEnd = getSubscriptionState(db, "200", NOW + 30 * DAY);
      expect(atEnd).toMatchObject({
        plan: "free",
        active: false,
        startedAt: NOW,
        expiresAt: NOW + 30 * DAY,
        remainingMs: 0,
        daysLeft: 0
      });
      expect(atEnd.features.sync).toBe(false);
      expect(atEnd.limits.maxActiveWatchlists).toBe(1);

      // Бан обнуляет платный доступ даже при действующем сроке.
      banUser(db, "200", { reason: "Спам", now: NOW + 5 });
      expect(isPaidActive(db, "200", NOW + 6)).toBe(false);
      const banned = getSubscriptionState(db, "200", NOW + 6);
      expect(banned).toMatchObject({ plan: "free", active: false, banned: true, banReason: "Спам", daysLeft: 0 });
      expect(banned.features.fastMode).toBe(false);

      expect(unbanUser(db, "200")).toBe(true);
      expect(unbanUser(db, "200")).toBe(false);
      expect(isPaidActive(db, "200", NOW + 7)).toBe(true);
      expect(getSubscriptionState(db, "200", NOW + 7).banned).toBe(false);

      // Администратор по Telegram id получает флаг isAdmin в информации о подписке.
      activateSubscription(db, "100", 30, { now: NOW });
      expect(getSubscriptionInfo(db, "100", { isAdmin: true, now: NOW + 1 })).toMatchObject({
        isAdmin: true,
        plan: "paid"
      });
      expect(getSubscriptionInfo(db, "200", { now: NOW + 1 }).isAdmin).toBe(false);
    } finally {
      db.close();
    }
  });

  it("expireSubscriptionNow завершает активную подписку и не трогает отсутствующие/истёкшие", () => {
    const db = makeDb({ owner: "100" });
    try {
      expect(expireSubscriptionNow(db, "300", NOW)).toBe(false);
      activateSubscription(db, "200", 30, { now: NOW });
      expect(expireSubscriptionNow(db, "200", NOW + 5 * DAY)).toBe(true);
      expect(getSubscriptionRecord(db, "200")?.expiresAt).toBe(NOW + 5 * DAY);
      expect(isPaidActive(db, "200", NOW + 5 * DAY)).toBe(false);
      expect(expireSubscriptionNow(db, "200", NOW + 6 * DAY)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("Подписка: бесплатный лимит активных поисков", () => {
  it("оставляет самый новый активный поиск (created_at DESC, id DESC) и ставит остальные на паузу", () => {
    const db = makeDb({ owner: "100" });
    try {
      const older = addWatchlist(db, "default", 1000);
      const newerA = addWatchlist(db, "default", 3000);
      const newerB = addWatchlist(db, "default", 3000); // тот же created_at — побеждает больший id
      const paused = addWatchlist(db, "default", 2000, false);

      const res = reconcileWatchlistLimit(db, undefined, NOW);
      expect(res).toEqual({ free: true, pausedIds: [newerA, older] });
      expect(isActive(db, newerB)).toBe(true);
      expect(isActive(db, newerA)).toBe(false);
      expect(isActive(db, older)).toBe(false);
      expect(isActive(db, paused)).toBe(false);
      expect(getSyncRevision(db)).toBe(1);

      // Повторный вызов идемпотентен и не двигает ревизию.
      expect(reconcileWatchlistLimit(db, undefined, NOW + 1)).toEqual({ free: true, pausedIds: [] });
      expect(getSyncRevision(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("bumpRevision: false не двигает ревизию; платный профиль не ограничивается", () => {
    const db = makeDb({ owner: "100" });
    try {
      const first = addWatchlist(db, "200", 1000);
      const second = addWatchlist(db, "200", 2000);
      const res = reconcileWatchlistLimit(db, "200", NOW, { bumpRevision: false });
      expect(res).toEqual({ free: true, pausedIds: [first] });
      expect(isActive(db, second)).toBe(true);
      expect(getSyncRevision(db, "200")).toBe(0);

      activateSubscription(db, "200", 30, { now: NOW });
      const a = addWatchlist(db, "200", 3000);
      const b = addWatchlist(db, "200", 4000);
      expect(reconcileWatchlistLimit(db, "200", NOW + 1)).toEqual({ free: false, pausedIds: [] });
      expect(isActive(db, a)).toBe(true);
      expect(isActive(db, b)).toBe(true);
      expect(getSyncRevision(db, "200")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("reconcileAllWatchlistLimits обходит все профили и считает только поставленные на паузу", () => {
    const db = makeDb({ owner: "100" });
    try {
      const d1 = addWatchlist(db, "default", 1000);
      const d2 = addWatchlist(db, "default", 2000);
      const u1 = addWatchlist(db, "200", 1000);
      const u2 = addWatchlist(db, "200", 2000);
      const u3 = addWatchlist(db, "200", 3000);
      const s1 = addWatchlist(db, "300", 1000);

      // Профиль 400 на платном тарифе — его три поиска остаются активными.
      activateSubscription(db, "400", 30, { now: NOW });
      const p1 = addWatchlist(db, "400", 1000);
      const p2 = addWatchlist(db, "400", 2000);
      const p3 = addWatchlist(db, "400", 3000);
      // Профиль 500 с истёкшей подпиской — лимит применяется.
      activateSubscription(db, "500", 30, { now: NOW });
      expireSubscriptionNow(db, "500", NOW + 1);
      const e1 = addWatchlist(db, "500", 1000);
      const e2 = addWatchlist(db, "500", 2000);

      expect(reconcileAllWatchlistLimits(db, NOW + 2)).toBe(1 + 2 + 1);
      expect(isActive(db, d2)).toBe(true);
      expect(isActive(db, d1)).toBe(false);
      expect(isActive(db, u3)).toBe(true);
      expect(isActive(db, u2)).toBe(false);
      expect(isActive(db, u1)).toBe(false);
      expect(isActive(db, s1)).toBe(true);
      expect([isActive(db, p1), isActive(db, p2), isActive(db, p3)]).toEqual([true, true, true]);
      expect(isActive(db, e2)).toBe(true);
      expect(isActive(db, e1)).toBe(false);
      expect(reconcileAllWatchlistLimits(db, NOW + 3)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("Подписка: обслуживание, ожидающие уведомления и баны", () => {
  it("runSubscriptionMaintenance отключает бесплатные каналы, но не трогает платные", () => {
    const db = makeDb({ owner: "100" });
    try {
      // Владелец на платном тарифе: два активных поиска и pending-уведомление остаются.
      activateSubscription(db, "100", 30, { now: NOW });
      const o1 = addWatchlist(db, "default", 1000);
      const o2 = addWatchlist(db, "default", 2000);
      addNotification(db, "default", "owner-pending");

      // Бесплатный 200: лишний поиск на паузу, pending → skipped, sent не трогаем.
      const f1 = addWatchlist(db, "200", 1000);
      const f2 = addWatchlist(db, "200", 2000);
      addNotification(db, "200", "free-pending");
      addNotification(db, "200", "free-sent", "sent");

      // 300 с истёкшей подпиской.
      activateSubscription(db, "300", 30, { now: NOW });
      expireSubscriptionNow(db, "300", NOW + 1);
      const e1 = addWatchlist(db, "300", 1000);
      const e2 = addWatchlist(db, "300", 2000);
      addNotification(db, "300", "expired-pending");

      const first = runSubscriptionMaintenance(db, NOW + 2);
      expect(first).toEqual({ pausedWatchlists: 2, skippedNotifications: 2 });
      expect([isActive(db, o1), isActive(db, o2)]).toEqual([true, true]);
      expect(notificationStatus(db, "owner-pending").status).toBe("pending");

      expect(isActive(db, f2)).toBe(true);
      expect(isActive(db, f1)).toBe(false);
      expect(notificationStatus(db, "free-pending")).toEqual({
        status: "skipped",
        error: "Требуется активная подписка SWEEP (24)"
      });
      expect(notificationStatus(db, "free-sent")).toEqual({ status: "sent", error: null });

      expect(isActive(db, e2)).toBe(true);
      expect(isActive(db, e1)).toBe(false);
      expect(notificationStatus(db, "expired-pending").status).toBe("skipped");

      // Повторный проход ничего не меняет.
      expect(runSubscriptionMaintenance(db, NOW + 3)).toEqual({ pausedWatchlists: 0, skippedNotifications: 0 });
      expect(notificationStatus(db, "free-pending").error).toBe("Требуется активная подписка SWEEP (24)");
    } finally {
      db.close();
    }
  });

  it("enforceSubscriptionLimits и skipPendingNotificationsForUser действуют на один профиль", () => {
    const db = makeDb({ owner: "100" });
    try {
      const a = addWatchlist(db, "400", 1000);
      const b = addWatchlist(db, "400", 2000);
      addNotification(db, "400", "n1");
      addNotification(db, "400", "n2");
      addNotification(db, "400", "n3", "sent");

      expect(enforceSubscriptionLimits(db, "400", NOW)).toEqual({ pausedIds: [a], skippedNotifications: 2 });
      expect(isActive(db, b)).toBe(true);
      expect(notificationStatus(db, "n1").status).toBe("skipped");
      expect(notificationStatus(db, "n2").status).toBe("skipped");
      expect(notificationStatus(db, "n3").status).toBe("sent");

      // Платный профиль: лимит не применяется, pending-уведомления не скипаются.
      activateSubscription(db, "400", 30, { now: NOW });
      const c = addWatchlist(db, "400", 3000);
      addNotification(db, "400", "n4");
      expect(enforceSubscriptionLimits(db, "400", NOW + 1)).toEqual({ pausedIds: [], skippedNotifications: 0 });
      expect(isActive(db, c)).toBe(true);
      expect(notificationStatus(db, "n4").status).toBe("pending");

      // skipPendingNotificationsForUser: только pending этого профиля и свой текст причины.
      expireSubscriptionNow(db, "400", NOW + 2);
      addNotification(db, "400", "n5");
      expect(skipPendingNotificationsForUser(db, "400", "Своя причина")).toBe(2);
      expect(notificationStatus(db, "n4")).toEqual({ status: "skipped", error: "Своя причина" });
      expect(notificationStatus(db, "n5")).toEqual({ status: "skipped", error: "Своя причина" });
      expect(skipPendingNotificationsForUser(db, "400")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("banUser отключает платный доступ, отменяет pending-платежи и применяет лимит free; unban возвращает доступ", () => {
    const db = makeDb({ owner: "100" });
    try {
      activateSubscription(db, "200", 30, { now: NOW });
      const activeOld = addWatchlist(db, "200", 1000);
      const activeNew = addWatchlist(db, "200", 2000);
      addNotification(db, "200", "pending-paid");
      const pendingStars = addPayment(db, "200", "stars", "pending", NOW);
      const pendingKaspi = addPayment(db, "200", "kaspi", "pending", NOW);
      const approved = addPayment(db, "200", "stars", "approved", NOW);

      const res = banUser(db, "200", { reason: "  Подделка\tчека  ", bannedBy: "system", now: NOW + DAY });
      expect(res).toEqual({ userId: "200", banned: true, pausedIds: [activeOld], skippedNotifications: 1 });
      expect(isActive(db, activeNew)).toBe(true);
      expect(isActive(db, activeOld)).toBe(false);
      expect(notificationStatus(db, "pending-paid").status).toBe("skipped");

      expect(getUserBan(db, "200")).toEqual({
        userId: "200",
        reason: "Подделка чека",
        bannedAt: NOW + DAY,
        bannedBy: "system"
      });
      expect(isPaidActive(db, "200", NOW + 2)).toBe(false);
      expect(getSubscriptionState(db, "200", NOW + 2)).toMatchObject({
        plan: "free",
        active: false,
        banned: true,
        banReason: "Подделка чека"
      });

      expect(paymentRow(db, pendingStars)).toEqual({ status: "cancelled", note: "Пользователь забанен" });
      expect(paymentRow(db, pendingKaspi)).toEqual({ status: "cancelled", note: "Пользователь забанен" });
      expect(paymentRow(db, approved).status).toBe("approved");

      // Повторный бан обновляет причину и время, но не снимает и не дублирует запись.
      const again = banUser(db, "200", { now: NOW + 2 * DAY });
      expect(again.banned).toBe(true);
      expect(getUserBan(db, "200")).toMatchObject({
        reason: "Нарушение правил оплаты",
        bannedAt: NOW + 2 * DAY,
        bannedBy: "system"
      });
      expect((db.prepare("SELECT COUNT(*) AS n FROM user_bans").get() as { n: number }).n).toBe(1);

      expect(unbanUser(db, "200")).toBe(true);
      expect(getUserBan(db, "200")).toBeNull();
      expect(unbanUser(db, "200")).toBe(false);
      expect(unbanUser(db, "999")).toBe(false);
      // После разбана подписка действует до своего срока.
      expect(isPaidActive(db, "200", NOW + 2 * DAY + 1)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("Подписка: напоминания об окончании", () => {
  it("напоминает в окне reminderDaysBefore, исключая баны, истёкшие и уже отправленные", () => {
    const db = makeDb({ owner: "100" });
    try {
      ensureUserProfile(db, "200", { chatId: "200", username: "alice", firstName: "Алиса" }, NOW);
      ensureUserProfile(db, "300", { chatId: "300", username: "bob", firstName: "Боб" }, NOW);
      // 200: истекает через 30 дней. 300: через 31 день (вне окна). default: через 29 дней.
      activateSubscription(db, "200", 30, { now: NOW });
      activateSubscription(db, "300", 30, { now: NOW + DAY });
      activateSubscription(db, undefined, 30, { now: NOW - DAY });

      // За 5 дней до конца default и за 4 дня до конца 200 — ещё рано.
      expect(getDueSubscriptionReminders(db, NOW + 25 * DAY)).toEqual([]);

      // За 3 дня до конца 200 (ровно окно) и за 2 дня до конца default.
      const due = getDueSubscriptionReminders(db, NOW + 27 * DAY);
      expect(due).toEqual([
        {
          userId: "default",
          telegramUserId: "100",
          username: null,
          firstName: null,
          expiresAt: NOW + 29 * DAY,
          daysLeft: 2,
          periodEnd: NOW + 29 * DAY
        },
        {
          userId: "200",
          telegramUserId: "200",
          username: "alice",
          firstName: "Алиса",
          expiresAt: NOW + 30 * DAY,
          daysLeft: 3,
          periodEnd: NOW + 30 * DAY
        }
      ]);

      // Бан исключает напоминание; после разбана снова актуален.
      banUser(db, "200", { reason: "Тест", now: NOW + 27 * DAY });
      expect(getDueSubscriptionReminders(db, NOW + 27 * DAY).map((r) => r.userId)).toEqual(["default"]);
      unbanUser(db, "200");
      expect(getDueSubscriptionReminders(db, NOW + 27 * DAY).map((r) => r.userId)).toEqual(["default", "200"]);

      // Отметка отправки по периоду: повторно не напоминаем, ключ идемпотентен.
      markSubscriptionReminderSent(db, "100", NOW + 29 * DAY, NOW + 27 * DAY);
      markSubscriptionReminderSent(db, "100", NOW + 29 * DAY, NOW + 27 * DAY);
      expect(getDueSubscriptionReminders(db, NOW + 27 * DAY).map((r) => r.userId)).toEqual(["200"]);
      expect(countSubscriptionReminders(db)).toBe(1);

      markSubscriptionReminderSent(db, "200", NOW + 30 * DAY, NOW + 27 * DAY);
      expect(getDueSubscriptionReminders(db, NOW + 27 * DAY)).toEqual([]);
      expect(countSubscriptionReminders(db)).toBe(2);

      // Продление создаёт новый период — по нему напоминание снова придёт.
      activateSubscription(db, "200", 30, { now: NOW + 27 * DAY });
      const newExpiry = NOW + 60 * DAY;
      expect(getDueSubscriptionReminders(db, newExpiry - 3 * DAY)).toEqual([
        {
          userId: "200",
          telegramUserId: "200",
          username: "alice",
          firstName: "Алиса",
          expiresAt: newExpiry,
          daysLeft: 3,
          periodEnd: newExpiry
        }
      ]);

      // В сам момент окончания подписка уже не активна — напоминание не шлём.
      expect(getDueSubscriptionReminders(db, newExpiry)).toEqual([]);

      // Напоминания можно отключить (0 дней).
      writeTariffSettings(db, { reminderDaysBefore: 0 });
      expect(getDueSubscriptionReminders(db, newExpiry - DAY)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("профиль default без известного Telegram id владельца пропускается", () => {
    const db = openDb(":memory:");
    try {
      activateSubscription(db, undefined, 30, { now: NOW - 28 * DAY });
      expect(getDueSubscriptionReminders(db, NOW)).toEqual([]);
      ensureUserProfile(db, "200", { chatId: "200" }, NOW);
      activateSubscription(db, "200", 30, { now: NOW - 28 * DAY });
      const due = getDueSubscriptionReminders(db, NOW);
      expect(due.map((r) => r.userId)).toEqual(["200"]);
      expect(due[0].daysLeft).toBe(2);
    } finally {
      db.close();
    }
  });
});
