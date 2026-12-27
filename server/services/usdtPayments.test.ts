import { describe, expect, it, vi } from "vitest";
import { openDb, setMeta, type Db } from "../db";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { DAY_MS, DEFAULT_TARIFF_SETTINGS, type UsdtInvoiceDTO } from "../../shared/subscription";
import {
  USDT_TON_MASTER_ADDRESS,
  USDT_TON_MASTER_RAW,
  encodeTonFriendlyAddress
} from "../../shared/tonAddress";
import {
  USDT_MEMO_PREFIX,
  applyUsdtTransfers,
  checkUsdtPayment,
  createUsdtInvoice,
  getPaymentRow,
  pollPendingUsdtPayments
} from "./payments";
import {
  banUser,
  getPendingUsdtInvoice,
  getSubscriptionRecord,
  getSubscriptionState,
  saveTariffSettings,
  writeTariffSettings
} from "./subscriptions";
import { UsdtTonApiError, type UsdtTonTransfer } from "./usdtTon";

const NOW = 1_800_000_000_000;
const WALLET = DEFAULT_TARIFF_SETTINGS.usdtAddress;
const WALLET_RAW = "0:168538dbfc15473c0041440b349b9bf20efde7660671bc6ff3b097913f6807aa";
const OTHER_RAW = "0:" + "2".repeat(64);
const SENDER_FRIENDLY = encodeTonFriendlyAddress(OTHER_RAW) as string;
const FAKE_JETTON_RAW = "0:" + "9".repeat(64);
const TX_HASH = "a".repeat(64);

function makeDb(owner?: string): Db {
  const db = openDb(":memory:");
  if (owner) {
    setMeta(db, K.owner, owner);
    setMeta(db, K.chat, owner);
  }
  return db;
}

function mustCreate(db: Db, userId: string, now = NOW): UsdtInvoiceDTO {
  const res = createUsdtInvoice(db, userId, { now });
  if (!res.ok) throw new Error(`invoice not created: ${res.error}`);
  return res.invoice;
}

function microOf(amount: number): bigint {
  return BigInt(Math.round(amount * 1_000_000));
}

function transferFor(
  invoice: UsdtInvoiceDTO,
  overrides: Partial<UsdtTonTransfer> = {}
): UsdtTonTransfer {
  const micro = microOf(invoice.amount);
  return {
    eventId: `evt-${invoice.paymentId}-${Math.random().toString(16).slice(2)}`,
    timestamp: Math.floor((invoice.createdAt + 60_000) / 1000),
    senderAddress: OTHER_RAW,
    recipientAddress: WALLET_RAW,
    jettonMaster: USDT_TON_MASTER_RAW,
    jettonDecimals: 6,
    amountMicro: micro,
    amountRaw: micro.toString(),
    comment: invoice.memo,
    txHash: TX_HASH,
    lt: "123456",
    ...overrides
  };
}

function tonApiEvent(
  invoice: UsdtInvoiceDTO,
  opts: {
    eventId?: string;
    timestamp?: number;
    comment?: string | null;
    amountMicro?: string;
    recipient?: string;
    sender?: string;
    jettonAddress?: string;
    decimals?: string;
    actionStatus?: string;
    actionType?: string;
    txHash?: string;
  } = {}
) {
  return {
    event_id: opts.eventId ?? `evt-${invoice.paymentId}`,
    timestamp: opts.timestamp ?? Math.floor((invoice.createdAt + 60_000) / 1000),
    actions: [
      {
        type: opts.actionType ?? "JettonTransfer",
        status: opts.actionStatus ?? "ok",
        JettonTransfer: {
          sender: { address: opts.sender ?? SENDER_FRIENDLY },
          recipient: { address: opts.recipient ?? WALLET },
          amount: opts.amountMicro ?? microOf(invoice.amount).toString(),
          jetton: {
            address: opts.jettonAddress ?? USDT_TON_MASTER_ADDRESS,
            decimals: opts.decimals ?? "6",
            symbol: "USDT"
          },
          comment: opts.comment === undefined ? invoice.memo : opts.comment
        }
      }
    ],
    base_transactions: [{ hash: opts.txHash ?? TX_HASH, lt: "123456" }]
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

describe("USDT (TON): счёт с уникальной суммой и memo", () => {
  it("создаёт счёт 10.01 USDT с memo, переиспользует pending и выдаёт уникальные offset разным профилям", () => {
    const db = makeDb("100");
    try {
      const first = createUsdtInvoice(db, "202", { now: NOW });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.reused).toBe(false);
      expect(first.invoice).toMatchObject({
        amount: 10.01,
        currency: "USDT",
        days: 30,
        address: WALLET,
        createdAt: NOW
      });
      expect(first.invoice.paymentId).toBeGreaterThan(0);
      expect(first.invoice.memo).toMatch(/^sw24-usdt-[0-9a-f]{16}$/);
      expect(first.invoice.memo.startsWith(USDT_MEMO_PREFIX)).toBe(true);

      expect(getPaymentRow(db, first.invoice.paymentId)).toMatchObject({
        user_id: "202",
        telegram_user_id: "202",
        provider: "usdt",
        status: "pending",
        amount: 10.01,
        currency: "USDT",
        days: 30,
        invoice_payload: first.invoice.memo,
        operation_id: null,
        risk_flags: "[]",
        created_at: NOW,
        updated_at: NOW
      });
      expect(getPendingUsdtInvoice(db, "202")).toEqual(first.invoice);

      // Повторное нажатие «Оплатить USDT» возвращает тот же счёт без новой записи.
      const again = createUsdtInvoice(db, "202", { now: NOW + 5000 });
      expect(again).toEqual({ ok: true, reused: true, invoice: first.invoice });
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt'").get()
      ).toEqual({ n: 1 });

      // Другой профиль получает следующий свободный offset.
      const second = mustCreate(db, "303", NOW + 1000);
      expect(second.amount).toBe(10.02);
      expect(second.memo).not.toBe(first.invoice.memo);

      // Владелец (Telegram id 100) пишется в общий профиль default.
      const owner = mustCreate(db, "100", NOW + 2000);
      expect(owner.amount).toBe(10.03);
      expect(getPaymentRow(db, owner.paymentId)).toMatchObject({
        user_id: "default",
        telegram_user_id: "100",
        invoice_payload: owner.memo
      });

      // rotate отменяет старый pending и создаёт новый счёт с новой суммой/memo.
      const rotated = createUsdtInvoice(db, "202", { now: NOW + 3000, rotate: true });
      expect(rotated.ok).toBe(true);
      if (!rotated.ok) return;
      expect(rotated.reused).toBe(false);
      expect(rotated.invoice.paymentId).not.toBe(first.invoice.paymentId);
      expect(rotated.invoice.memo).not.toBe(first.invoice.memo);
      expect(rotated.invoice.memo).toMatch(/^sw24-usdt-[0-9a-f]{16}$/);
      expect(getPaymentRow(db, first.invoice.paymentId)).toMatchObject({
        status: "cancelled",
        note: "Заменён новым счётом USDT",
        updated_at: NOW + 3000
      });
      // 10.01 освободился и достался новому счёту; 10.02 и 10.03 заняты.
      expect(rotated.invoice.amount).toBe(10.01);
      const fourth = mustCreate(db, "404", NOW + 4000);
      expect(fourth.amount).toBe(10.04);
    } finally {
      db.close();
    }
  });

  it("использует цену и срок из тарифа, смена USDT-настроек отменяет pending, а смена напоминания — нет", () => {
    const db = makeDb();
    try {
      expect(writeTariffSettings(db, { usdtAmount: 12.5, durationDays: 14 }, NOW - 1000)).toMatchObject({
        usdtAmount: 12.5,
        durationDays: 14
      });
      const custom = mustCreate(db, "202", NOW);
      expect(custom).toMatchObject({ amount: 12.51, days: 14 });
      expect(getSubscriptionState(db, "202", NOW).price).toMatchObject({ usdt: 12.5, durationDays: 14 });

      // Смена базовой цены отменяет старый счёт с пояснением и не даёт его переиспользовать.
      const saved = saveTariffSettings(db, { usdtAmount: 15 }, NOW + 1000);
      expect(saved).toMatchObject({ ok: true, changed: ["usdtAmount"] });
      expect(getPaymentRow(db, custom.paymentId)).toMatchObject({
        status: "cancelled",
        note: "Реквизиты или стоимость USDT изменились — создайте новый счёт",
        updated_at: NOW + 1000
      });
      expect(getPendingUsdtInvoice(db, "202")).toBeNull();

      const next = createUsdtInvoice(db, "202", { now: NOW + 2000 });
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      expect(next.reused).toBe(false);
      expect(next.invoice).toMatchObject({ amount: 15.01, days: 14 });

      // Напоминание не влияет на ожидающие счета USDT.
      expect(saveTariffSettings(db, { reminderDaysBefore: 1 }, NOW + 3000)).toMatchObject({ ok: true });
      expect(getPaymentRow(db, next.invoice.paymentId)).toMatchObject({ status: "pending", updated_at: NOW + 2000 });

      // Смена адреса получателя тоже отменяет счёт USDT.
      const newAddress = USDT_TON_MASTER_ADDRESS;
      expect(saveTariffSettings(db, { usdtAddress: newAddress }, NOW + 4000)).toMatchObject({ ok: true });
      expect(getPaymentRow(db, next.invoice.paymentId)?.status).toBe("cancelled");
      const third = mustCreate(db, "202", NOW + 5000);
      expect(third.address).toBe("UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p");
      expect(third.amount).toBe(15.01);
    } finally {
      db.close();
    }
  });

  it("не создаёт счёт забаненному (403) и возвращает 409, когда все 99 сумм заняты; освободившийся offset переиспользуется", () => {
    const db = makeDb();
    try {
      banUser(db, "999", { reason: "Спам", now: NOW });
      expect(createUsdtInvoice(db, "999", { now: NOW })).toEqual({
        ok: false,
        status: 403,
        error: "Отправка платежей ограничена: пользователь заблокирован"
      });

      const invoices: UsdtInvoiceDTO[] = [];
      for (let i = 0; i < 99; i++) {
        const inv = mustCreate(db, String(1000 + i), NOW + i);
        expect(inv.amount).toBeCloseTo(10 + (i + 1) / 100, 2);
        invoices.push(inv);
      }
      expect(new Set(invoices.map((i) => i.amount)).size).toBe(99);
      expect(new Set(invoices.map((i) => i.memo)).size).toBe(99);
      expect(invoices[0].amount).toBe(10.01);
      expect(invoices[98].amount).toBe(10.99);

      expect(createUsdtInvoice(db, "2000", { now: NOW + 1000 })).toEqual({
        ok: false,
        status: 409,
        error: "Свободных сумм для оплаты USDT временно нет — попробуйте позже"
      });
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt'").get()
      ).toEqual({ n: 99 });

      // Освободили 10.01 (отмена) — новый пользователь получает именно его.
      db.prepare("UPDATE payments SET status = 'cancelled' WHERE id = ?").run(invoices[0].paymentId);
      const next = mustCreate(db, "2000", NOW + 2000);
      expect(next.amount).toBe(10.01);
      expect(next.memo).not.toBe(invoices[0].memo);

      // Снова всё занято; rotate владельца 10.01 освобождает его сумму и забирает обратно с новым memo.
      expect(createUsdtInvoice(db, "2001", { now: NOW + 3000 })).toMatchObject({ ok: false, status: 409 });
      const rotated = createUsdtInvoice(db, "2000", { now: NOW + 4000, rotate: true });
      expect(rotated.ok).toBe(true);
      if (!rotated.ok) return;
      expect(rotated.reused).toBe(false);
      expect(rotated.invoice.amount).toBe(10.01);
      expect(rotated.invoice.paymentId).not.toBe(next.paymentId);
      expect(rotated.invoice.memo).not.toBe(next.memo);
      expect(getPaymentRow(db, next.paymentId)).toMatchObject({
        status: "cancelled",
        note: "Заменён новым счётом USDT"
      });
    } finally {
      db.close();
    }
  });
});

describe("USDT (TON): сопоставление переводов и активация", () => {
  it("активирует подписку по memo, записывает метаданные и идемпотентен по event_id", () => {
    const db = makeDb();
    try {
      const invoice = mustCreate(db, "202");
      const now = NOW + 120_000;
      const transfer = transferFor(invoice, {
        eventId: "event-usdt-1",
        timestamp: Math.floor((NOW + 60_000) / 1000)
      });
      const activated = applyUsdtTransfers(db, [transfer], { now });
      expect(activated).toHaveLength(1);
      expect(activated[0]).toMatchObject({
        id: invoice.paymentId,
        provider: "usdt",
        status: "approved",
        amount: 10.01,
        currency: "USDT",
        days: 30,
        paidAt: now,
        reviewedAt: now,
        operationId: "event-usdt-1",
        receiptUrl: `https://tonviewer.com/transaction/${TX_HASH}`,
        receiptKind: "url"
      });

      const row = getPaymentRow(db, invoice.paymentId)!;
      expect(row).toMatchObject({
        status: "approved",
        reviewed_by: "system:usdt",
        operation_id: "event-usdt-1",
        receipt_kind: "url",
        paid_at: now,
        reviewed_at: now,
        updated_at: now
      });
      expect(JSON.parse(row.raw_text!)).toEqual({
        provider: "usdt",
        network: "TON",
        eventId: "event-usdt-1",
        txHash: TX_HASH,
        lt: "123456",
        sender: OTHER_RAW,
        recipient: WALLET_RAW,
        amountMicro: microOf(10.01).toString(),
        jettonMaster: USDT_TON_MASTER_RAW,
        comment: invoice.memo,
        timestamp: Math.floor((NOW + 60_000) / 1000)
      });

      expect(getSubscriptionRecord(db, "202")).toMatchObject({
        startedAt: now,
        expiresAt: now + 30 * DAY_MS,
        lastPaymentId: invoice.paymentId
      });
      expect(getSubscriptionState(db, "202", now)).toMatchObject({ plan: "paid", active: true });
      expect(getPendingUsdtInvoice(db, "202")).toBeNull();

      // Повторная обработка того же события не продлевает подписку.
      expect(applyUsdtTransfers(db, [transfer, transfer], { now: now + 5000 })).toEqual([]);
      expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(now + 30 * DAY_MS);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt' AND status = 'approved'").get()
      ).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("наш memo привязывается только к точному счёту; обычный комментарий — к единственной подходящей сумме", () => {
    const db = makeDb();
    try {
      const a = mustCreate(db, "202", NOW);
      const b = mustCreate(db, "303", NOW + 1000);
      const now = NOW + 300_000;

      // Неизвестный/устаревший memo не даёт списать платёж по сумме.
      expect(
        applyUsdtTransfers(db, [transferFor(a, { eventId: "e1", comment: "sw24-usdt-deadbeefdeadbeef" })], { now })
      ).toEqual([]);
      // Точный memo, но сумма не совпадает (даже на 1 микроUSDT).
      const offByOne = transferFor(a, { eventId: "e2" });
      offByOne.amountMicro = microOf(a.amount) - 1n;
      offByOne.amountRaw = offByOne.amountMicro.toString();
      expect(applyUsdtTransfers(db, [offByOne], { now })).toEqual([]);
      // Чужой memo с суммой другого счёта не подходит.
      expect(
        applyUsdtTransfers(db, [transferFor(a, { eventId: "e3", comment: b.memo, amountMicro: microOf(a.amount) })], { now })
      ).toEqual([]);
      expect(getPaymentRow(db, a.paymentId)?.status).toBe("pending");
      expect(getPaymentRow(db, b.paymentId)?.status).toBe("pending");

      // Обычный комментарий (не sw24-usdt-) при точной уникальной сумме активирует счёт.
      const viaPlainComment = applyUsdtTransfers(
        db,
        [transferFor(a, { eventId: "e4", comment: "спасибо" })],
        { now }
      );
      expect(viaPlainComment.map((p) => p.id)).toEqual([a.paymentId]);
      expect(getPaymentRow(db, b.paymentId)?.status).toBe("pending");

      // Пустой комментарий тоже матчится по точной сумме второго счёта.
      const viaEmpty = applyUsdtTransfers(db, [transferFor(b, { eventId: "e5", comment: null })], { now });
      expect(viaEmpty.map((p) => p.id)).toEqual([b.paymentId]);
      expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(now + 30 * DAY_MS);
      expect(getSubscriptionRecord(db, "303")?.expiresAt).toBe(now + 30 * DAY_MS);
      expect(getPaymentRow(db, a.paymentId)?.raw_text).toContain('"comment":"спасибо"');
    } finally {
      db.close();
    }
  });

  it("не матчит обычный комментарий при неоднозначной сумме, а точный memo — матчит", () => {
    const db = makeDb();
    try {
      const a = mustCreate(db, "202", NOW);
      const b = mustCreate(db, "303", NOW + 1000);
      // Искусственно уравниваем суммы: без memo выбрать счёт нельзя.
      db.prepare("UPDATE payments SET amount = ? WHERE id = ?").run(a.amount, b.paymentId);

      const now = NOW + 100_000;
      const ambiguous = transferFor(a, { eventId: "amb-1", comment: "без memo" });
      expect(applyUsdtTransfers(db, [ambiguous], { now })).toEqual([]);
      expect(getPaymentRow(db, a.paymentId)?.status).toBe("pending");
      expect(getPaymentRow(db, b.paymentId)?.status).toBe("pending");

      // Комментарий-memo снимает неоднозначность.
      const exactA = applyUsdtTransfers(db, [transferFor(a, { eventId: "amb-2", comment: a.memo })], { now });
      expect(exactA.map((p) => p.id)).toEqual([a.paymentId]);
      // Теперь b — единственный pending с такой суммой, и обычный комментарий срабатывает.
      const bMicro = microOf(a.amount);
      const exactB = applyUsdtTransfers(
        db,
        [transferFor(b, { eventId: "amb-3", comment: "ok", amountMicro: bMicro, amountRaw: bMicro.toString() })],
        { now }
      );
      expect(exactB.map((p) => p.id)).toEqual([b.paymentId]);
    } finally {
      db.close();
    }
  });

  it("отклоняет чужие реквизиты, неверный jetton/decimals, старые и будущие переводы, а также забаненных", () => {
    const db = makeDb();
    try {
      const invoice = mustCreate(db, "202", NOW);
      const now = NOW + 600_000;
      const wrong: UsdtTonTransfer[] = [
        transferFor(invoice, { eventId: "w-recipient", recipientAddress: OTHER_RAW }),
        transferFor(invoice, { eventId: "w-jetton", jettonMaster: FAKE_JETTON_RAW }),
        transferFor(invoice, { eventId: "w-decimals", jettonDecimals: 9 }),
        transferFor(invoice, {
          eventId: "w-amount",
          amountMicro: microOf(invoice.amount) + 1n,
          amountRaw: (microOf(invoice.amount) + 1n).toString()
        }),
        transferFor(invoice, {
          eventId: "w-stale",
          comment: null,
          timestamp: Math.floor((NOW - 5 * 60_000 - 1000) / 1000)
        }),
        transferFor(invoice, {
          eventId: "w-future",
          comment: null,
          timestamp: Math.floor((now + 10 * 60_000 + 1000) / 1000)
        })
      ];
      expect(applyUsdtTransfers(db, wrong, { now })).toEqual([]);
      expect(getPaymentRow(db, invoice.paymentId)?.status).toBe("pending");
      expect(getSubscriptionRecord(db, "202")).toBeNull();

      // Допуск на 5 минут назад и 10 минут вперёд включительно.
      const boundaryStart = transferFor(invoice, {
        eventId: "ok-past-boundary",
        comment: null,
        timestamp: Math.floor((NOW - 5 * 60_000) / 1000)
      });
      const boundaryFutureInvoice = mustCreate(db, "303", NOW);
      const boundaryFuture = transferFor(boundaryFutureInvoice, {
        eventId: "ok-future-boundary",
        comment: null,
        timestamp: Math.floor(now / 1000) + 10 * 60
      });
      expect(applyUsdtTransfers(db, [boundaryStart, boundaryFuture], { now }).map((p) => p.id)).toEqual([
        invoice.paymentId,
        boundaryFutureInvoice.paymentId
      ]);

      // Забаненный профиль не активируется, даже если pending-строка успела сохраниться.
      const bannedInvoice = mustCreate(db, "404", NOW);
      banUser(db, "404", { reason: "Спам", now });
      db.prepare("UPDATE payments SET status = 'pending', note = NULL WHERE id = ?").run(bannedInvoice.paymentId);
      expect(applyUsdtTransfers(db, [transferFor(bannedInvoice, { eventId: "e-banned" })], { now })).toEqual([]);
      expect(getSubscriptionRecord(db, "404")).toBeNull();
      expect(getPaymentRow(db, bannedInvoice.paymentId)?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("обрабатывает пакет переводов в порядке времени и игнорирует уже занятый event_id", () => {
    const db = makeDb();
    try {
      const a = mustCreate(db, "202", NOW);
      const b = mustCreate(db, "303", NOW + 1000);
      const now = NOW + 300_000;
      const later = transferFor(b, { eventId: "evt-later", timestamp: Math.floor((NOW + 120_000) / 1000) });
      const earlier = transferFor(a, { eventId: "evt-earlier", timestamp: Math.floor((NOW + 60_000) / 1000) });
      const activated = applyUsdtTransfers(db, [later, earlier, later], { now });
      expect(activated.map((p) => p.id)).toEqual([a.paymentId, b.paymentId]);

      // Тот же event_id не может оплатить другой счёт.
      const c = mustCreate(db, "404", NOW + 2000);
      expect(
        applyUsdtTransfers(db, [transferFor(c, { eventId: "evt-earlier", comment: c.memo })], { now })
      ).toEqual([]);
      expect(getPaymentRow(db, c.paymentId)?.status).toBe("pending");
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE user_id IN ('202', '303')").get()
      ).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });
});

describe("USDT (TON): checkUsdtPayment и фоновый poll", () => {
  it("checkUsdtPayment: not_found без счёта, pending без перевода, paid с переводом через TON API", async () => {
    const db = makeDb();
    try {
      const fetchMock = vi.fn();
      const empty = await checkUsdtPayment(db, "202", {
        now: NOW,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(empty).toEqual({
        ok: true,
        status: "not_found",
        message: "Активного счёта USDT нет — создайте новый счёт.",
        payment: null,
        invoice: null,
        expiresAt: null
      });
      expect(fetchMock).not.toHaveBeenCalled();

      const invoice = mustCreate(db, "202", NOW);

      // 1) Перевод ещё не найден: запрос уходит в TON API с ключом и корректным URL.
      fetchMock.mockResolvedValueOnce(jsonResponse({ events: [] }));
      const pending = await checkUsdtPayment(db, "202", {
        now: NOW + 60_000,
        fetchImpl: fetchMock as unknown as typeof fetch,
        apiKey: "ton-api-key"
      });
      expect(pending).toMatchObject({
        ok: true,
        status: "pending",
        payment: { id: invoice.paymentId, status: "pending", provider: "usdt", amount: 10.01, currency: "USDT" },
        invoice,
        expiresAt: null
      });
      expect(pending.message).toContain("Перевод USDT пока не найден");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`https://tonapi.io/v2/accounts/${encodeURIComponent(WALLET)}/events?limit=10`);
      expect(init).toMatchObject({
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer ton-api-key"
        }
      });
      expect(init.signal).toBeInstanceOf(AbortSignal);

      // 2) В ответе TON API пришёл подходящий JettonTransfer — подписка активируется сразу.
      const paidAt = NOW + 120_000;
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          events: [
            tonApiEvent(invoice, {
              eventId: "ton-evt-1",
              txHash: "hash-1",
              amountMicro: microOf(invoice.amount).toString(),
              comment: invoice.memo
            })
          ]
        })
      );
      const paid = await checkUsdtPayment(db, "202", {
        now: paidAt,
        fetchImpl: fetchMock as unknown as typeof fetch,
        apiKey: "ton-api-key"
      });
      expect(paid).toMatchObject({
        ok: true,
        status: "paid",
        message: "✅ Оплата USDT получена — подписка продлена.",
        payment: {
          id: invoice.paymentId,
          status: "approved",
          provider: "usdt",
          amount: 10.01,
          currency: "USDT",
          operationId: "ton-evt-1",
          receiptUrl: "https://tonviewer.com/transaction/hash-1",
          receiptKind: "url"
        },
        invoice,
        expiresAt: paidAt + 30 * DAY_MS
      });
      expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(paidAt + 30 * DAY_MS);

      // 3) Повторная проверка уже одобренного счёта не обращается к сети.
      const callsBefore = fetchMock.mock.calls.length;
      const paidAgain = await checkUsdtPayment(db, "202", {
        now: paidAt + 1000,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(paidAgain).toMatchObject({ status: "paid", payment: { id: invoice.paymentId, status: "approved" } });
      expect(fetchMock.mock.calls.length).toBe(callsBefore);

      // 4) Явный paymentId: свой одобренный возвращается без сети, чужой/некорректный — not_found.
      const byId = await checkUsdtPayment(db, "202", {
        now: paidAt + 2000,
        paymentId: invoice.paymentId,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(byId.status).toBe("paid");
      expect(fetchMock.mock.calls.length).toBe(callsBefore);

      for (const badId of [0, -1, 1.5, 999999]) {
        const notFound = await checkUsdtPayment(db, "303", {
          now: paidAt + 3000,
          paymentId: badId,
          fetchImpl: fetchMock as unknown as typeof fetch
        });
        expect(notFound).toMatchObject({
          status: "not_found",
          message: "Счёт USDT не найден.",
          payment: null,
          invoice: null
        });
      }
      const foreign = await checkUsdtPayment(db, "303", {
        now: paidAt + 3000,
        paymentId: invoice.paymentId,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(foreign.message).toBe("Счёт USDT не найден.");
      expect(fetchMock.mock.calls.length).toBe(callsBefore);
    } finally {
      db.close();
    }
  });

  it("checkUsdtPayment: отменённый и отклонённый счёт, проверка по paymentId и отсутствие ключа TON API", async () => {
    const db = makeDb();
    try {
      const cancelledInv = mustCreate(db, "202", NOW);
      db.prepare("UPDATE payments SET status = 'cancelled' WHERE id = ?").run(cancelledInv.paymentId);
      const fetchMock = vi.fn();
      const cancelled = await checkUsdtPayment(db, "202", {
        now: NOW + 1000,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(cancelled).toMatchObject({
        status: "not_found",
        message: "Счёт USDT отменён — создайте новый счёт.",
        payment: { id: cancelledInv.paymentId, status: "cancelled" },
        invoice: null
      });
      expect(fetchMock).not.toHaveBeenCalled();

      const rejectedInv = mustCreate(db, "202", NOW + 2000);
      db.prepare("UPDATE payments SET status = 'rejected' WHERE id = ?").run(rejectedInv.paymentId);
      const rejected = await checkUsdtPayment(db, "202", {
        now: NOW + 3000,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(rejected).toMatchObject({
        status: "not_found",
        message: "Счёт USDT отклонён — создайте новый счёт.",
        payment: { id: rejectedInv.paymentId, status: "rejected" },
        invoice: null
      });

      // Проверка конкретного pending-счёта по paymentId без ключа: Authorization не отправляется.
      const pendingInv = mustCreate(db, "303", NOW + 4000);
      fetchMock.mockResolvedValueOnce(jsonResponse({ events: [] }));
      const byId = await checkUsdtPayment(db, "303", {
        now: NOW + 5000,
        paymentId: pendingInv.paymentId,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(byId).toMatchObject({
        status: "pending",
        invoice: pendingInv,
        payment: { id: pendingInv.paymentId, status: "pending" }
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
      expect((init.headers as Record<string, string>).Accept).toBe("application/json");

      // paymentId чужого pending-счёта не даёт его проверить.
      const foreignPending = await checkUsdtPayment(db, "202", {
        now: NOW + 6000,
        paymentId: pendingInv.paymentId,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(foreignPending).toMatchObject({
        status: "not_found",
        message: "Счёт USDT не найден.",
        payment: null,
        invoice: null
      });

      // paymentId отменённого счёта сообщает об отмене.
      const cancelledById = await checkUsdtPayment(db, "202", {
        now: NOW + 7000,
        paymentId: cancelledInv.paymentId,
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(cancelledById.message).toBe("Счёт USDT отменён — создайте новый счёт.");
    } finally {
      db.close();
    }
  });

  it("checkUsdtPayment и pollPendingUsdtPayments пробрасывают сетевые ошибки TON API как UsdtTonApiError", async () => {
    const db = makeDb();
    try {
      const invoice = mustCreate(db, "202", NOW);
      const rejecting = vi.fn().mockRejectedValue(new Error("socket down"));
      await expect(
        checkUsdtPayment(db, "202", {
          now: NOW + 1000,
          fetchImpl: rejecting as unknown as typeof fetch
        })
      ).rejects.toMatchObject({
        name: "UsdtTonApiError",
        message: "Не удалось проверить оплату в сети TON: socket down"
      });
      expect(getPaymentRow(db, invoice.paymentId)?.status).toBe("pending");

      const httpError = vi.fn().mockResolvedValue(new Response("bad gateway", { status: 502 }));
      await expect(
        checkUsdtPayment(db, "202", {
          now: NOW + 2000,
          fetchImpl: httpError as unknown as typeof fetch
        })
      ).rejects.toThrow(new UsdtTonApiError("TON API ответил HTTP 502"));
      expect(getPaymentRow(db, invoice.paymentId)?.status).toBe("pending");

      await expect(
        pollPendingUsdtPayments(db, {
          now: NOW + 3000,
          fetchImpl: rejecting as unknown as typeof fetch
        })
      ).rejects.toBeInstanceOf(UsdtTonApiError);

      // После ошибки счёт всё ещё можно оплатить: следующий poll активирует подписку.
      const goodFetch = vi.fn().mockResolvedValue(
        jsonResponse({ events: [tonApiEvent(invoice, { eventId: "evt-recovered" })] })
      );
      const activated = await pollPendingUsdtPayments(db, {
        now: NOW + 4000,
        fetchImpl: goodFetch as unknown as typeof fetch
      });
      expect(activated.map((p) => p.id)).toEqual([invoice.paymentId]);
      expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(NOW + 4000 + 30 * DAY_MS);
    } finally {
      db.close();
    }
  });

  it("pollPendingUsdtPayments не ходит в сеть без pending-счетов и возвращает активированные платежи", async () => {
    const db = makeDb();
    try {
      const fetchMock = vi.fn();
      expect(
        await pollPendingUsdtPayments(db, { now: NOW, fetchImpl: fetchMock as unknown as typeof fetch })
      ).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();

      const invoice = mustCreate(db, "202", NOW);
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          events: [tonApiEvent(invoice, { eventId: "poll-evt-1", txHash: "poll-hash" })]
        })
      );
      const at = NOW + 90_000;
      const activated = await pollPendingUsdtPayments(db, {
        now: at,
        fetchImpl: fetchMock as unknown as typeof fetch,
        apiKey: "poll-key"
      });
      expect(activated).toHaveLength(1);
      expect(activated[0]).toMatchObject({
        id: invoice.paymentId,
        provider: "usdt",
        status: "approved",
        operationId: "poll-evt-1",
        receiptUrl: "https://tonviewer.com/transaction/poll-hash"
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toContain(encodeURIComponent(WALLET));
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer poll-key");
      expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(at + 30 * DAY_MS);

      // Повторный poll без pending уже не обращается к TON API.
      expect(
        await pollPendingUsdtPayments(db, { now: at + 10_000, fetchImpl: fetchMock as unknown as typeof fetch })
      ).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getSubscriptionRecord(db, "202")?.expiresAt).toBe(at + 30 * DAY_MS);
    } finally {
      db.close();
    }
  });
});
