import { describe, expect, it, vi } from "vitest";
import { openDb, setMeta, type Db } from "../db";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { DAY_MS } from "../../shared/subscription";
import {
  banUser,
  getUserBan,
  getSubscriptionRecord,
  writeTariffSettings
} from "./subscriptions";
import {
  completeStarsPayment,
  createStarsInvoice,
  getPaymentRow,
  listUserPayments,
  submitKaspiReceipt,
  toKaspiSubmitResponse,
  verifyStarsPreCheckout
} from "./payments";

const NOW = Date.UTC(2026, 11, 26, 9, 0, 0);

function makeDb(owner?: string): Db {
  const db = openDb(":memory:");
  if (owner) {
    setMeta(db, K.owner, owner);
    setMeta(db, K.chat, owner);
  }
  return db;
}

function kaspiCount(db: Db): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'kaspi'").get() as { n: number }).n);
}

describe("Telegram Stars: счёт, pre_checkout и успешная оплата", () => {
  it("создаёт pending-счёт XTR по тарифу и отменяет прежний неоплаченный счёт", () => {
    const db = makeDb();
    try {
      const first = createStarsInvoice(db, "42", { now: NOW });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("unreachable");
      expect(first.invoice.paymentId).toBeGreaterThan(0);
      expect(first.invoice.payload).toMatch(/^sw24_[0-9a-f]{36}$/);
      expect(first.invoice).toMatchObject({
        amount: 600,
        currency: "XTR",
        days: 30,
        title: "SWEEP (24) — подписка на 30 дн."
      });
      expect(first.invoice.description).toContain("fast-режим");
      expect(getPaymentRow(db, first.invoice.paymentId)).toMatchObject({
        user_id: "42",
        telegram_user_id: "42",
        provider: "stars",
        status: "pending",
        amount: 600,
        currency: "XTR",
        days: 30,
        risk_flags: "[]",
        created_at: NOW,
        updated_at: NOW
      });

      const second = createStarsInvoice(db, "42", { now: NOW + 1000 });
      expect(second.ok).toBe(true);
      if (!second.ok) throw new Error("unreachable");
      expect(second.invoice.payload).not.toBe(first.invoice.payload);
      expect(getPaymentRow(db, first.invoice.paymentId)).toMatchObject({
        status: "cancelled",
        note: "Заменён новым счётом",
        updated_at: NOW + 1000
      });
      expect(getPaymentRow(db, second.invoice.paymentId)?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("владелец (Telegram id 100) получает счёт в общем профиле default и telegram_user_id 100", () => {
    const db = makeDb("100");
    try {
      const inv = createStarsInvoice(db, "100", { now: NOW });
      expect(inv.ok).toBe(true);
      if (!inv.ok) throw new Error("unreachable");
      const row = getPaymentRow(db, inv.invoice.paymentId);
      expect(row).toMatchObject({ user_id: "default", telegram_user_id: "100" });
      const local = createStarsInvoice(db, undefined, { now: NOW + 1 });
      expect(local.ok).toBe(true);
      if (!local.ok) throw new Error("unreachable");
      expect(getPaymentRow(db, local.invoice.paymentId)).toMatchObject({
        user_id: "default",
        telegram_user_id: "100"
      });
      expect(getPaymentRow(db, inv.invoice.paymentId)?.status).toBe("cancelled");
    } finally {
      db.close();
    }
  });

  it("берет цену и длительность из настроек тарифа и не создаёт счёт забаненному", () => {
    const db = makeDb();
    try {
      writeTariffSettings(db, { starsAmount: 750, durationDays: 45 }, NOW);
      const inv = createStarsInvoice(db, "42", { now: NOW });
      expect(inv.ok).toBe(true);
      if (!inv.ok) throw new Error("unreachable");
      expect(inv.invoice).toMatchObject({ amount: 750, days: 45, title: "SWEEP (24) — подписка на 45 дн." });

      banUser(db, "42", { reason: "Спам", now: NOW });
      expect(createStarsInvoice(db, "42", { now: NOW })).toEqual({
        ok: false,
        status: 403,
        error: "Отправка платежей ограничена: пользователь заблокирован"
      });
    } finally {
      db.close();
    }
  });

  it("verifyStarsPreCheckout подтверждает свой pending-счёт и отклоняет сумму, валюту, чужой/старый счёт", () => {
    const db = makeDb();
    try {
      const inv = createStarsInvoice(db, "42", { now: NOW });
      if (!inv.ok) throw new Error("unreachable");
      const payload = inv.invoice.payload;

      expect(verifyStarsPreCheckout(db, { payload, amount: 600, currency: "XTR", telegramUserId: "42" }, { now: NOW }))
        .toMatchObject({ ok: true, payment: { id: inv.invoice.paymentId } });
      // Валюта регистронезависима; отсутствие валюты не мешает проверке.
      expect(verifyStarsPreCheckout(db, { payload, amount: "600", currency: "xtr", telegramUserId: 42 })).toMatchObject({
        ok: true
      });
      expect(verifyStarsPreCheckout(db, { payload, amount: 600, telegramUserId: "42" }).ok).toBe(true);

      expect(verifyStarsPreCheckout(db, { payload, amount: 1, currency: "XTR", telegramUserId: "42" })).toEqual({
        ok: false,
        error: "Сумма счёта не совпадает"
      });
      expect(verifyStarsPreCheckout(db, { payload, amount: 600, currency: "USD", telegramUserId: "42" })).toEqual({
        ok: false,
        error: "Валюта счёта не совпадает"
      });
      expect(verifyStarsPreCheckout(db, { payload, amount: 600, currency: "XTR", telegramUserId: "43" })).toEqual({
        ok: false,
        error: "Счёт принадлежит другому пользователю"
      });
      expect(verifyStarsPreCheckout(db, { payload: "", amount: 600, currency: "XTR", telegramUserId: "42" })).toEqual({
        ok: false,
        error: "Некорректный счёт"
      });
      expect(verifyStarsPreCheckout(db, { payload: null, amount: 600, currency: "XTR", telegramUserId: "42" })).toEqual({
        ok: false,
        error: "Некорректный счёт"
      });
      expect(verifyStarsPreCheckout(db, { payload: "sw24_unknown", amount: 600, currency: "XTR", telegramUserId: "42" })).toEqual({
        ok: false,
        error: "Счёт не найден"
      });

      // После выпуска нового счёта старый отменён.
      createStarsInvoice(db, "42", { now: NOW + 1 });
      expect(verifyStarsPreCheckout(db, { payload, amount: 600, currency: "XTR", telegramUserId: "42" })).toEqual({
        ok: false,
        error: "Счёт уже неактуален — создайте новый"
      });

      // Бан отменяет pending-счёт, поэтому он уже неактуален.
      const bannedInv = createStarsInvoice(db, "43", { now: NOW + 2 });
      if (!bannedInv.ok) throw new Error("unreachable");
      banUser(db, "43", { reason: "Спам", now: NOW + 3 });
      expect(
        verifyStarsPreCheckout(db, {
          payload: bannedInv.invoice.payload,
          amount: 600,
          currency: "XTR",
          telegramUserId: "43"
        })
      ).toEqual({ ok: false, error: "Счёт уже неактуален — создайте новый" });

      // Гонка: бан появился, пока счёт ещё pending — проверка бана срабатывает в pre_checkout.
      const raceInv = createStarsInvoice(db, "44", { now: NOW + 4 });
      if (!raceInv.ok) throw new Error("unreachable");
      db.prepare(
        "INSERT INTO user_bans(user_id, reason, banned_at, banned_by) VALUES ('44', 'Спам', ?, 'admin')"
      ).run(NOW + 5);
      expect(
        verifyStarsPreCheckout(db, {
          payload: raceInv.invoice.payload,
          amount: 600,
          currency: "XTR",
          telegramUserId: "44"
        })
      ).toEqual({ ok: false, error: "Отправка платежей ограничена: пользователь заблокирован" });
    } finally {
      db.close();
    }
  });

  it("completeStarsPayment активирует 30 дней, идемпотентен по charge id и продлевает от max(now, expiresAt)", () => {
    const db = makeDb();
    try {
      const inv = createStarsInvoice(db, "42", { now: NOW });
      if (!inv.ok) throw new Error("unreachable");
      const paidAt = NOW + 5000;
      const res = completeStarsPayment(
        db,
        {
          payload: inv.invoice.payload,
          telegramPaymentChargeId: "tg-charge-1",
          providerPaymentChargeId: "prov-1",
          amount: 600,
          currency: "XTR",
          telegramUserId: "42"
        },
        { now: paidAt }
      );
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("unreachable");
      expect(res.alreadyProcessed).toBe(false);
      expect(res.expiresAt).toBe(paidAt + 30 * DAY_MS);
      expect(res.payment).toMatchObject({
        id: inv.invoice.paymentId,
        status: "approved",
        paidAt,
        reviewedAt: paidAt,
        amount: 600,
        currency: "XTR",
        days: 30
      });
      expect(getSubscriptionRecord(db, "42")).toEqual({
        userId: "42",
        startedAt: paidAt,
        expiresAt: paidAt + 30 * DAY_MS,
        lastPaymentId: inv.invoice.paymentId,
        updatedAt: paidAt
      });
      expect(getPaymentRow(db, inv.invoice.paymentId)).toMatchObject({
        telegram_payment_charge_id: "tg-charge-1",
        provider_payment_charge_id: "prov-1",
        status: "approved"
      });

      // Повтор того же платежа не продлевает подписку второй раз.
      const repeat = completeStarsPayment(
        db,
        {
          payload: inv.invoice.payload,
          telegramPaymentChargeId: "tg-charge-1",
          providerPaymentChargeId: "prov-1",
          amount: 600,
          currency: "XTR",
          telegramUserId: "42"
        },
        { now: paidAt + 1000 }
      );
      expect(repeat).toMatchObject({
        ok: true,
        alreadyProcessed: true,
        expiresAt: paidAt + 30 * DAY_MS,
        payment: { id: inv.invoice.paymentId, status: "approved" }
      });
      expect(getSubscriptionRecord(db, "42")?.expiresAt).toBe(paidAt + 30 * DAY_MS);

      // Повтор с другим payload или от другого пользователя — отказ.
      const next = createStarsInvoice(db, "42", { now: paidAt + 2000 });
      if (!next.ok) throw new Error("unreachable");
      expect(
        completeStarsPayment(
          db,
          {
            payload: next.invoice.payload,
            telegramPaymentChargeId: "tg-charge-1",
            amount: 600,
            currency: "XTR",
            telegramUserId: "42"
          },
          { now: paidAt + 3000 }
        )
      ).toEqual({ ok: false, error: "Идентификатор платежа уже использован для другого счёта" });

      // Продление от текущего срока: новый платёж добавляет 30 дней к остатку.
      const extended = completeStarsPayment(
        db,
        {
          payload: next.invoice.payload,
          telegramPaymentChargeId: "tg-charge-2",
          amount: 600,
          currency: "XTR",
          telegramUserId: "42"
        },
        { now: paidAt + 5 * DAY_MS }
      );
      expect(extended).toMatchObject({
        ok: true,
        alreadyProcessed: false,
        expiresAt: paidAt + 60 * DAY_MS
      });
      expect(getSubscriptionRecord(db, "42")?.startedAt).toBe(paidAt);
      expect(getSubscriptionRecord(db, "42")?.lastPaymentId).toBe(next.invoice.paymentId);
    } finally {
      db.close();
    }
  });

  it("completeStarsPayment принимает отменённый счёт, но отклоняет чужой, оплаченный другим charge id и забаненный", () => {
    const db = makeDb();
    try {
      // Старый счёт отменяется при выпуске нового — оплата по нему всё равно возможна (платёж уже прошёл в Telegram).
      const cancelled = createStarsInvoice(db, "42", { now: NOW });
      const fresh = createStarsInvoice(db, "42", { now: NOW + 1 });
      if (!cancelled.ok || !fresh.ok) throw new Error("unreachable");
      expect(getPaymentRow(db, cancelled.invoice.paymentId)?.status).toBe("cancelled");
      const payCancelled = completeStarsPayment(
        db,
        {
          payload: cancelled.invoice.payload,
          telegramPaymentChargeId: "tg-cancelled",
          amount: 600,
          currency: "XTR",
          telegramUserId: "42"
        },
        { now: NOW + 2 }
      );
      expect(payCancelled).toMatchObject({
        ok: true,
        alreadyProcessed: false,
        expiresAt: NOW + 2 + 30 * DAY_MS
      });
      // Тот же оплаченный счёт другим charge id — не продлеваем.
      expect(
        completeStarsPayment(
          db,
          {
            payload: cancelled.invoice.payload,
            telegramPaymentChargeId: "tg-other",
            amount: 600,
            currency: "XTR",
            telegramUserId: "42"
          },
          { now: NOW + 3 }
        )
      ).toMatchObject({ ok: false, error: "Счёт уже оплачен другим платежом", payment: { status: "approved" } });

      // Чужой счёт.
      expect(
        completeStarsPayment(
          db,
          {
            payload: fresh.invoice.payload,
            telegramPaymentChargeId: "tg-stranger",
            amount: 600,
            currency: "XTR",
            telegramUserId: "43"
          },
          { now: NOW + 3 }
        )
      ).toEqual({ ok: false, error: "Счёт принадлежит другому пользователю" });

      // Некорректные входные данные.
      expect(
        completeStarsPayment(db, { payload: "", telegramPaymentChargeId: "tg-x", amount: 600, telegramUserId: "42" })
      ).toEqual({ ok: false, error: "Некорректный счёт" });
      expect(
        completeStarsPayment(db, { payload: fresh.invoice.payload, telegramPaymentChargeId: "  ", amount: 600, telegramUserId: "42" })
      ).toEqual({ ok: false, error: "Не указан идентификатор платежа Telegram" });
      expect(
        completeStarsPayment(db, { payload: fresh.invoice.payload, telegramPaymentChargeId: null, amount: 600, telegramUserId: "42" })
      ).toEqual({ ok: false, error: "Не указан идентификатор платежа Telegram" });
      expect(
        completeStarsPayment(db, { payload: "sw24_nope", telegramPaymentChargeId: "tg-x", amount: 600, telegramUserId: "42" })
      ).toEqual({ ok: false, error: "Счёт не найден" });

      // Отклонённый счёт.
      const rejected = createStarsInvoice(db, "44", { now: NOW });
      if (!rejected.ok) throw new Error("unreachable");
      db.prepare("UPDATE payments SET status = 'rejected' WHERE id = ?").run(rejected.invoice.paymentId);
      expect(
        completeStarsPayment(
          db,
          {
            payload: rejected.invoice.payload,
            telegramPaymentChargeId: "tg-rejected",
            amount: 600,
            currency: "XTR",
            telegramUserId: "44"
          },
          { now: NOW + 4 }
        )
      ).toMatchObject({ ok: false, error: "Счёт отклонён — обратитесь в поддержку" });

      // Забаненным счёт не активируется.
      const bannedInv = createStarsInvoice(db, "45", { now: NOW });
      if (!bannedInv.ok) throw new Error("unreachable");
      banUser(db, "45", { reason: "Спам", now: NOW + 5 });
      expect(
        completeStarsPayment(
          db,
          {
            payload: bannedInv.invoice.payload,
            telegramPaymentChargeId: "tg-banned",
            amount: 600,
            currency: "XTR",
            telegramUserId: "45"
          },
          { now: NOW + 6 }
        )
      ).toEqual({ ok: false, error: "Отправка платежей ограничена: пользователь заблокирован" });
      expect(getSubscriptionRecord(db, "45")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("completeStarsPayment при несовпадении суммы/валюты не активирует подписку и помечает платёж stars_mismatch", () => {
    const db = makeDb();
    try {
      const inv = createStarsInvoice(db, "42", { now: NOW });
      if (!inv.ok) throw new Error("unreachable");
      const wrongAmount = completeStarsPayment(
        db,
        {
          payload: inv.invoice.payload,
          telegramPaymentChargeId: "tg-bad-amount",
          amount: 1,
          currency: "XTR",
          telegramUserId: "42"
        },
        { now: NOW + 1 }
      );
      expect(wrongAmount).toMatchObject({
        ok: false,
        error: "Параметры платежа не совпали со счётом — платёж передан на проверку",
        payment: { id: inv.invoice.paymentId, status: "pending", riskFlags: ["stars_mismatch"] }
      });
      expect(getSubscriptionRecord(db, "42")).toBeNull();
      expect(getPaymentRow(db, inv.invoice.paymentId)).toMatchObject({
        status: "pending",
        note: "Параметры successful_payment не совпали со счётом",
        telegram_payment_charge_id: null
      });

      const wrongCurrency = completeStarsPayment(
        db,
        {
          payload: inv.invoice.payload,
          telegramPaymentChargeId: "tg-bad-currency",
          amount: 600,
          currency: "USD",
          telegramUserId: "42"
        },
        { now: NOW + 2 }
      );
      expect(wrongCurrency).toMatchObject({ ok: false, payment: { status: "pending", riskFlags: ["stars_mismatch"] } });
      expect(getSubscriptionRecord(db, "42")).toBeNull();

      // Корректный платёж по тому же счёту после инцидента проходит.
      const ok = completeStarsPayment(
        db,
        {
          payload: inv.invoice.payload,
          telegramPaymentChargeId: "tg-good",
          amount: 600,
          currency: "XTR",
          telegramUserId: "42"
        },
        { now: NOW + 3 }
      );
      expect(ok).toMatchObject({ ok: true, alreadyProcessed: false, expiresAt: NOW + 3 + 30 * DAY_MS });
      expect(getPaymentRow(db, inv.invoice.paymentId)).toMatchObject({
        status: "approved",
        risk_flags: '["stars_mismatch"]',
        note: "Параметры successful_payment не совпали со счётом",
        telegram_payment_charge_id: "tg-good"
      });
    } finally {
      db.close();
    }
  });

  it("listUserPayments отдаёт платежи своего профиля новыми первыми с ограничением", () => {
    const db = makeDb("100");
    try {
      const a = createStarsInvoice(db, "42", { now: NOW });
      const b = createStarsInvoice(db, "42", { now: NOW + 1000 });
      const c = createStarsInvoice(db, "100", { now: NOW + 2000 });
      if (!a.ok || !b.ok || !c.ok) throw new Error("unreachable");

      expect(listUserPayments(db, "42").map((p) => p.id)).toEqual([b.invoice.paymentId, a.invoice.paymentId]);
      expect(listUserPayments(db, "42", 1).map((p) => p.id)).toEqual([b.invoice.paymentId]);
      expect(listUserPayments(db, "42").map((p) => p.status)).toEqual(["pending", "cancelled"]);
      expect(listUserPayments(db, "100").map((p) => p.id)).toEqual([c.invoice.paymentId]);
      expect(listUserPayments(db, undefined).map((p) => p.id)).toEqual([c.invoice.paymentId]);
      expect(listUserPayments(db, "999")).toEqual([]);
    } finally {
      db.close();
    }
  });
});

function receiptText(opts: { op?: string | null; amount?: string | null; date?: string | null; link?: string } = {}): string {
  const lines = ["АО Kaspi Bank", "Чек перевода"];
  const op = opts.op === undefined ? "123456789012" : opts.op;
  const amount = opts.amount === undefined ? "4 500 ₸" : opts.amount;
  const date = opts.date === undefined ? "26.12.2026 11:30" : opts.date;
  if (op) lines.push(`Номер операции: ${op}`);
  if (amount) lines.push(`Сумма перевода: ${amount}`);
  if (date) lines.push(`Дата операции: ${date}`);
  if (opts.link) lines.push(`Ссылка: ${opts.link}`);
  return lines.join("\n");
}

function fakeFetch(handler: (input: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
}

function htmlFetch(html: string, status = 200): typeof fetch {
  return fakeFetch(() => new Response(html, { status }));
}

function pageHtml(op = "123456789012", amount = "4 500 ₸"): string {
  return `<html><body><div>Чек Kaspi</div><div>Номер операции: ${op}</div><div>Сумма: ${amount}</div></body></html>`;
}

describe("Kaspi-чек: автопроверка и отказы без бана", () => {
  it("принимает корректный текстовый чек и создаёт pending-платёж KZT", async () => {
    const db = makeDb();
    try {
      const res = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("unreachable");
      expect(res.duplicate).toBe(false);
      expect(res.message).toContain("ожидает проверки администратором");
      expect(res.payment).toMatchObject({
        provider: "kaspi",
        status: "pending",
        amount: 4500,
        currency: "KZT",
        days: 30,
        operationId: "123456789012",
        receiptKind: "text",
        receiptUrl: null,
        riskFlags: [],
        note: null,
        createdAt: NOW,
        updatedAt: NOW,
        paidAt: null,
        reviewedAt: null
      });
      expect(toKaspiSubmitResponse(res)).toEqual({
        ok: true,
        duplicate: false,
        message: res.message,
        payment: res.payment
      });
      const row = getPaymentRow(db, res.payment.id);
      expect(row).toMatchObject({
        user_id: "42",
        telegram_user_id: "42",
        raw_text: receiptText(),
        public_page_status: "not_checked",
        receipt_date: Date.UTC(2026, 11, 26, 6, 30),
        fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/)
      });
    } finally {
      db.close();
    }
  });

  it("использует тариф из настроек и профиль владельца default", async () => {
    const db = makeDb("100");
    try {
      writeTariffSettings(db, { kaspiAmountKzt: 5000, durationDays: 60 }, NOW - 1000);
      const res = await submitKaspiReceipt(
        db,
        "100",
        { text: receiptText({ amount: "5 000 ₸" }) },
        { now: NOW }
      );
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error("unreachable");
      expect(res.payment).toMatchObject({ amount: 5000, days: 60 });
      expect(getPaymentRow(db, res.payment.id)).toMatchObject({ user_id: "default", telegram_user_id: "100" });
    } finally {
      db.close();
    }
  });

  it("повторная отправка того же чека тем же пользователем возвращает duplicate без нового платежа", async () => {
    const db = makeDb();
    try {
      const first = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW });
      if (!first.ok) throw new Error("unreachable");
      const again = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW + 1000 });
      expect(again).toMatchObject({
        ok: true,
        duplicate: true,
        message: "Этот чек уже отправлен и ожидает проверки.",
        payment: { id: first.payment.id, status: "pending" }
      });
      // Тот же номер операции, но другой текст — тоже дубль.
      const sameOp = await submitKaspiReceipt(
        db,
        "42",
        { text: receiptText({ date: "25.12.2026 10:00" }) },
        { now: NOW + 2000 }
      );
      expect(sameOp).toMatchObject({ ok: true, duplicate: true, payment: { id: first.payment.id } });
      expect(kaspiCount(db)).toBe(1);

      // После одобрения повтор сообщает, что чек уже одобрен.
      db.prepare("UPDATE payments SET status = 'approved' WHERE id = ?").run(first.payment.id);
      const approved = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW + 3000 });
      expect(approved).toMatchObject({
        ok: true,
        duplicate: true,
        message: "Этот чек уже одобрен.",
        payment: { id: first.payment.id, status: "approved" }
      });
      expect(getUserBan(db, "42")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("чек другого пользователя — отказ, бан и rejected-запись с дублем", async () => {
    const db = makeDb();
    try {
      const first = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW });
      if (!first.ok) throw new Error("unreachable");

      const stolen = await submitKaspiReceipt(db, "43", { text: receiptText() }, { now: NOW + 1000 });
      expect(stolen.ok).toBe(false);
      if (stolen.ok) throw new Error("unreachable");
      expect(stolen).toMatchObject({
        status: 400,
        banned: true,
        error: "Этот чек уже использован другим пользователем. Отправка чеков заблокирована."
      });
      expect(stolen.payment).toMatchObject({
        provider: "kaspi",
        status: "rejected",
        receiptKind: "text",
        note: "Повторная отправка чека другого пользователя"
      });
      expect(stolen.payment?.riskFlags).toEqual(expect.arrayContaining(["duplicate_operation", "duplicate_fingerprint"]));
      expect(kaspiCount(db)).toBe(2);
      expect(getUserBan(db, "43")).toMatchObject({
        userId: "43",
        reason: "Повторная отправка чека другого пользователя",
        bannedBy: "system",
        bannedAt: NOW + 1000
      });
      expect(getUserBan(db, "42")).toBeNull();

      // Забаненному следующий чек не принимается вообще.
      const banned = await submitKaspiReceipt(db, "43", { text: receiptText({ op: "999888777666" }) }, { now: NOW + 2000 });
      expect(banned).toEqual({
        ok: false,
        status: 403,
        banned: true,
        error: "Отправка чеков ограничена: пользователь заблокирован"
      });
      expect(kaspiCount(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it("неофициальный «kaspi»-домен — явная подделка: отказ, бан и флаг unofficial_domain", async () => {
    const db = makeDb();
    try {
      for (const badLink of [
        "https://kaspi.kz.evil.example/receipt/123456789012",
        "https://fakekaspi.com/r/123456789012"
      ]) {
        const res = await submitKaspiReceipt(
          db,
          "42",
          { text: receiptText({ link: badLink }) },
          { now: NOW }
        );
        expect(res.ok).toBe(false);
        if (res.ok) throw new Error("unreachable");
        expect(res).toMatchObject({
          status: 400,
          banned: true,
          error: expect.stringContaining("неофициальный домен Kaspi")
        });
        expect(res.payment).toMatchObject({
          status: "rejected",
          receiptUrl: badLink,
          riskFlags: ["unofficial_domain"],
          note: "Неофициальный домен Kaspi"
        });
        expect(getUserBan(db, "42")).toMatchObject({
          reason: "Поддельный чек Kaspi (неофициальный домен)",
          bannedBy: "system"
        });
        // Снимаем бан, чтобы проверить вторую ссылку отдельным сценарием.
        db.prepare("DELETE FROM user_bans WHERE user_id = '42'").run();
      }
      expect(kaspiCount(db)).toBe(2);
      // Отклонённые чеки не мешают позже прислать корректный чек с тем же номером операции.
      const good = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW + 1 });
      expect(good).toMatchObject({ ok: true, duplicate: false });
    } finally {
      db.close();
    }
  });

  it("отсутствие номера/суммы/даты, неверная сумма или дата отклоняются без бана и без активации", async () => {
    const db = makeDb();
    try {
      const cases: {
        input: { text: string };
        flag: string;
        error: string;
      }[] = [
        {
          input: { text: receiptText({ op: null }) },
          flag: "operation_id_missing",
          error: "Не удалось распознать номер операции в чеке. Пришлите чек Kaspi целиком: PDF, фото, текст или ссылку."
        },
        {
          input: { text: receiptText({ amount: null }) },
          flag: "amount_missing",
          error: "Не удалось распознать сумму перевода в чеке Kaspi."
        },
        {
          input: { text: receiptText({ amount: "5 000 ₸" }) },
          flag: "amount_mismatch",
          error: "Сумма чека 5000 ₸ не совпадает со стоимостью подписки 4500 ₸."
        },
        {
          input: { text: receiptText({ date: null }) },
          flag: "date_missing",
          error: "Не удалось распознать дату операции в чеке Kaspi."
        },
        {
          input: { text: receiptText({ date: "01.01.2020 10:00" }) },
          flag: "date_invalid",
          error: "Дата чека вне допустимого периода: чек должен быть свежим (не в будущем и не старше 30 дней)."
        },
        {
          input: { text: receiptText({ date: "01.01.2027 10:00" }) },
          flag: "date_invalid",
          error: "Дата чека вне допустимого периода: чек должен быть свежим (не в будущем и не старше 30 дней)."
        }
      ];
      let n = 0;
      for (const item of cases) {
        const res = await submitKaspiReceipt(db, "42", item.input, { now: NOW + n++ });
        expect(res.ok, item.flag).toBe(false);
        if (res.ok) throw new Error("unreachable");
        expect(res.status, item.flag).toBe(400);
        expect("banned" in res, item.flag).toBe(false);
        expect(res.error, item.flag).toBe(item.error);
        expect(res.payment, item.flag).toMatchObject({
          status: "rejected",
          riskFlags: [item.flag],
          note: item.error
        });
      }
      expect(getUserBan(db, "42")).toBeNull();
      expect(getSubscriptionRecord(db, "42")).toBeNull();

      // Отклонённая попытка с тем же номером операции не блокирует корректный чек.
      const ok = await submitKaspiReceipt(db, "42", { text: receiptText() }, { now: NOW + 10 });
      expect(ok.ok).toBe(true);
      if (!ok.ok) throw new Error("unreachable");
      expect(ok.payment).toMatchObject({ status: "pending", riskFlags: [] });
    } finally {
      db.close();
    }
  });

  it("пустой чек отклоняется 400 без записи в payments", async () => {
    const db = makeDb();
    try {
      for (const input of [{}, { text: "   ", url: "  " }]) {
        expect(await submitKaspiReceipt(db, "42", input, { now: NOW })).toEqual({
          ok: false,
          status: 400,
          error: "Пришлите текст, ссылку, QR, фото или PDF чека Kaspi"
        });
      }
      expect(kaspiCount(db)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("Kaspi-чек: публичная страница и ручная проверка", () => {
  it("ссылка на публичную страницу: verified с сетью, unverified без сети и при сетевой ошибке", async () => {
    const db = makeDb();
    try {
      const text = receiptText({ link: "https://kaspi.kz/receipt/123456789012" });
      const verifiedFetch = htmlFetch(pageHtml());
      const verified = await submitKaspiReceipt(db, "42", { text }, { now: NOW, fetchImpl: verifiedFetch });
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error("unreachable");
      expect(verified.payment).toMatchObject({
        status: "pending",
        receiptKind: "text",
        receiptUrl: "https://kaspi.kz/receipt/123456789012",
        riskFlags: []
      });
      const row = getPaymentRow(db, verified.payment.id);
      expect(row).toMatchObject({ public_page_status: "verified", operation_id: "123456789012" });
      expect(verifiedFetch).toHaveBeenCalledTimes(1);
      const [requestedUrl] = (verifiedFetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(requestedUrl).toBe("https://kaspi.kz/receipt/123456789012");

      // Без сетевого стека чек принимается на ручную проверку с флагом unverified.
      const noNet = await submitKaspiReceipt(db, "43", { text: receiptText({ op: "222333444555", link: "https://kaspi.kz/receipt/222333444555" }) }, { now: NOW });
      expect(noNet.ok).toBe(true);
      if (!noNet.ok) throw new Error("unreachable");
      expect(noNet.payment.riskFlags).toEqual(["public_page_unverified"]);
      expect(getPaymentRow(db, noNet.payment.id)?.public_page_status).toBe("unverified");

      // Сетевая ошибка — тоже unverified, без бана.
      const failing = fakeFetch(() => {
        throw new Error("ECONNRESET");
      });
      const errNet = await submitKaspiReceipt(
        db,
        "44",
        { text: receiptText({ op: "333444555666", link: "https://kaspi.kz/receipt/333444555666" }) },
        { now: NOW, fetchImpl: failing }
      );
      expect(errNet.ok).toBe(true);
      if (!errNet.ok) throw new Error("unreachable");
      expect(errNet.payment.riskFlags).toEqual(["public_page_unverified"]);
      expect(getUserBan(db, "44")).toBeNull();

      // HTTP 404 — тоже unverified.
      const notFound = htmlFetch("not found", 404);
      const http404 = await submitKaspiReceipt(
        db,
        "45",
        { text: receiptText({ op: "444555666777", link: "https://kaspi.kz/receipt/444555666777" }) },
        { now: NOW, fetchImpl: notFound }
      );
      expect(http404).toMatchObject({ ok: true, payment: { riskFlags: ["public_page_unverified"] } });
    } finally {
      db.close();
    }
  });

  it("публичная страница не подтверждает чек (mismatch или редирект на чужой домен) — отказ, бан, rejected", async () => {
    const db = makeDb();
    try {
      const text = receiptText({ link: "https://kaspi.kz/receipt/123456789012" });
      const mismatchFetch = htmlFetch(pageHtml("123456789012", "5 000 ₸"));
      const res = await submitKaspiReceipt(db, "42", { text }, { now: NOW, fetchImpl: mismatchFetch });
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error("unreachable");
      expect(res).toMatchObject({
        status: 400,
        banned: true,
        error: "Чек не прошёл проверку публичной страницы Kaspi. Отправка чеков заблокирована."
      });
      expect(res.payment).toMatchObject({
        status: "rejected",
        riskFlags: ["public_page_mismatch"],
        note: expect.stringContaining("Публичная страница не подтверждает чек")
      });
      expect(getPaymentRow(db, res.payment!.id)).toMatchObject({
        public_page_status: "mismatch",
        reviewed_by: "system"
      });
      expect(getUserBan(db, "42")).toMatchObject({
        reason: "Поддельный чек Kaspi (несовпадение публичной страницы)",
        bannedBy: "system"
      });
      expect(getSubscriptionRecord(db, "42")).toBeNull();

      // Редирект публичной страницы на неофициальный домен — тоже mismatch и бан.
      const redirectFetch = fakeFetch(
        () => new Response(null, { status: 302, headers: { location: "https://evil.example/receipt" } })
      );
      const redirected = await submitKaspiReceipt(
        db,
        "43",
        { text: receiptText({ op: "555666777888", link: "https://kaspi.kz/receipt/555666777888" }) },
        { now: NOW, fetchImpl: redirectFetch }
      );
      expect(redirected).toMatchObject({ ok: false, status: 400, banned: true });
      if (redirected.ok) throw new Error("unreachable");
      expect(redirected.payment).toMatchObject({ status: "rejected", riskFlags: ["public_page_mismatch"] });
      expect(getUserBan(db, "43")).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it("фото/PDF/manual принимаются на ручную проверку без OCR и бана", async () => {
    const db = makeDb();
    const cases = [
      {
        input: { kind: "photo" as const, fileId: "FILE-PHOTO-1", fileName: "check.jpg", mimeType: "image/jpeg" },
        kind: "photo"
      },
      {
        input: { kind: "document" as const, fileId: "FILE-PDF-1", fileName: "receipt.pdf", mimeType: "application/pdf" },
        kind: "document"
      },
      {
        input: { kind: "manual" as const, text: "Перевод Kaspi 4500 от 26.12.2026" },
        kind: "manual"
      }
    ];
    try {
      let n = 0;
      for (const item of cases) {
        const res = await submitKaspiReceipt(db, "42", item.input, { now: NOW + n++ });
        expect(res.ok, item.kind).toBe(true);
        if (!res.ok) throw new Error("unreachable");
        expect(res.duplicate).toBe(false);
        expect(res.message).toBe("Чек принят и ожидает ручной проверки администратора.");
        expect(res.payment).toMatchObject({
          provider: "kaspi",
          status: "pending",
          receiptKind: item.kind,
          riskFlags: ["manual_review"],
          operationId: null,
          paidAt: null,
          reviewedAt: null
        });
        const row = getPaymentRow(db, res.payment.id);
        expect(row).toMatchObject({ public_page_status: "not_checked", reviewed_by: null, note: null });
        expect(row?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(getUserBan(db, "42")).toBeNull();

      // Повтор того же файла тем же пользователем — duplicate.
      const first = await submitKaspiReceipt(
        db,
        "42",
        { kind: "photo", fileId: "FILE-PHOTO-1", fileName: "check.jpg", mimeType: "image/jpeg" },
        { now: NOW + 10 }
      );
      expect(first).toMatchObject({ ok: true, duplicate: true, message: "Этот чек уже отправлен и ожидает проверки." });
      expect(kaspiCount(db)).toBe(3);

      // Тот же файл от другого пользователя — дубль по отпечатку, бан.
      const reused = await submitKaspiReceipt(
        db,
        "43",
        { kind: "photo", fileId: "FILE-PHOTO-1", fileName: "check.jpg", mimeType: "image/jpeg" },
        { now: NOW + 11 }
      );
      expect(reused).toMatchObject({
        ok: false,
        status: 400,
        banned: true,
        error: "Этот чек уже использован другим пользователем. Отправка чеков заблокирована."
      });
      if (reused.ok) throw new Error("unreachable");
      expect(reused.payment?.riskFlags).toEqual(["duplicate_fingerprint"]);
      expect(getUserBan(db, "43")).not.toBeNull();
      expect(kaspiCount(db)).toBe(4);
    } finally {
      db.close();
    }
  });

  it("ручной чек без файла различается по тексту; забаненный получает 403 даже на пустой ввод", async () => {
    const db = makeDb();
    try {
      const first = await submitKaspiReceipt(db, "42", { manual: true, text: "Перевод Kaspi 4500" }, { now: NOW });
      expect(first).toMatchObject({ ok: true, duplicate: false });
      const sameText = await submitKaspiReceipt(db, "42", { manual: true, text: "  перевод   kaspi 4500 " }, { now: NOW + 1 });
      expect(sameText).toMatchObject({ ok: true, duplicate: true });
      const otherText = await submitKaspiReceipt(db, "42", { manual: true, text: "Другой перевод" }, { now: NOW + 2 });
      expect(otherText).toMatchObject({ ok: true, duplicate: false });
      expect(kaspiCount(db)).toBe(2);

      banUser(db, "42", { reason: "Спам", now: NOW + 3 });
      expect(await submitKaspiReceipt(db, "42", {}, { now: NOW + 4 })).toEqual({
        ok: false,
        status: 403,
        banned: true,
        error: "Отправка чеков ограничена: пользователь заблокирован"
      });
      expect(kaspiCount(db)).toBe(2);
    } finally {
      db.close();
    }
  });
});
