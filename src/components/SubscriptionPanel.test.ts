import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TARIFF_SETTINGS,
  type PaymentDTO,
  type SubscriptionInfoDTO,
  type TariffSettings
} from "../../shared/subscription";
import { TELEGRAM_OFFICIAL_BOT_USERNAME } from "../../shared/telegram";
import {
  SubscriptionPanel,
  buildKaspiReceiptInput,
  receiptKindForFile,
  type PickedReceiptFile
} from "./SubscriptionPanel";

const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;

const polling = vi.hoisted(() => ({
  index: 0,
  results: [] as unknown[],
  empty: () => ({
    data: null,
    error: null,
    lastSuccessAt: null,
    loading: true,
    refresh: () => undefined,
    setData: () => undefined
  })
}));

vi.mock("../lib/usePolling", () => ({
  usePolling: vi.fn(() => polling.results[polling.index++] ?? polling.empty())
}));

vi.mock("../lib/telegram", () => ({
  openExternalUrl: vi.fn()
}));

function poll(data: unknown, overrides: Record<string, unknown> = {}) {
  return {
    data,
    error: null,
    lastSuccessAt: data == null ? null : NOW,
    loading: data == null,
    refresh: () => undefined,
    setData: () => undefined,
    ...overrides
  };
}

function tariff(overrides: Partial<TariffSettings> = {}): TariffSettings {
  return {
    ...DEFAULT_TARIFF_SETTINGS,
    kaspiPhone: "+7 700 123 45 67",
    ...overrides
  };
}

function freeInfo(overrides: Partial<SubscriptionInfoDTO> = {}): SubscriptionInfoDTO {
  return {
    plan: "free",
    active: false,
    banned: false,
    banReason: null,
    startedAt: null,
    expiresAt: null,
    remainingMs: 0,
    daysLeft: 0,
    price: { stars: 600, kzt: 4500, usdt: 10, durationDays: 30 },
    tariff: tariff(),
    limits: { maxActiveWatchlists: 1, activeWatchlists: 1, totalWatchlists: 3 },
    features: {
      unlimitedWatchlists: false,
      sync: false,
      telegramNotifications: false,
      digest: false,
      fastMode: false
    },
    isAdmin: false,
    usdtInvoice: null,
    ...overrides
  };
}

function paidInfo(overrides: Partial<SubscriptionInfoDTO> = {}): SubscriptionInfoDTO {
  return freeInfo({
    plan: "paid",
    active: true,
    startedAt: NOW - 15 * DAY,
    expiresAt: NOW + 15 * DAY,
    remainingMs: 15 * DAY,
    daysLeft: 15,
    limits: { maxActiveWatchlists: null, activeWatchlists: 4, totalWatchlists: 5 },
    features: {
      unlimitedWatchlists: true,
      sync: true,
      telegramNotifications: true,
      digest: true,
      fastMode: true
    },
    ...overrides
  });
}

function payment(overrides: Partial<PaymentDTO> = {}): PaymentDTO {
  return {
    id: 7,
    provider: "stars",
    status: "approved",
    amount: 600,
    currency: "XTR",
    days: 30,
    createdAt: NOW - 2 * DAY,
    updatedAt: NOW - 2 * DAY,
    paidAt: NOW - 2 * DAY,
    reviewedAt: NOW - 2 * DAY,
    note: null,
    operationId: null,
    receiptUrl: null,
    receiptKind: null,
    riskFlags: [],
    ...overrides
  };
}

function renderPanel(infoResult: unknown, paymentsResult: unknown = poll({ items: [] })): string {
  polling.index = 0;
  polling.results = [infoResult, paymentsResult];
  return renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: ["/console/settings"] }, createElement(SubscriptionPanel))
  ).replace(/\u00a0/g, " ");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SubscriptionPanel: бесплатный и платный тариф", () => {
  it("показывает бесплатный тариф, крупную цену Stars, шаги оплаты и выключенные функции без USDT/Kaspi", () => {
    const html = renderPanel(poll(freeInfo()));
    expect(html).toContain("Подписка SWEEP (24)");
    expect(html).toContain("БЕСПЛАТНЫЙ ТАРИФ");
    expect(html).toContain("Бесплатный · активен только 1 поиск");
    expect(html).toContain("подписка не активна");
    expect(html).toContain("1 из 1 · всего 3");
    expect(html).toContain("TELEGRAM STARS · РАЗОВЫЙ ПЛАТЁЖ");
    expect(html).toContain("subhero__amount");
    expect(html).toContain('class="subhero"');
    expect(html).toContain("subhero__stage");
    expect(html).toContain("subhero__signal");
    expect(html).toContain("suborbit__core");
    expect(html).toContain("suborbit__orbit--a");
    expect(html).toContain("suborbit__orbit--b");
    expect(html).toContain("subhero__burst");
    expect(html).toContain("subchip__dot");
    expect(html).toContain("subprogress--idle");
    expect(html).toContain("subcta__star");
    expect(html).toContain("subcta__arrow");
    expect(html).not.toContain("subhero--celebrate");
    expect(html).not.toContain("subcelebrate");
    expect(html).toContain(">600<");
    expect(html).toContain("за 30 дн.");
    expect(html).toContain("без автопродления");
    expect(html).toContain("только вручную · автопродления нет");
    expect(html).toContain("На бесплатном тарифе работает локальный пульт и лента");
    expect(html).toContain("Безлимит активных поисков");
    expect(html).toContain("Синхронизация ПК ↔ сервер");
    expect(html).toContain("Telegram-уведомления");
    expect(html).toContain("Дайджест");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("выкл");
    expect(html).not.toContain(">вкл<");
    expect(html).toContain(`@${TELEGRAM_OFFICIAL_BOT_USERNAME}`);
    expect(html).toContain("ОПЛАТИТЬ 600 ⭐ В TELEGRAM");
    expect(html).toContain("Нажмите кнопку — бот пришлёт счёт");
    expect(html).toContain("Подтвердите 600 ⭐ в окне Telegram");
    expect(html).toContain("Нужно пополнить Stars?");
    expect(html).toContain("Платежей Stars пока нет.");
    expect(html).not.toContain("sub-kaspi-text");
    expect(html).not.toContain("sub-kaspi-url");
    expect(html).not.toContain("sub-kaspi-file");
    expect(html).not.toContain("ОТПРАВИТЬ ЧЕК KASPI");
    expect(html).not.toContain("USDT");
    expect(html).not.toContain("Kaspi");
    expect(html).not.toContain("₸");
    expect(html).not.toContain("4 500");
    expect(html).not.toContain("10 USDT");
    expect(html).not.toContain("СОЗДАТЬ СЧЁТ USDT");
    expect(html).not.toContain("subcard--usdt");
    expect(html).not.toContain('href="/admin"');
    expect(html).not.toContain("ОТКРЫТЬ АДМИН-ПАНЕЛЬ");
  });

  it("показывает активный платный тариф, остаток периода, историю Stars и ссылку в админку владельцу", () => {
    const info = paidInfo({ isAdmin: true });
    const items = [
      payment({ id: 9, provider: "kaspi", status: "pending", amount: 4500, currency: "KZT", paidAt: null, days: 30, operationId: "OP-12345", note: "Ждёт сверки", riskFlags: ["manual_review"] }),
      payment({ id: 10, provider: "usdt", status: "approved", amount: 10.01, currency: "USDT", days: 30, operationId: "evt-1" }),
      payment({ id: 8, provider: "stars", status: "approved", amount: 600, currency: "XTR", days: 30 })
    ];
    const html = renderPanel(poll(info), poll({ items }));
    expect(html).toContain("ПЛАТНЫЙ ТАРИФ");
    expect(html).toContain("Платный · безлимит поисков и все функции");
    expect(html).toContain("4 из ∞ · всего 5");
    expect(html).toContain("осталось 15 дн.");
    expect(html).toContain("действует до");
    expect(html).toContain("Платный тариф активен: безлимит активных поисков");
    expect(html).toContain("ПРОДЛИТЬ НА 30 ДН. · 600 ⭐");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain("осталось 50% периода");
    expect(html).toContain(">вкл<");
    expect(html).not.toContain(">выкл<");
    expect(html).toMatch(/class="subchip subchip--paid"/);
    expect(html).toContain('class="subhero subhero--paid"');
    expect(html).not.toContain("subprogress--idle");
    expect(html).not.toContain("subhero--celebrate");
    expect(html).not.toContain("subcelebrate");
    expect(html).toContain("suborbit__core");
    expect(html).toContain('href="/admin"');
    expect(html).toContain("ОТКРЫТЬ АДМИН-ПАНЕЛЬ");

    expect(html).toContain("Telegram Stars · 600 ⭐ · 30 дн.");
    expect(html).toContain("Одобрен");
    expect(html).toContain("№8");
    expect(html).not.toContain("Kaspi ·");
    expect(html).not.toContain("USDT (TON)");
    expect(html).not.toContain("операция OP-12345");
    expect(html).not.toContain("операция evt-1");
    expect(html).not.toContain("№9");
    expect(html).not.toContain("№10");
  });

  it("не показывает USDT и Kaspi, даже если сервер вернул старый pending-счёт USDT", () => {
    const html = renderPanel(
      poll(
        freeInfo({
          usdtInvoice: {
            paymentId: 41,
            amount: 10.01,
            currency: "USDT",
            days: 30,
            address: "UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5",
            memo: "sw24-usdt-abc123",
            createdAt: NOW - 60_000
          }
        })
      )
    );
    expect(html).not.toContain("10.01 USDT");
    expect(html).not.toContain("UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5");
    expect(html).not.toContain("sw24-usdt-abc123");
    expect(html).not.toContain("ПРОВЕРИТЬ ОПЛАТУ");
    expect(html).not.toContain("НОВЫЙ СЧЁТ");
    expect(html).not.toContain("СОЗДАТЬ СЧЁТ USDT");
    expect(html).not.toContain("Kaspi");
    expect(html).toContain("ОПЛАТИТЬ 600 ⭐ В TELEGRAM");
  });

  it("показывает бан и истёкший срок отдельно от активного тарифа", () => {
    const html = renderPanel(
      poll(
        freeInfo({
          banned: true,
          banReason: "Нарушение правил",
          expiresAt: NOW - DAY,
          startedAt: NOW - 31 * DAY
        })
      )
    );
    expect(html).toContain("Доступ к платным функциям ограничен: Нарушение правил.");
    expect(html).toContain("Причина — в админ-панели или у владельца бота @sweep24_kz_bot.");
    expect(html).toContain("истёк");
    expect(html).toContain("Подписка истекла");
    expect(html).toContain("БЕСПЛАТНЫЙ ТАРИФ");
  });
});

describe("SubscriptionPanel: загрузка, ошибка и история платежей", () => {
  it("показывает загрузку подписки без цены и упоминания бота", () => {
    const html = renderPanel(poll(null, { loading: true }), poll(null, { loading: true }));
    expect(html).toContain("ЗАГРУЗКА ПОДПИСКИ…");
    expect(html).not.toContain("ОПЛАТИТЬ 600 ⭐ В TELEGRAM");
    expect(html).not.toContain("@sweep24_kz_bot");
    expect(html).not.toContain("sub-kaspi-text");
  });

  it("показывает ошибку загрузки подписки с кнопкой повтора", () => {
    const html = renderPanel(poll(null, { loading: false, error: "API недоступен" }));
    expect(html).toContain("ПОДПИСКА НЕДОСТУПНА");
    expect(html).toContain("API недоступен");
    expect(html).toContain("ПОВТОРИТЬ");
  });

  it("показывает загрузку, ошибку и пустую историю платежей", () => {
    const loading = renderPanel(poll(freeInfo()), poll(null, { loading: true }));
    expect(loading).toContain("Загружаем историю платежей…");

    const failed = renderPanel(poll(freeInfo()), poll(null, { loading: false, error: "История недоступна" }));
    expect(failed).toContain("История недоступна");

    const empty = renderPanel(poll(freeInfo()), poll({ items: [] }));
    expect(empty).toContain("Платежей Stars пока нет.");
  });
});

describe("Kaspi-чек: подготовка запроса из формы", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);

  function file(overrides: Partial<PickedReceiptFile> = {}): PickedReceiptFile {
    return {
      name: "receipt.png",
      type: "image/png",
      size: bytes.byteLength,
      lastModified: 1_700_000_000_000,
      arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
      ...overrides
    };
  }

  it("определяет вид чека по MIME-типу файла", () => {
    expect(receiptKindForFile({ name: "a.png", type: "image/png" })).toBe("photo");
    expect(receiptKindForFile({ name: "a.jpg", type: "IMAGE/JPEG" })).toBe("photo");
    expect(receiptKindForFile({ name: "a.pdf", type: "application/pdf" })).toBe("document");
    expect(receiptKindForFile({ name: "a.bin", type: "" })).toBe("document");
  });

  it("отклоняет пустую форму", async () => {
    const res = await buildKaspiReceiptInput({ text: "  ", url: "\n", file: null });
    expect(res).toEqual({ ok: false, error: "Пришлите текст, ссылку или файл чека Kaspi." });
  });

  it("собирает текст чека, ссылку и пару текст+ссылка", async () => {
    const text = await buildKaspiReceiptInput({ text: "  Чек №123, сумма 4500 ₸  ", url: "", file: null });
    expect(text).toEqual({
      ok: true,
      input: { kind: "text", text: "Чек №123, сумма 4500 ₸" }
    });

    const url = await buildKaspiReceiptInput({ text: "", url: " https://kaspi.kz/receipt/abc ", file: null });
    expect(url).toEqual({
      ok: true,
      input: { kind: "url", url: "https://kaspi.kz/receipt/abc" }
    });

    const textUrl = await buildKaspiReceiptInput({ text: "https://kaspi.kz/receipt/abc", url: "", file: null });
    expect(textUrl).toEqual({
      ok: true,
      input: { kind: "url", text: "https://kaspi.kz/receipt/abc" }
    });

    const both = await buildKaspiReceiptInput({
      text: "Номер операции 123",
      url: "https://kaspi.kz/receipt/abc",
      file: null
    });
    expect(both).toEqual({
      ok: true,
      input: { kind: "text", text: "Номер операции 123", url: "https://kaspi.kz/receipt/abc" }
    });
  });

  it("передаёт файл без загрузки: вид, имя, MIME, SHA-256 и manual=true", async () => {
    const expected = createHash("sha256").update(bytes).digest("hex");
    const res = await buildKaspiReceiptInput({ text: "  чек ", url: " https://kaspi.kz/r/1 ", file: file() });
    expect(res).toEqual({
      ok: true,
      input: {
        kind: "photo",
        fileName: "receipt.png",
        mimeType: "image/png",
        fingerprint: expected,
        manual: true,
        text: "чек",
        url: "https://kaspi.kz/r/1"
      }
    });
  });

  it("для PDF без MIME подставляет application/pdf и не добавляет пустые text/url", async () => {
    const res = await buildKaspiReceiptInput({
      text: "",
      url: "",
      file: file({ name: "receipt.pdf", type: "" })
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.input.kind).toBe("document");
      expect(res.input.mimeType).toBe("application/pdf");
      expect(res.input.manual).toBe(true);
      expect("text" in res.input).toBe(false);
      expect("url" in res.input).toBe(false);
    }
  });

  it("без WebCrypto использует резервный отпечаток по метаданным файла", async () => {
    vi.stubGlobal("crypto", {});
    const res = await buildKaspiReceiptInput({
      text: "",
      url: "",
      file: file({ name: "receipt.pdf", type: "application/pdf", size: 4096, lastModified: 12345 })
    });
    expect(res).toEqual({
      ok: true,
      input: {
        kind: "document",
        fileName: "receipt.pdf",
        mimeType: "application/pdf",
        fingerprint: "local:receipt.pdf:4096:12345",
        manual: true
      }
    });
  });
});
