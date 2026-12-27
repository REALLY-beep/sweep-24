import { describe, expect, it } from "vitest";
import { getMeta, openDb, setMeta, type Db } from "../db";
import { DAY_MS } from "../../shared/subscription";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { ensureUserProfile } from "./profiles";
import {
  activateSubscription,
  banUser,
  getTariffUpdatedAt,
  getTariffSettings,
  markSubscriptionReminderSent,
  writeTariffSettings
} from "./subscriptions";
import { createStarsInvoice, getPaymentRow, submitKaspiReceipt } from "./payments";
import {
  adminBanUser,
  adminGrantSubscription,
  adminReviewPayment,
  adminRevokeSubscription,
  adminUnbanUser,
  adminUpdateSettings,
  getAdminSettings,
  getAdminStats,
  listAdminAudit,
  listAdminPayments,
  listAdminUsers,
  paymentProviderLabel,
  toAdminPaymentDTO,
  toAdminUserDTO,
  writeAdminAudit
} from "./admin";

const NOW = 1_800_000_000_000;
const DAY = DAY_MS;

function makeDb(owner = "100"): Db {
  const db = openDb(":memory:");
  setMeta(db, K.owner, owner);
  setMeta(db, K.chat, owner);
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

function auditCount(db: Db): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM admin_audit").get() as { n: number }).n);
}

function insertPayment(
  db: Db,
  p: {
    userId: string;
    provider: "stars" | "kaspi" | "usdt" | "admin";
    status: string;
    amount?: number;
    currency?: string;
    days?: number;
    createdAt: number;
    paidAt?: number | null;
    note?: string | null;
    operationId?: string | null;
    riskFlags?: string[];
    telegramUserId?: string | null;
  }
): number {
  const currency = p.currency ?? (p.provider === "stars" ? "XTR" : "KZT");
  const amount = p.amount ?? (p.provider === "stars" ? 600 : p.provider === "kaspi" ? 4500 : 0);
  const res = db
    .prepare(
      `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
         created_at, updated_at, paid_at, reviewed_at, note, operation_id, risk_flags, reviewed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      p.userId,
      p.telegramUserId === undefined ? (p.userId === "default" ? "100" : p.userId) : p.telegramUserId,
      p.provider,
      p.status,
      amount,
      currency,
      p.days ?? 30,
      p.createdAt,
      p.paidAt ?? p.createdAt,
      p.paidAt ?? null,
      p.paidAt ?? null,
      p.note ?? null,
      p.operationId ?? null,
      JSON.stringify(p.riskFlags ?? []),
      null
    );
  return Number(res.lastInsertRowid);
}

describe("Админка: журнал действий", () => {
  it("writeAdminAudit/listAdminAudit пишут детали, обрезают поля и сортируют новые сверху", () => {
    const db = makeDb();
    try {
      const id1 = writeAdminAudit(db, {
        adminUserId: "a".repeat(80),
        action: "x".repeat(100),
        targetType: "t".repeat(60),
        targetId: "i".repeat(150),
        details: "d".repeat(2500),
        now: NOW
      });
      const id2 = writeAdminAudit(db, {
        adminUserId: "100",
        action: "settings.update",
        targetType: "tariff",
        targetId: "subscription.tariff",
        details: { changed: ["starsAmount"], note: "тест" },
        now: NOW + 10
      });
      const id3 = writeAdminAudit(db, {
        adminUserId: "100",
        action: "no.details",
        targetType: "system",
        targetId: "0",
        now: NOW + 10
      });
      expect(id2).toBeGreaterThan(id1);
      expect(id3).toBeGreaterThan(id2);

      const audit = listAdminAudit(db);
      expect(audit.map((r) => r.id)).toEqual([id3, id2, id1]);
      expect(audit[0]).toMatchObject({ adminUserId: "100", action: "no.details", details: null, createdAt: NOW + 10 });
      expect(audit[1].details).toBe('{"changed":["starsAmount"],"note":"тест"}');
      expect(audit[2].adminUserId).toHaveLength(64);
      expect(audit[2].action).toHaveLength(80);
      expect(audit[2].targetType).toHaveLength(40);
      expect(audit[2].targetId).toHaveLength(120);
      expect(audit[2].details).toHaveLength(2000);

      // Ограничения выборки нормализуются.
      expect(listAdminAudit(db, 1).map((r) => r.id)).toEqual([id3]);
      expect(listAdminAudit(db, 0).map((r) => r.id)).toEqual([id3]);
      expect(listAdminAudit(db, Number.NaN)).toHaveLength(3);
      // Строковые детали пишутся как есть (до 2000 символов).
      const id4 = writeAdminAudit(db, { adminUserId: "100", action: "str", targetType: "x", targetId: "1", details: "просто строка", now: NOW + 20 });
      expect(listAdminAudit(db, 1)[0]).toMatchObject({ id: id4, details: "просто строка" });
    } finally {
      db.close();
    }
  });
});

describe("Админка: платежи и чеки", () => {
  it("listAdminPayments фильтрует по статусу/провайдеру/поиску, пагинирует и отдаёт данные профиля", async () => {
    const db = makeDb();
    try {
      ensureUserProfile(db, "200", { chatId: "200", username: "alice", firstName: "Алиса" }, NOW);
      ensureUserProfile(db, "100", { chatId: "100", username: "owner", firstName: "Денис" }, NOW);

      const starsInv = createStarsInvoice(db, "200", { now: NOW });
      if (!starsInv.ok) throw new Error("unreachable");
      const manualKaspi = await submitKaspiReceipt(
        db,
        "200",
        { kind: "photo", fileId: "FILE-1", fileName: "receipt.jpg", mimeType: "image/jpeg" },
        { now: NOW + 1000 }
      );
      if (!manualKaspi.ok) throw new Error("unreachable");
      const ownerInv = createStarsInvoice(db, "100", { now: NOW + 2000 });
      if (!ownerInv.ok) throw new Error("unreachable");
      const rejectedKaspi = await submitKaspiReceipt(
        db,
        "300",
        { text: "Номер операции: 123456789012\nСумма перевода: 1 000 ₸\nДата операции: 26.12.2026 11:30" },
        { now: NOW + 3000 }
      );
      if (rejectedKaspi.ok) throw new Error("unreachable");

      // Все платежи: новые сверху.
      const all = listAdminPayments(db);
      expect(all.total).toBe(4);
      expect(all.limit).toBe(50);
      expect(all.offset).toBe(0);
      expect(all.items.map((p) => p.id)).toEqual([
        rejectedKaspi.payment!.id,
        ownerInv.invoice.paymentId,
        manualKaspi.payment.id,
        starsInv.invoice.paymentId
      ]);

      const stars = listAdminPayments(db, { provider: "stars" });
      expect(stars.total).toBe(2);
      expect(stars.items.every((p) => p.provider === "stars")).toBe(true);

      const pendingKaspi = listAdminPayments(db, { provider: "kaspi", status: "pending" });
      expect(pendingKaspi.items).toHaveLength(1);
      expect(pendingKaspi.items[0]).toMatchObject({
        id: manualKaspi.payment.id,
        userId: "200",
        telegramUserId: "200",
        username: "alice",
        firstName: "Алиса",
        rawText: null,
        fileName: "receipt.jpg",
        mimeType: "image/jpeg",
        fileId: "FILE-1",
        publicPageStatus: "not_checked",
        reviewedBy: null,
        riskFlags: ["manual_review"],
        note: null,
        receiptDate: null,
        status: "pending"
      });

      // Владелец (профиль default) определяется по telegram_user_id и meta.
      const ownerPay = listAdminPayments(db, { provider: "stars", status: "pending" }).items.find(
        (p) => p.id === ownerInv.invoice.paymentId
      )!;
      expect(ownerPay).toMatchObject({ userId: "default", telegramUserId: "100", username: "owner", firstName: "Денис" });
      expect(ownerPay.telegramPaymentChargeId).toBeNull();

      // Поиск без учёта регистра по username (@), имени, id и payload.
      expect(listAdminPayments(db, { query: "@ALICE" }).items.map((p) => p.id)).toEqual([
        manualKaspi.payment.id,
        starsInv.invoice.paymentId
      ]);
      expect(listAdminPayments(db, { query: "алиса" }).total).toBe(2);
      expect(listAdminPayments(db, { query: "300" }).items.map((p) => p.id)).toEqual([rejectedKaspi.payment!.id]);
      expect(listAdminPayments(db, { query: "SW24_" }).items.map((p) => p.id)).toEqual([
        ownerInv.invoice.paymentId,
        starsInv.invoice.paymentId
      ]);
      // Поиск буквальный: символы % и _ не работают как шаблоны LIKE.
      expect(listAdminPayments(db, { query: "%" }).total).toBe(0);
      expect(listAdminPayments(db, { query: "sw24_" }).items.map((p) => p.id)).toEqual([
        ownerInv.invoice.paymentId,
        starsInv.invoice.paymentId
      ]);

      // Статус/провайдер all и пустая строка не фильтруют.
      expect(listAdminPayments(db, { status: "all", provider: "all" }).total).toBe(4);
      expect(listAdminPayments(db, { status: "", provider: "" }).total).toBe(4);
      expect(listAdminPayments(db, { status: "rejected" }).items.map((p) => p.id)).toEqual([rejectedKaspi.payment!.id]);

      // Пагинация: сортировка created_at DESC, id DESC.
      const page = listAdminPayments(db, { limit: 2, offset: 1 });
      expect(page.total).toBe(4);
      expect(page.items.map((p) => p.id)).toEqual([ownerInv.invoice.paymentId, manualKaspi.payment.id]);
      expect(listAdminPayments(db, { limit: 0, offset: -5 })).toMatchObject({ limit: 1, offset: 0 });
      expect(listAdminPayments(db, { limit: 9999, offset: 2.7 })).toMatchObject({ limit: 200, offset: 2 });

      expect(() => listAdminPayments(db, { status: "bogus" })).toThrow("Неизвестный статус платежа");
      expect(() => listAdminPayments(db, { provider: "bogus" })).toThrow("Неизвестный провайдер платежа");
    } finally {
      db.close();
    }
  });

  it("toAdminPaymentDTO достаёт Telegram id владельца из meta для default-профиля", () => {
    const db = makeDb("777");
    try {
      ensureUserProfile(db, "777", { chatId: "777", username: "boss", firstName: "Босс" }, NOW);
      const id = insertPayment(db, { userId: "default", provider: "kaspi", status: "pending", createdAt: NOW, telegramUserId: null });
      const dto = toAdminPaymentDTO(db, getPaymentRow(db, id)!);
      expect(dto).toMatchObject({ userId: "default", telegramUserId: "777", username: "boss", firstName: "Босс" });

      setMeta(db, K.owner, "not-a-number");
      const id2 = insertPayment(db, { userId: "default", provider: "kaspi", status: "pending", createdAt: NOW + 1, telegramUserId: null });
      expect(toAdminPaymentDTO(db, getPaymentRow(db, id2)!)).toMatchObject({
        userId: "default",
        telegramUserId: null,
        username: null,
        firstName: null
      });
    } finally {
      db.close();
    }
  });
});

describe("Админка: пользователи", () => {
  it("toAdminUserDTO собирает профиль, подписку, бан и платежи", () => {
    const db = makeDb();
    try {
      ensureUserProfile(db, "200", { chatId: "200", username: "alice", firstName: "Алиса" }, NOW + 500);
      activateSubscription(db, "200", 30, { now: NOW });
      const pending = insertPayment(db, { userId: "200", provider: "kaspi", status: "pending", createdAt: NOW - 1000 });
      const approved = insertPayment(db, {
        userId: "200",
        provider: "stars",
        status: "approved",
        createdAt: NOW - 5000,
        paidAt: NOW + 1000
      });
      expect(pending).toBeGreaterThan(0);
      expect(approved).toBeGreaterThan(pending);

      addWatchlist(db, "200", NOW, true);
      addWatchlist(db, "200", NOW + 1, true);
      addWatchlist(db, "200", NOW + 2, false);

      const dto = toAdminUserDTO(db, "200", NOW + 2000);
      expect(dto).toMatchObject({
        userId: "200",
        telegramUserId: "200",
        username: "alice",
        firstName: "Алиса",
        chatId: "200",
        createdAt: NOW + 500,
        lastSeenAt: NOW + 500,
        subscription: {
          plan: "paid",
          active: true,
          banned: false,
          banReason: null,
          bannedAt: null,
          startedAt: NOW,
          expiresAt: NOW + 30 * DAY,
          activeWatchlists: 2,
          totalWatchlists: 3
        },
        paymentsCount: 2,
        pendingPaymentsCount: 1,
        approvedPaymentsCount: 1,
        lastPaymentAt: NOW + 1000
      });

      banUser(db, "200", { reason: "Спам", now: NOW + 3000 });
      const banned = toAdminUserDTO(db, "200", NOW + 3000);
      expect(banned.subscription).toMatchObject({
        plan: "free",
        active: false,
        banned: true,
        banReason: "Спам",
        bannedAt: NOW + 3000,
        activeWatchlists: 1,
        totalWatchlists: 3
      });

      // default-профиль: Telegram id владельца берётся из meta.
      ensureUserProfile(db, "100", { chatId: "100", username: "owner", firstName: "Денис" }, NOW);
      activateSubscription(db, "100", 30, { now: NOW });
      expect(toAdminUserDTO(db, "default", NOW + 1)).toMatchObject({
        userId: "default",
        telegramUserId: "100",
        username: "owner",
        firstName: "Денис",
        subscription: { plan: "paid", active: true, activeWatchlists: 0, totalWatchlists: 0 },
        paymentsCount: 0
      });
    } finally {
      db.close();
    }
  });

  it("listAdminUsers объединяет профили, подписки, баны и платежи, ищет и сортирует по активности", () => {
    const db = makeDb();
    try {
      ensureUserProfile(db, "100", { chatId: "100", username: "owner", firstName: "Денис" }, NOW);
      ensureUserProfile(db, "200", { chatId: "200", username: "alice", firstName: "Алиса" }, NOW + 1000);
      ensureUserProfile(db, "400", { chatId: "400", username: "old", firstName: "Старый" }, NOW - 5000);
      // 300: только бан, без профиля. 500: только платёж, без профиля.
      banUser(db, "300", { reason: "Спам", now: NOW });
      insertPayment(db, { userId: "500", provider: "stars", status: "pending", createdAt: NOW, telegramUserId: "500" });

      const list = listAdminUsers(db, { now: NOW + 2000 });
      expect(list.total).toBe(5);
      expect(list.items.map((u) => u.userId)).toEqual(["200", "default", "400", "300", "500"]);
      expect(list.items.map((u) => u.subscription.banned)).toEqual([false, false, false, true, false]);
      expect(list.items[0]).toMatchObject({ username: "alice", paymentsCount: 0 });
      expect(list.items[1]).toMatchObject({ telegramUserId: "100", username: "owner" });
      expect(list.items[2]).toMatchObject({ userId: "400", username: "old" });
      expect(list.items[4]).toMatchObject({ userId: "500", telegramUserId: "500", paymentsCount: 1, pendingPaymentsCount: 1 });

      // Поиск по username (с @), имени, Telegram id, scope и названию профиля.
      expect(listAdminUsers(db, { query: "@ALICE", now: NOW }).items.map((u) => u.userId)).toEqual(["200"]);
      expect(listAdminUsers(db, { query: "денис", now: NOW }).items.map((u) => u.userId)).toEqual(["default"]);
      expect(listAdminUsers(db, { query: "500", now: NOW }).items.map((u) => u.userId)).toEqual(["500"]);
      expect(listAdminUsers(db, { query: "нет-такого", now: NOW })).toMatchObject({ items: [], total: 0 });

      // Пагинация после фильтра.
      const page = listAdminUsers(db, { query: "а", now: NOW });
      expect(page.total).toBeGreaterThan(0);
      expect(listAdminUsers(db, { limit: 2, offset: 1, now: NOW + 2000 }).items.map((u) => u.userId)).toEqual([
        "default",
        "400"
      ]);
      expect(listAdminUsers(db, { limit: 0, offset: -1, now: NOW }).limit).toBe(1);
      expect(listAdminUsers(db, { limit: 5000, now: NOW }).limit).toBe(200);
    } finally {
      db.close();
    }
  });
});

describe("Админка: статистика", () => {
  it("getAdminStats считает регистрации, подписки, платежи, выручку, продления, конверсию и поиски", () => {
    const db = makeDb();
    try {
      // Зарегистрированные Telegram-профили: 100 (владелец → default), 200, 400, 500, 600.
      ensureUserProfile(db, "100", { chatId: "100" }, NOW);
      ensureUserProfile(db, "200", { chatId: "200" }, NOW);
      ensureUserProfile(db, "400", { chatId: "400" }, NOW);
      ensureUserProfile(db, "500", { chatId: "500" }, NOW);
      ensureUserProfile(db, "600", { chatId: "600" }, NOW);

      // default — активная подписка; 200 — истёкшая; 300 — активный срок, но бан.
      activateSubscription(db, "100", 30, { now: NOW - 1000 });
      activateSubscription(db, "200", 30, { now: NOW - 40 * DAY });
      activateSubscription(db, "300", 30, { now: NOW - 1000 });
      banUser(db, "300", { reason: "Спам", now: NOW });

      // default: 2 Stars + ручная выдача (3 одобренных → 2 продления).
      insertPayment(db, { userId: "default", provider: "stars", status: "approved", createdAt: NOW - 10000, paidAt: NOW - 9000 });
      insertPayment(db, { userId: "default", provider: "stars", status: "approved", createdAt: NOW - 9500, paidAt: NOW - 8000 });
      insertPayment(db, { userId: "default", provider: "admin", status: "approved", createdAt: NOW - 7000, paidAt: NOW - 7000 });
      // 200: 1 одобренный Kaspi (без продления), 1 pending и 1 rejected.
      insertPayment(db, { userId: "200", provider: "kaspi", status: "approved", createdAt: NOW - 6000, paidAt: NOW - 6000 });
      insertPayment(db, { userId: "200", provider: "kaspi", status: "pending", createdAt: NOW - 5000 });
      insertPayment(db, { userId: "200", provider: "kaspi", status: "rejected", createdAt: NOW - 4000, note: "Сумма не совпадает" });
      // 400: 1 одобренный Stars (без продления).
      insertPayment(db, { userId: "400", provider: "stars", status: "approved", createdAt: NOW - 3000, paidAt: NOW - 3000 });
      // 500: 1 одобренный USDT (без продления).
      insertPayment(db, {
        userId: "500",
        provider: "usdt",
        status: "approved",
        amount: 10.01,
        currency: "USDT",
        createdAt: NOW - 2500,
        paidAt: NOW - 2500
      });
      // 600: только ручная выдача — конверсия есть, платной оплаты нет.
      insertPayment(db, { userId: "600", provider: "admin", status: "approved", createdAt: NOW - 2000, paidAt: NOW - 2000 });

      // Поиски: default 2 активных + 1 на паузе, 200 — 1 активный, 500 — 1 на паузе.
      addWatchlist(db, "default", NOW, true);
      addWatchlist(db, "default", NOW + 1, true);
      addWatchlist(db, "default", NOW + 2, false);
      addWatchlist(db, "200", NOW, true);
      addWatchlist(db, "500", NOW, false);

      // Напоминания: два периода для 200.
      markSubscriptionReminderSent(db, "200", NOW + DAY, NOW);
      markSubscriptionReminderSent(db, "200", NOW + DAY, NOW + 1);
      markSubscriptionReminderSent(db, "200", NOW + 2 * DAY, NOW + 2);

      expect(getAdminStats(db, NOW)).toEqual({
        now: NOW,
        registrations: 5,
        activeSubscriptions: 1,
        expiredSubscriptions: 1,
        bannedUsers: 1,
        renewals: 2,
        approvedPayments: 7,
        pendingPayments: 1,
        rejectedPayments: 1,
        starsPayments: 3,
        kaspiPayments: 1,
        usdtPayments: 1,
        adminPayments: 2,
        revenueStars: 1800,
        revenueKzt: 4500,
        revenueUsdt: 10.01,
        conversionPct: 100,
        paidConversionPct: 80,
        watchlistsActive: 3,
        watchlistsTotal: 5,
        remindersSent: 2
      });

      // На пустой базе всё нулевое и без деления на ноль.
      const empty = openDb(":memory:");
      try {
        expect(getAdminStats(empty, NOW)).toMatchObject({
          registrations: 0,
          activeSubscriptions: 0,
          conversionPct: 0,
          paidConversionPct: 0,
          revenueStars: 0,
          revenueKzt: 0,
          revenueUsdt: 0,
          usdtPayments: 0
        });
      } finally {
        empty.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("Админка: действия с подписками, банами и платежами", () => {
  it("adminGrantSubscription выдаёт подписку, создаёт ручной платёж и запись аудита", () => {
    const db = makeDb();
    try {
      expect(adminGrantSubscription(db, { adminUserId: "100", targetUserId: "abc", days: 30 })).toEqual({
        ok: false,
        status: 400,
        error: "Некорректный идентификатор пользователя"
      });
      expect(adminGrantSubscription(db, { adminUserId: "100", targetUserId: "200", days: 0 })).toEqual({
        ok: false,
        status: 400,
        error: "Количество дней должно быть целым числом от 1 до 3650"
      });
      expect(adminGrantSubscription(db, { adminUserId: "100", targetUserId: "200", days: 1.5 })).toMatchObject({
        ok: false,
        status: 400
      });
      expect(adminGrantSubscription(db, { adminUserId: "100", targetUserId: "200", days: 3651 })).toMatchObject({
        ok: false,
        status: 400
      });
      expect(auditCount(db)).toBe(0);

      const granted = adminGrantSubscription(db, {
        adminUserId: "100",
        targetUserId: "200",
        days: 15,
        note: "  Ручная выдача  ",
        now: NOW
      });
      expect(granted.ok).toBe(true);
      if (!granted.ok) throw new Error("unreachable");
      expect(granted.user).toMatchObject({
        userId: "200",
        subscription: {
          plan: "paid",
          active: true,
          startedAt: NOW,
          expiresAt: NOW + 15 * DAY
        },
        paymentsCount: 1,
        approvedPaymentsCount: 1,
        lastPaymentAt: NOW
      });
      expect(granted.payment).toMatchObject({
        provider: "admin",
        status: "approved",
        amount: 0,
        currency: "KZT",
        days: 15,
        note: "Ручная выдача",
        paidAt: NOW,
        reviewedAt: NOW,
        reviewedBy: "100",
        userId: "200",
        telegramUserId: "200",
        riskFlags: []
      });
      expect(getPaymentRow(db, granted.payment.id)).toMatchObject({
        telegram_payment_charge_id: null,
        invoice_payload: null
      });

      const audit = listAdminAudit(db, 1)[0];
      expect(audit).toMatchObject({
        adminUserId: "100",
        action: "subscription.grant",
        targetType: "user",
        targetId: "200",
        createdAt: NOW
      });
      expect(JSON.parse(audit.details!)).toEqual({ days: 15, paymentId: granted.payment.id, note: "Ручная выдача" });

      // Продление тому же пользователю добавляет дни к текущему сроку.
      const extended = adminGrantSubscription(db, { adminUserId: "100", targetUserId: "200", days: 5, now: NOW + 1000 });
      expect(extended).toMatchObject({ ok: true, user: { subscription: { expiresAt: NOW + 20 * DAY } } });

      // Владелец по Telegram id получает дни в профиле default.
      const ownerGrant = adminGrantSubscription(db, { adminUserId: "100", targetUserId: "100", days: 3, now: NOW + 2000 });
      expect(ownerGrant).toMatchObject({
        ok: true,
        user: { userId: "default", subscription: { active: true, expiresAt: NOW + 2000 + 3 * DAY } }
      });
    } finally {
      db.close();
    }
  });

  it("adminRevokeSubscription завершает подписку, отменяет pending-платежи, применяет лимит free и пишет аудит", () => {
    const db = makeDb();
    try {
      activateSubscription(db, "200", 30, { now: NOW });
      const older = addWatchlist(db, "200", NOW + 1, true);
      const newer = addWatchlist(db, "200", NOW + 2, true);
      const inv = createStarsInvoice(db, "200", { now: NOW + 3 });
      if (!inv.ok) throw new Error("unreachable");

      expect(adminRevokeSubscription(db, { adminUserId: "100", targetUserId: "bad id", now: NOW + 10 })).toEqual({
        ok: false,
        status: 400,
        error: "Некорректный идентификатор пользователя"
      });

      const res = adminRevokeSubscription(db, { adminUserId: "100", targetUserId: "200", now: NOW + 20 });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("unreachable");
      expect(res.user.subscription).toMatchObject({
        plan: "free",
        active: false,
        startedAt: NOW,
        expiresAt: NOW + 20,
        activeWatchlists: 1,
        totalWatchlists: 2
      });
      expect(getPaymentRow(db, inv.invoice.paymentId)).toMatchObject({
        status: "cancelled",
        note: "Подписка отозвана администратором",
        updated_at: NOW + 20
      });
      const activeRows = db
        .prepare("SELECT id, active FROM watchlists WHERE user_id = '200' ORDER BY id")
        .all() as unknown as { id: number; active: number }[];
      expect(activeRows).toEqual([
        { id: older, active: 0 },
        { id: newer, active: 1 }
      ]);
      const audit = listAdminAudit(db, 1)[0];
      expect(audit).toMatchObject({ action: "subscription.revoke", targetId: "200", createdAt: NOW + 20 });
      expect(JSON.parse(audit.details!)).toEqual({ expired: true, cancelledPayments: 1 });

      // Повторный отзыв ничего не меняет и не пишет новый аудит.
      const again = adminRevokeSubscription(db, { adminUserId: "100", targetUserId: "200", now: NOW + 30 });
      expect(again.ok).toBe(true);
      expect(auditCount(db)).toBe(1);

      // Несуществующая подписка — успешный no-op.
      const none = adminRevokeSubscription(db, { adminUserId: "100", targetUserId: "999", now: NOW + 30 });
      expect(none).toMatchObject({ ok: true, user: { userId: "999", subscription: { plan: "free", active: false } } });
      expect(auditCount(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("adminBanUser/adminUnbanUser: бан отключает платное и отменяет pending, разбан возвращает доступ по сроку", () => {
    const db = makeDb();
    try {
      activateSubscription(db, "200", 30, { now: NOW });
      const older = addWatchlist(db, "200", NOW + 1, true);
      const newer = addWatchlist(db, "200", NOW + 2, true);
      const inv = createStarsInvoice(db, "200", { now: NOW + 3 });
      if (!inv.ok) throw new Error("unreachable");

      expect(adminBanUser(db, { adminUserId: "100", targetUserId: "abc", reason: "Спам" })).toEqual({
        ok: false,
        status: 400,
        error: "Некорректный идентификатор пользователя"
      });
      expect(adminBanUser(db, { adminUserId: "100", targetUserId: "200", reason: "   " })).toEqual({
        ok: false,
        status: 400,
        error: "Укажите причину блокировки"
      });
      expect(auditCount(db)).toBe(0);

      const banned = adminBanUser(db, { adminUserId: "100", targetUserId: "200", reason: "  Мошенничество  ", now: NOW + 10 });
      expect(banned.ok).toBe(true);
      if (!banned.ok) throw new Error("unreachable");
      expect(banned.user.subscription).toMatchObject({
        plan: "free",
        active: false,
        banned: true,
        banReason: "Мошенничество",
        bannedAt: NOW + 10,
        activeWatchlists: 1,
        totalWatchlists: 2
      });
      expect(getPaymentRow(db, inv.invoice.paymentId)).toMatchObject({
        status: "cancelled",
        note: "Пользователь забанен"
      });
      expect(listAdminAudit(db, 1)[0]).toMatchObject({
        action: "user.ban",
        targetId: "200",
        createdAt: NOW + 10
      });
      const watchlistRows = db
        .prepare("SELECT id, active FROM watchlists WHERE user_id = '200' ORDER BY id")
        .all() as unknown as { id: number; active: number }[];
      expect(watchlistRows).toEqual([
        { id: older, active: 0 },
        { id: newer, active: 1 }
      ]);

      expect(adminUnbanUser(db, { adminUserId: "100", targetUserId: "bad", now: NOW + 15 })).toEqual({
        ok: false,
        status: 400,
        error: "Некорректный идентификатор пользователя"
      });
      expect(adminUnbanUser(db, { adminUserId: "100", targetUserId: "400", now: NOW + 15 })).toEqual({
        ok: false,
        status: 404,
        error: "Пользователь не находится в бане"
      });

      const unbanned = adminUnbanUser(db, { adminUserId: "100", targetUserId: "200", now: NOW + 20 });
      expect(unbanned.ok).toBe(true);
      if (!unbanned.ok) throw new Error("unreachable");
      expect(unbanned.user.subscription).toMatchObject({
        plan: "paid",
        active: true,
        banned: false,
        banReason: null,
        bannedAt: null,
        activeWatchlists: 1,
        totalWatchlists: 2
      });
      expect(listAdminAudit(db, 1)[0]).toMatchObject({
        action: "user.unban",
        targetId: "200",
        createdAt: NOW + 20
      });
      expect(adminUnbanUser(db, { adminUserId: "100", targetUserId: "200", now: NOW + 21 })).toMatchObject({
        ok: false,
        status: 404
      });
    } finally {
      db.close();
    }
  });

  it("adminReviewPayment одобряет и отклоняет pending-платежи, пишет аудит и не трогает обработанные", async () => {
    const db = makeDb();
    try {
      const kaspi = await submitKaspiReceipt(
        db,
        "200",
        { kind: "photo", fileId: "FILE-OK", fileName: "ok.jpg", mimeType: "image/jpeg" },
        { now: NOW }
      );
      if (!kaspi.ok) throw new Error("unreachable");
      const toReject = await submitKaspiReceipt(
        db,
        "300",
        { kind: "photo", fileId: "FILE-BAD", fileName: "bad.jpg", mimeType: "image/jpeg" },
        { now: NOW + 1 }
      );
      if (!toReject.ok) throw new Error("unreachable");
      const stars = createStarsInvoice(db, "400", { now: NOW + 2 });
      if (!stars.ok) throw new Error("unreachable");

      expect(adminReviewPayment(db, { adminUserId: "100", paymentId: 0, decision: "approve" })).toEqual({
        ok: false,
        status: 400,
        error: "Некорректный идентификатор платежа"
      });
      expect(adminReviewPayment(db, { adminUserId: "100", paymentId: 1.5, decision: "approve" })).toMatchObject({
        ok: false,
        status: 400
      });
      expect(adminReviewPayment(db, { adminUserId: "100", paymentId: 999, decision: "approve" })).toEqual({
        ok: false,
        status: 404,
        error: "Платёж не найден"
      });

      // Одобрение ручного Kaspi-чека активирует подписку на дни платежа.
      const approved = adminReviewPayment(db, {
        adminUserId: "100",
        paymentId: kaspi.payment.id,
        decision: "approve",
        note: "  Чек проверен  ",
        now: NOW + 10
      });
      expect(approved.ok).toBe(true);
      if (!approved.ok) throw new Error("unreachable");
      expect(approved.payment).toMatchObject({
        id: kaspi.payment.id,
        status: "approved",
        note: "Чек проверен",
        reviewedBy: "100",
        reviewedAt: NOW + 10,
        paidAt: NOW + 10
      });
      expect(toAdminUserDTO(db, "200", NOW + 10).subscription).toMatchObject({
        plan: "paid",
        active: true,
        startedAt: NOW + 10,
        expiresAt: NOW + 10 + 30 * DAY
      });
      expect(listAdminAudit(db, 1)[0]).toMatchObject({
        action: "payment.approve",
        targetType: "payment",
        targetId: String(kaspi.payment.id),
        createdAt: NOW + 10
      });
      expect(JSON.parse(listAdminAudit(db, 1)[0].details!)).toEqual({
        userId: "200",
        provider: "kaspi",
        amount: 4500,
        currency: "KZT",
        days: 30
      });

      // Повторное решение по обработанному платежу — 409.
      expect(
        adminReviewPayment(db, { adminUserId: "100", paymentId: kaspi.payment.id, decision: "approve", now: NOW + 11 })
      ).toEqual({ ok: false, status: 409, error: "Платёж уже обработан" });
      expect(
        adminReviewPayment(db, { adminUserId: "100", paymentId: kaspi.payment.id, decision: "reject", now: NOW + 11 })
      ).toEqual({ ok: false, status: 409, error: "Платёж уже обработан" });

      // Отклонение с заметкой и без неё (подставляется причина по умолчанию).
      const rejected = adminReviewPayment(db, {
        adminUserId: "100",
        paymentId: toReject.payment.id,
        decision: "reject",
        note: "  Нечитаемый чек  ",
        now: NOW + 12
      });
      expect(rejected).toMatchObject({
        ok: true,
        payment: { status: "rejected", note: "Нечитаемый чек", reviewedBy: "100", reviewedAt: NOW + 12, paidAt: null }
      });
      expect(toAdminUserDTO(db, "300", NOW + 12).subscription).toMatchObject({ plan: "free", active: false });
      const rejectAudit = listAdminAudit(db, 1)[0];
      expect(rejectAudit).toMatchObject({ action: "payment.reject", targetId: String(toReject.payment.id) });
      expect(JSON.parse(rejectAudit.details!)).toMatchObject({
        userId: "300",
        provider: "kaspi",
        amount: 4500,
        riskFlags: ["manual_review"],
        note: "Нечитаемый чек"
      });

      const rejectedDefault = adminReviewPayment(db, {
        adminUserId: "100",
        paymentId: stars.invoice.paymentId,
        decision: "reject",
        now: NOW + 13
      });
      expect(rejectedDefault).toMatchObject({
        ok: true,
        payment: { status: "rejected", note: "Отклонено администратором", paidAt: null }
      });

      // Гонка бана: pending-платёж остался, а пользователь уже забанен — одобрение отклоняется 409.
      const race = await submitKaspiReceipt(
        db,
        "500",
        { kind: "photo", fileId: "FILE-RACE", fileName: "race.jpg", mimeType: "image/jpeg" },
        { now: NOW + 14 }
      );
      if (!race.ok) throw new Error("unreachable");
      db.prepare("INSERT INTO user_bans(user_id, reason, banned_at, banned_by) VALUES ('500', 'Спам', ?, 'admin')").run(
        NOW + 15
      );
      expect(
        adminReviewPayment(db, { adminUserId: "100", paymentId: race.payment.id, decision: "approve", now: NOW + 16 })
      ).toEqual({ ok: false, status: 409, error: "Пользователь забанен — сначала снимите бан" });
      expect(getPaymentRow(db, race.payment.id)?.status).toBe("pending");
      db.prepare("DELETE FROM user_bans WHERE user_id = '500'").run();
      expect(
        adminReviewPayment(db, { adminUserId: "100", paymentId: race.payment.id, decision: "approve", now: NOW + 17 })
      ).toMatchObject({ ok: true, payment: { status: "approved" } });
    } finally {
      db.close();
    }
  });
});

describe("Админка: настройки тарифа", () => {
  it("adminUpdateSettings сохраняет валидный патч, пишет аудит только при изменениях и отклоняет пустой/битый ввод", () => {
    const db = makeDb();
    try {
      expect(getAdminSettings(db)).toEqual({
        tariff: expect.objectContaining({ starsAmount: 600, kaspiAmountKzt: 4500, durationDays: 30, reminderDaysBefore: 3 }),
        updatedAt: null
      });

      expect(adminUpdateSettings(db, "100", null, NOW)).toMatchObject({ ok: false, status: 400 });
      expect(adminUpdateSettings(db, "100", {}, NOW)).toEqual({
        ok: false,
        status: 400,
        error: "Укажите хотя бы одно поле тарифа"
      });
      expect(adminUpdateSettings(db, "100", { starsAmount: 0 }, NOW)).toMatchObject({ ok: false, status: 400 });
      expect(adminUpdateSettings(db, "100", { durationDays: 30, extra: 1 }, NOW)).toMatchObject({
        ok: false,
        status: 400
      });
      expect(getTariffUpdatedAt(db)).toBeNull();
      expect(auditCount(db)).toBe(0);

      const updated = adminUpdateSettings(
        db,
        "100",
        { starsAmount: 800, kaspiPhone: "+7 700 000 00 00", reminderDaysBefore: 5 },
        NOW
      );
      expect(updated).toMatchObject({
        ok: true,
        changed: ["starsAmount", "kaspiPhone", "reminderDaysBefore"],
        settings: {
          updatedAt: NOW,
          tariff: expect.objectContaining({
            starsAmount: 800,
            kaspiAmountKzt: 4500,
            durationDays: 30,
            reminderDaysBefore: 5,
            kaspiPhone: "+7 700 000 00 00"
          })
        }
      });
      expect(getTariffSettings(db)).toMatchObject({ starsAmount: 800, kaspiPhone: "+7 700 000 00 00" });
      expect(getTariffUpdatedAt(db)).toBe(NOW);
      const audit = listAdminAudit(db, 1)[0];
      expect(audit).toMatchObject({
        adminUserId: "100",
        action: "settings.update",
        targetType: "tariff",
        targetId: "subscription.tariff",
        createdAt: NOW
      });
      expect(JSON.parse(audit.details!)).toMatchObject({
        changed: ["starsAmount", "kaspiPhone", "reminderDaysBefore"],
        tariff: expect.objectContaining({ starsAmount: 800, reminderDaysBefore: 5 })
      });

      // Патч с теми же значениями не меняет дату обновления и не пишет аудит.
      const same = adminUpdateSettings(db, "100", { starsAmount: 800, reminderDaysBefore: 5 }, NOW + 1000);
      expect(same).toMatchObject({ ok: true, changed: [], settings: { updatedAt: NOW } });
      expect(getTariffUpdatedAt(db)).toBe(NOW);
      expect(auditCount(db)).toBe(1);

      // Частичное изменение снова обновляет дату и журнал.
      const second = adminUpdateSettings(db, "100", { kaspiDetails: "  Новые   реквизиты  " }, NOW + 2000);
      expect(second).toMatchObject({ ok: true, changed: ["kaspiDetails"], settings: { updatedAt: NOW + 2000 } });
      expect(getTariffSettings(db).kaspiDetails).toBe("Новые реквизиты");
      expect(auditCount(db)).toBe(2);
      expect(JSON.parse(getMeta(db, "subscription.tariff")!)).toMatchObject({ kaspiDetails: "Новые реквизиты" });
    } finally {
      db.close();
    }
  });

  it("writeTariffSettings и paymentProviderLabel доступны админке", () => {
    const db = makeDb();
    try {
      writeTariffSettings(db, { durationDays: 45 }, NOW);
      expect(getAdminSettings(db).tariff.durationDays).toBe(45);
      expect(paymentProviderLabel("stars")).toBe("Telegram Stars");
      expect(paymentProviderLabel("kaspi")).toBe("Kaspi");
      expect(paymentProviderLabel("admin")).toBe("Ручная выдача");
    } finally {
      db.close();
    }
  });
});
