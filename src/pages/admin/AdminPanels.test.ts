import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TARIFF_SETTINGS,
  type AdminPaymentDTO,
  type AdminSettingsDTO,
  type AdminStatsDTO,
  type AdminUserDTO,
  type AdminUserSubscriptionDTO,
  type TariffSettings
} from "../../../shared/subscription";
import { api } from "../../lib/api";
import { usePolling } from "../../lib/usePolling";
import { AdminOverview } from "./AdminOverview";
import { AdminPayments } from "./AdminPayments";
import { AdminSettings } from "./AdminSettings";
import { AdminUsers } from "./AdminUsers";
import {
  AdminError,
  AdminLoading,
  AdminPager,
  NoticeBanner,
  formatPaymentAmount,
  paymentProviderLabel
} from "./shared";

const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;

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

vi.mock("../../lib/usePolling", () => ({
  usePolling: vi.fn(() => polling.results[polling.index++] ?? polling.empty())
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

function render(Component: ComponentType, results: unknown[]): string {
  polling.index = 0;
  polling.results = results;
  return renderToStaticMarkup(createElement(Component)).replace(/\u00a0/g, " ");
}

/** Текст без тегов и атрибутов — для проверки видимых подписей. */
function visible(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function articles(html: string): string[] {
  return html.split("<article").slice(1);
}

function tariff(overrides: Partial<TariffSettings> = {}): TariffSettings {
  return { ...DEFAULT_TARIFF_SETTINGS, ...overrides };
}

function stats(overrides: Partial<AdminStatsDTO> = {}): AdminStatsDTO {
  return {
    now: NOW,
    registrations: 12345,
    activeSubscriptions: 42,
    expiredSubscriptions: 7,
    bannedUsers: 2,
    renewals: 5,
    approvedPayments: 60,
    pendingPayments: 4,
    rejectedPayments: 3,
    starsPayments: 30,
    kaspiPayments: 20,
    usdtPayments: 5,
    adminPayments: 10,
    revenueStars: 18000,
    revenueKzt: 90000,
    revenueUsdt: 50.01,
    conversionPct: 25,
    paidConversionPct: 16.7,
    watchlistsActive: 55,
    watchlistsTotal: 80,
    remindersSent: 9,
    ...overrides
  };
}

function sub(overrides: Partial<AdminUserSubscriptionDTO> = {}): AdminUserSubscriptionDTO {
  return {
    plan: "free",
    active: false,
    banned: false,
    banReason: null,
    bannedAt: null,
    startedAt: null,
    expiresAt: null,
    activeWatchlists: 1,
    totalWatchlists: 3,
    ...overrides
  };
}

function user(
  overrides: Partial<AdminUserDTO> = {},
  subOverrides: Partial<AdminUserSubscriptionDTO> = {}
): AdminUserDTO {
  return {
    userId: "1001",
    telegramUserId: "1001",
    username: null,
    firstName: null,
    chatId: "1001",
    createdAt: NOW - 10 * DAY,
    lastSeenAt: NOW - HOUR,
    subscription: sub(subOverrides),
    paymentsCount: 0,
    pendingPaymentsCount: 0,
    approvedPaymentsCount: 0,
    lastPaymentAt: null,
    ...overrides
  };
}

function payment(overrides: Partial<AdminPaymentDTO> = {}): AdminPaymentDTO {
  return {
    id: 1,
    provider: "stars",
    status: "pending",
    amount: 600,
    currency: "XTR",
    days: 30,
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW - HOUR,
    paidAt: null,
    reviewedAt: null,
    note: null,
    operationId: null,
    receiptUrl: null,
    receiptKind: null,
    riskFlags: [],
    userId: "1001",
    telegramUserId: "1001",
    username: null,
    firstName: null,
    rawText: null,
    fileName: null,
    mimeType: null,
    fileId: null,
    publicPageStatus: null,
    reviewedBy: null,
    telegramPaymentChargeId: null,
    receiptDate: null,
    ...overrides
  };
}

function settings(tariffOverrides: Partial<TariffSettings> = {}, updatedAt: number | null = null): AdminSettingsDTO {
  return { tariff: tariff(tariffOverrides), updatedAt };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("AdminOverview", () => {
  it("показывает загрузку статистики", () => {
    const html = render(AdminOverview, [poll(null, { loading: true })]);
    expect(html).toContain("ЗАГРУЗКА СТАТИСТИКИ…");
    expect(html).toContain('id="admin-overview-title"');
    expect(html).not.toContain("Регистрации");
  });

  it("показывает ошибку статистики с кнопкой повтора", () => {
    const html = render(AdminOverview, [poll(null, { loading: false, error: "Stats down" })]);
    expect(html).toContain("СТАТИСТИКА НЕДОСТУПНА");
    expect(html).toContain("Stats down");
    expect(html).toContain("ПОВТОРИТЬ");
  });

  it("рисует ключевые показатели, выручку, конверсию и состояние пульта", () => {
    const html = render(AdminOverview, [poll(stats())]);
    const text = visible(html);
    expect(text).toContain("ДАННЫЕ НА ");
    expect(text).toContain("АВТООБНОВЛЕНИЕ КАЖДЫЕ 10 С");
    expect(text).toContain("Регистрации 12 345");
    expect(text).toContain("Активные подписки 42 истекло: 7");
    expect(text).toContain("Продления 5");
    expect(text).toContain("Конверсия 25% платная конверсия: 16.7%");
    expect(text).toContain("Telegram Stars 18 000 ⭐ одобрено платежей: 30");
    expect(text).toContain("Kaspi 90 000 ₸ одобрено платежей: 20");
    expect(text).toContain("USDT (TON) 50.01 USDT одобрено платежей: 5");
    expect(text).toContain("Ручные выдачи 10 без оплаты, provider=admin");
    expect(text).toMatch(/На проверке\s*4/);
    expect(text).toMatch(/Одобрено всего\s*60/);
    expect(text).toMatch(/Отклонено\s*3/);
    expect(text).toContain("Баны 2");
    expect(text).toContain("Активные поиски 55 всего поисков: 80");
    expect(text).toContain("Напоминания 9");
    expect(text).toContain("автопродления и триала нет");
    expect(html).toContain("admin-stat admin-stat--accent");
  });

  it("округляет целую конверсию без дробной части", () => {
    const text = visible(render(AdminOverview, [poll(stats({ conversionPct: 50, paidConversionPct: 0 }))]));
    expect(text).toContain("Конверсия 50% платная конверсия: 0%");
  });

  it("при ошибке обновления оставляет прежние цифры и показывает предупреждение", () => {
    const html = render(AdminOverview, [poll(stats(), { error: "Таймаут" })]);
    expect(html).toContain("Не удалось обновить статистику: Таймаут");
    expect(html).toContain("Регистрации");
    expect(visible(html)).toContain("12 345");
  });
});

describe("AdminUsers: загрузка, список и карточки", () => {
  it("сначала запрашивает настройки тарифа (30 с), затем пользователей (15 с) с пагинацией", () => {
    render(AdminUsers, [poll(settings()), poll({ items: [], total: 0, limit: 25, offset: 0 })]);
    const calls = vi.mocked(usePolling).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toBe(api.adminSettings);
    expect(calls[0][1]).toBe(30000);
    expect(calls[1][1]).toBe(15000);
    expect(calls[1][2]).toEqual(["", 0]);
  });

  it("показывает загрузку и ошибку списка пользователей", () => {
    const loading = render(AdminUsers, [poll(settings()), poll(null, { loading: true })]);
    expect(loading).toContain("ЗАГРУЗКА ПОЛЬЗОВАТЕЛЕЙ…");
    expect(loading).toContain('id="admin-users-title"');

    const failed = render(AdminUsers, [
      poll(settings()),
      poll(null, { loading: false, error: "DB locked" })
    ]);
    expect(failed).toContain("СПИСОК ПОЛЬЗОВАТЕЛЕЙ НЕДОСТУПЕН");
    expect(failed).toContain("DB locked");
    expect(failed).toContain("ПОВТОРИТЬ");
  });

  it("берёт количество дней по умолчанию из тарифа, а без настроек — 30", () => {
    const usersData = { items: [user()], total: 1, limit: 25, offset: 0 };
    const fromTariff = render(AdminUsers, [poll(settings({ durationDays: 45 })), poll(usersData)]);
    expect(fromTariff).toMatch(/id="admin-users-search"/);
    expect(fromTariff).toContain('value="45"');

    const fallback = render(AdminUsers, [poll(null, { loading: true }), poll(usersData)]);
    expect(fallback).toContain('value="30"');
    expect(fallback).not.toContain('value="45"');
  });

  it("показывает активного платного, истёкшего, забаненного и безымянного пользователей", () => {
    const items: AdminUserDTO[] = [
      user(
        {
          userId: "1001",
          telegramUserId: "1001",
          username: "ivan",
          firstName: "Иван",
          createdAt: NOW - 10 * DAY,
          lastSeenAt: NOW - HOUR,
          paymentsCount: 3,
          pendingPaymentsCount: 2,
          approvedPaymentsCount: 1,
          lastPaymentAt: NOW - 2 * DAY
        },
        {
          plan: "paid",
          active: true,
          startedAt: NOW - 5 * DAY,
          expiresAt: NOW + 25 * DAY,
          activeWatchlists: 4,
          totalWatchlists: 5
        }
      ),
      user(
        {
          userId: "default",
          telegramUserId: null,
          username: null,
          firstName: null,
          chatId: null,
          createdAt: null,
          lastSeenAt: null,
          paymentsCount: 2
        },
        {
          banned: true,
          banReason: "Поддельный чек",
          bannedAt: NOW - 3 * DAY,
          activeWatchlists: 0,
          totalWatchlists: 2
        }
      ),
      user(
        {
          userId: "2002",
          telegramUserId: "2002",
          username: "kaspi_user",
          firstName: null,
          paymentsCount: 1,
          approvedPaymentsCount: 1,
          lastPaymentAt: NOW - DAY
        },
        {
          plan: "paid",
          active: false,
          startedAt: NOW - 40 * DAY,
          expiresAt: NOW - DAY,
          activeWatchlists: 1,
          totalWatchlists: 4
        }
      ),
      user(
        {
          userId: "3003",
          telegramUserId: "3003",
          username: null,
          firstName: "Пётр",
          createdAt: NOW - 5 * DAY,
          lastSeenAt: NOW - 2 * HOUR
        },
        { totalWatchlists: 1 }
      )
    ];
    const html = render(AdminUsers, [
      poll(settings()),
      poll({ items, total: 4, limit: 25, offset: 0 })
    ]);
    expect(html).toContain("НАЙДЕНО ПРОФИЛЕЙ: 4");
    expect(html).toContain("ЛИМИТ 25 НА СТРАНИЦУ");
    expect(html).not.toContain("ПРОФИЛЬ «");
    expect(html).not.toContain("СБРОСИТЬ");

    const [active, banned, expired, named] = articles(html);
    expect(active).toBeDefined();
    expect(banned).toBeDefined();
    expect(expired).toBeDefined();
    expect(named).toBeDefined();

    // Активный платный: имя · @username, ожидающие платежи, продлить/забанить/отозвать
    const activeText = visible(active);
    expect(activeText).toContain("Иван · @ivan");
    expect(activeText).toContain("ID: 1001 · TELEGRAM: 1001");
    expect(activeText).toContain("ПЛАТНЫЙ АКТИВЕН");
    expect(activeText).toContain("ЖДЁТ ПЛАТЕЖЕЙ: 2");
    expect(activeText).toContain("до ");
    expect(activeText).toContain("активных 4 · всего 5");
    expect(activeText).toContain("всего 3 · ждут 2 · одобрено 1");
    expect(activeText).toContain("ПРОДЛИТЬ");
    expect(activeText).toContain("ЗАБАНИТЬ");
    expect(activeText).toContain("ОТОЗВАТЬ");
    expect(activeText).not.toContain("РАЗБАНИТЬ");
    expect(activeText).not.toContain("ЗАБАНЕН");
    expect(active).not.toContain("is-banned");
    expect(active).not.toContain("role=\"alert\"");

    // Забаненный владелец/ПК: предупреждение с причиной, только разбан
    const bannedText = visible(banned);
    expect(banned).toContain("admin-item is-banned");
    expect(bannedText).toContain("Владелец / локальный ПК");
    expect(bannedText).toContain("ID: default");
    expect(bannedText).toContain("БЕСПЛАТНЫЙ");
    expect(bannedText).toContain("ЗАБАНЕН");
    expect(bannedText).toContain("Бан: Поддельный чек · с ");
    expect(bannedText).toContain("не оформлялась");
    expect(bannedText).toContain("РАЗБАНИТЬ");
    expect(bannedText).not.toContain("ЗАБАНИТЬ");
    expect(bannedText).not.toContain("ОТОЗВАТЬ");
    expect(bannedText).not.toContain("ПРИЧИНА БАНА");

    // Истёкший платный: @username, срок истёк, отзыв доступен
    const expiredText = visible(expired);
    expect(expiredText).toContain("@kaspi_user");
    expect(expiredText).toContain("СРОК ИСТЁК");
    expect(expiredText).toContain("истёк ");
    expect(expiredText).toContain("ОТОЗВАТЬ");
    expect(expiredText).not.toContain("ПЛАТНЫЙ АКТИВЕН");
    expect(expired).not.toContain("is-banned");

    // Бесплатный без username: только имя, отзыва нет
    const namedText = visible(named);
    expect(namedText).toContain("Пётр");
    expect(namedText).toContain("БЕСПЛАТНЫЙ");
    expect(namedText).not.toContain("@Пётр");
    expect(namedText).toContain("ЗАБАНИТЬ");
    expect(namedText).not.toContain("ОТОЗВАТЬ");
    expect(namedText).not.toContain("ЖДЁТ ПЛАТЕЖЕЙ");
  });

  it("для пользователя без имени и username показывает «Пользователь ID» и пустые даты", () => {
    const html = render(AdminUsers, [
      poll(settings()),
      poll({
        items: [user({ userId: "555", telegramUserId: null, username: null, firstName: "  ", createdAt: null, lastSeenAt: null })],
        total: 1,
        limit: 25,
        offset: 0
      })
    ]);
    const text = visible(articleOrThrow(html));
    expect(text).toContain("Пользователь 555");
    expect(text).toContain("Последний платёж —");
    expect(text).toContain("Регистрация —");
    expect(text).toContain("Последняя активность —");
    expect(text).toContain("БЕСПЛАТНЫЙ");
  });

  it("бан без причины показывает «причина не указана» и дату не выводит", () => {
    const html = render(AdminUsers, [
      poll(settings()),
      poll({
        items: [user({}, { banned: true, banReason: null, bannedAt: null })],
        total: 1,
        limit: 25,
        offset: 0
      })
    ]);
    const text = visible(articleOrThrow(html));
    expect(text).toContain("Бан: причина не указана");
    expect(text).not.toContain("· с ");
  });

  it("показывает пустой результат и скрывает пагинацию", () => {
    const html = render(AdminUsers, [poll(settings()), poll({ items: [], total: 0, limit: 25, offset: 0 })]);
    expect(html).toContain("НАЙДЕНО ПРОФИЛЕЙ: 0");
    expect(html).toContain("Пользователи не найдены. Измените поисковый запрос или сбросьте фильтр.");
    expect(html).not.toContain("admin-pager");
    expect(html).not.toContain("<article");
  });

  it("показывает пагинацию и предупреждение об устаревшем списке", () => {
    const html = render(AdminUsers, [
      poll(settings()),
      poll({ items: [user()], total: 60, limit: 25, offset: 25 }, { error: "Таймаут" })
    ]);
    expect(html).toContain("Не удалось обновить список: Таймаут");
    expect(visible(html)).toContain("ПОКАЗАНО 26–50 ИЗ 60");
    expect(html).toContain("НАЙДЕНО ПРОФИЛЕЙ: 60");
  });
});

function articleOrThrow(html: string): string {
  const first = articles(html)[0];
  if (!first) throw new Error("Ожидалась хотя бы одна карточка <article>");
  return first;
}

describe("AdminPayments: фильтры, чеки и решения", () => {
  it("по умолчанию запрашивает платежи на проверке и показывает метку фильтра", () => {
    const html = render(AdminPayments, [poll({ items: [], total: 0, limit: 25, offset: 0 })]);
    const calls = vi.mocked(usePolling).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe(15000);
    expect(calls[0][2]).toEqual(["pending", "all", "", 0]);

    expect(html).toContain('id="admin-payments-title"');
    expect(html).toMatch(/<option value="pending" selected="">На проверке<\/option>/);
    expect(html).toMatch(/<option value="all" selected="">Все провайдеры<\/option>/);
    expect(html).toMatch(/<option value="usdt"[^>]*>USDT \(TON\)<\/option>/);
    expect(visible(html)).toContain("НАЙДЕНО ПЛАТЕЖЕЙ: 0 · СТАТУС: На проверке");
    expect(html).toContain("Платежей с такими фильтрами нет. Смените статус на «Все статусы» или сбросьте поиск.");
    // фильтры дефолтные — кнопки сброса нет
    expect(html).not.toContain("СБРОСИТЬ");
  });

  it("показывает загрузку и ошибку списка платежей", () => {
    const loading = render(AdminPayments, [poll(null, { loading: true })]);
    expect(loading).toContain("ЗАГРУЗКА ПЛАТЕЖЕЙ…");

    const failed = render(AdminPayments, [poll(null, { loading: false, error: "Payments down" })]);
    expect(failed).toContain("ПЛАТЕЖИ НЕДОСТУПНЫ");
    expect(failed).toContain("Payments down");
    expect(failed).toContain("ПОВТОРИТЬ");
  });

  it("рисует Kaspi-чек на проверке со ссылкой, флагами и кнопками решения, а одобренный Stars — без них", () => {
    const items: AdminPaymentDTO[] = [
      payment({
        id: 9,
        provider: "kaspi",
        status: "pending",
        amount: 4500,
        currency: "KZT",
        days: 30,
        createdAt: NOW - 3 * HOUR,
        updatedAt: NOW - HOUR,
        note: "Ждёт сверки",
        operationId: "OP-777",
        receiptUrl: "https://kaspi.kz/receipt/abc?x=1&y=2",
        receiptKind: "photo",
        riskFlags: ["manual_review", "amount_mismatch", "custom_flag"],
        userId: "1001",
        telegramUserId: "1001",
        username: "ivan",
        firstName: "Иван",
        rawText: "Чек: 4500 ₸",
        fileName: "chek.jpg",
        mimeType: "image/jpeg",
        fileId: "file-1",
        publicPageStatus: "verified",
        receiptDate: NOW - 5 * HOUR
      }),
      payment({
        id: 8,
        provider: "stars",
        status: "approved",
        amount: 600,
        currency: "XTR",
        days: 30,
        createdAt: NOW - 2 * DAY,
        updatedAt: NOW - DAY,
        paidAt: NOW - DAY,
        reviewedAt: NOW - DAY + 5000,
        reviewedBy: "system",
        userId: "default",
        telegramUserId: null,
        telegramPaymentChargeId: "chg_123"
      })
    ];
    const html = render(AdminPayments, [poll({ items, total: 2, limit: 25, offset: 0 })]);
    const text = visible(html);
    expect(text).toContain("НАЙДЕНО ПЛАТЕЖЕЙ: 2 · СТАТУС: На проверке");

    const [pending, approved] = articles(html);
    expect(pending).toBeDefined();
    expect(approved).toBeDefined();

    const pendingHtml = pending!;
    const pendingText = visible(pendingHtml);
    expect(pendingHtml).toContain("admin-item is-pending");
    expect(pendingText).toContain("ПЛАТЁЖ №9 · ");
    expect(pendingText).toContain("Kaspi · 4 500 ₸ · 30 дн.");
    expect(pendingText).toContain("1001 · Иван · @ivan");
    expect(pendingText).toContain("На проверке");
    expect(pendingHtml).toContain('class="pill pill--pending"');
    expect(pendingText).toContain("Номер операции OP-777");
    expect(pendingText).toContain("Тип чека Фото");
    expect(pendingText).toContain("Дата на чеке ");
    expect(pendingText).toContain("Публичная страница verified");
    expect(pendingText).toContain("Файл chek.jpg · image/jpeg");
    expect(pendingText).toContain("Telegram file_id file-1");
    expect(pendingText).toContain("Чек: 4500 ₸");
    expect(pendingText).toContain("Комментарий: Ждёт сверки");
    expect(pendingText).toContain("Ручная проверка (фото/PDF без OCR)");
    expect(pendingText).toContain("Сумма не совпадает с тарифом");
    expect(pendingText).toContain("custom_flag");
    expect(pendingHtml).toContain(
      'href="https://kaspi.kz/receipt/abc?x=1&amp;y=2" target="_blank" rel="noopener noreferrer"'
    );
    expect(pendingHtml).toContain("КОММЕНТАРИЙ К РЕШЕНИЮ");
    expect(pendingText).toContain("ОДОБРИТЬ И АКТИВИРОВАТЬ");
    expect(pendingText).toContain("ОТКЛОНИТЬ");

    const approvedHtml = approved!;
    const approvedText = visible(approvedHtml);
    expect(approvedText).toContain("ПЛАТЁЖ №8 · ");
    expect(approvedText).toContain("Telegram Stars · 600 ⭐ · 30 дн.");
    expect(approvedText).toContain("default (владелец/ПК)");
    expect(approvedHtml).toContain('class="pill pill--approved"');
    expect(approvedText).toContain("Одобрен");
    expect(approvedText).toContain("Оплачен / активирован ");
    expect(approvedText).toContain("Проверен ");
    expect(approvedText).toContain("· system");
    expect(approvedText).toContain("Telegram charge ID chg_123");
    expect(approvedText).not.toContain("ОДОБРИТЬ И АКТИВИРОВАТЬ");
    expect(approvedText).not.toContain("ОТКЛОНИТЬ");
    expect(approvedHtml).not.toContain("admin-review");
    expect(approvedHtml).not.toContain("is-pending");
  });

  it("не делает ссылку из небезопасного URL и показывает отказ без кнопок решения", () => {
    const html = render(AdminPayments, [
      poll({
        items: [
          payment({
            id: 5,
            provider: "admin",
            status: "rejected",
            amount: 4500,
            currency: "KZT",
            receiptUrl: "javascript:alert(1)",
            userId: "777",
            telegramUserId: "888",
            username: "seller",
            firstName: "Олег",
            reviewedAt: NOW - MIN,
            reviewedBy: "admin"
          })
        ],
        total: 1,
        limit: 25,
        offset: 0
      })
    ]);
    const card = articleOrThrow(html);
    const text = visible(card);
    expect(text).toContain("Ручная выдача · 4 500 ₸ · 30 дн.");
    expect(text).toContain("777 · Олег · @seller · TG 888");
    expect(text).toContain("Отклонён");
    expect(card).toContain('class="pill pill--rejected"');
    expect(card).not.toContain('href="javascript:');
    expect(card).toContain('<span class="mono">javascript:alert(1)</span>');
    expect(text).not.toContain("ОДОБРИТЬ И АКТИВИРОВАТЬ");
    expect(text).not.toContain("ОТКЛОНИТЬ");
    expect(text).toContain("admin");
  });

  it("показывает пагинацию и предупреждение об ошибке обновления", () => {
    const html = render(AdminPayments, [
      poll({ items: [payment()], total: 30, limit: 25, offset: 25 }, { error: "Таймаут" })
    ]);
    expect(html).toContain("Не удалось обновить платежи: Таймаут");
    expect(visible(html)).toContain("ПОКАЗАНО 26–30 ИЗ 30");
  });
});

describe("AdminSettings: форма тарифа", () => {
  it("показывает загрузку и ошибку настроек", () => {
    const loading = render(AdminSettings, [poll(null, { loading: true })]);
    expect(loading).toContain("ЗАГРУЗКА ТАРИФА…");
    expect(loading).toContain('id="admin-settings-title"');

    const failed = render(AdminSettings, [poll(null, { loading: false, error: "Settings down" })]);
    expect(failed).toContain("НАСТРОЙКИ ТАРИФА НЕДОСТУПНЫ");
    expect(failed).toContain("Settings down");
    expect(failed).toContain("ПОВТОРИТЬ");
  });

  it("по умолчанию показывает текущий тариф, пустой телефон и отключённые кнопки", () => {
    const html = render(AdminSettings, [poll(settings())]);
    const text = visible(html);
    expect(text).toContain("ЗНАЧЕНИЯ ПО УМОЛЧАНИЮ · ЕЩЁ НЕ МЕНЯЛИСЬ");
    expect(text).toContain("Сейчас действует: 600 ⭐ , 4 500 ₸ или 10 USDT за 30 дн.");
    expect(text).toContain("Напоминание: за 3 дн.");
    expect(html).toContain('id="admin-stars-amount"');
    expect(html).toMatch(/id="admin-stars-amount"[^>]*value="600"/);
    expect(html).toMatch(/id="admin-kaspi-amount"[^>]*value="4500"/);
    expect(html).toMatch(/id="admin-duration-days"[^>]*value="30"/);
    expect(html).toMatch(/id="admin-reminder-days"[^>]*value="3"/);
    expect(html).toMatch(/id="admin-kaspi-recipient"[^>]*value="SWEEP \(24\)"/);
    expect(html).toMatch(/id="admin-kaspi-phone"[^>]*value=""/);
    expect(html).toMatch(/id="admin-usdt-amount"[^>]*value="10"/);
    expect(html).toMatch(/id="admin-usdt-address"[^>]*value="UQAWhTjb_BVHPABBRAs0m5vyDv3nZgZxvG_zsJeRP2gHqqr5"/);
    expect(text).toContain("От 1 до 100 000 USDT, не более 2 знаков после запятой. Сейчас: 10 USDT.");
    expect(text).toContain("TON-АДРЕС ПОЛУЧАТЕЛЯ USDT");
    expect(html).toContain("СОХРАНИТЬ ТАРИФ");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*СБРОСИТЬ ИЗМЕНЕНИЯ|disabled=""[^>]*>.*?СБРОСИТЬ ИЗМЕНЕНИЯ/s);
    expect(text).not.toContain("ЕСТЬ НЕСОХРАНЁННЫЕ ПРАВКИ");
    expect(text).not.toContain("ИЗМЕНЕНО ПОЛЕЙ");
    expect(html).not.toContain("notice--err");
    expect(text).toContain("Уже оплаченные и выданные подписки не пересчитываются; автопродление и триал не предусмотрены.");
    expect(text).toContain("Целое число от 1 до 1 000 000 ⭐. Сейчас: 600 ⭐.");
    expect(text).toContain("Целое число от 100 до 100 000 000 ₸. Сейчас: 4 500 ₸.");
    expect(text).toContain("От 1 до 3650 дней.");
    expect(text).toContain("0 — не напоминать; максимум 90 дн. Напоминание уходит один раз.");
  });

  it("показывает изменённый тариф, дату обновления, нулевое напоминание и переносы строк в реквизитах", () => {
    const html = render(AdminSettings, [
      poll(
        settings(
          {
            starsAmount: 700,
            kaspiAmountKzt: 5000,
            durationDays: 45,
            reminderDaysBefore: 0,
            kaspiRecipient: "Иван Петров",
            kaspiPhone: "+7 700 000 00 00",
            kaspiDetails: "Строка 1\nСтрока 2",
            usdtAmount: 12.5,
            usdtAddress: "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p"
          },
          NOW - DAY
        )
      )
    ]);
    const text = visible(html);
    expect(text).toContain("ПОСЛЕДНЕЕ ИЗМЕНЕНИЕ: ");
    expect(text).not.toContain("ЗНАЧЕНИЯ ПО УМОЛЧАНИЮ");
    expect(text).toContain("Сейчас действует: 700 ⭐ , 5 000 ₸ или 12.5 USDT за 45 дн.");
    expect(text).toContain("Напоминание: не отправляется");
    expect(html).toMatch(/id="admin-stars-amount"[^>]*value="700"/);
    expect(html).toMatch(/id="admin-kaspi-amount"[^>]*value="5000"/);
    expect(html).toMatch(/id="admin-kaspi-phone"[^>]*value="\+7 700 000 00 00"/);
    expect(html).toMatch(/<textarea[^>]*id="admin-kaspi-details"[^>]*>Строка 1\nСтрока 2<\/textarea>/);
    expect(html).toMatch(/id="admin-usdt-amount"[^>]*value="12\.5"/);
    expect(html).toMatch(/id="admin-usdt-address"[^>]*value="UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p"/);
  });

  it("при ошибке обновления оставляет форму и показывает предупреждение", () => {
    const html = render(AdminSettings, [poll(settings(), { error: "Таймаут" })]);
    expect(html).toContain("Не удалось обновить настройки: Таймаут");
    expect(html).toContain("СОХРАНИТЬ ТАРИФ");
    expect(html).toMatch(/id="admin-stars-amount"[^>]*value="600"/);
  });
});

describe("shared: платежи, статусы и пагинация", () => {
  it("formatPaymentAmount форматирует Stars и тенге, paymentProviderLabel знает провайдеров и фолбэк", () => {
    expect(formatPaymentAmount(600, "XTR")).toBe("600 ⭐");
    expect(formatPaymentAmount(4500, "KZT").replace(/\u00a0/g, " ")).toBe("4 500 ₸");
    expect(formatPaymentAmount(1234567, "KZT").replace(/\u00a0/g, " ")).toBe("1 234 567 ₸");
    expect(formatPaymentAmount(10, "USDT")).toBe("10 USDT");
    expect(formatPaymentAmount(10.01, "USDT")).toBe("10.01 USDT");
    expect(paymentProviderLabel("stars")).toBe("Telegram Stars");
    expect(paymentProviderLabel("kaspi")).toBe("Kaspi");
    expect(paymentProviderLabel("usdt")).toBe("USDT (TON)");
    expect(paymentProviderLabel("admin")).toBe("Ручная выдача");
    expect(paymentProviderLabel("other")).toBe("other");
  });

  it("NoticeBanner ничего не рисует без уведомления и различает успех и ошибку", () => {
    expect(renderToStaticMarkup(createElement(NoticeBanner, { notice: null }))).toBe("");
    const ok = renderToStaticMarkup(createElement(NoticeBanner, { notice: { type: "ok", text: "Сохранено" } }));
    expect(ok).toContain('class="notice notice--ok"');
    expect(ok).toContain('role="status"');
    expect(ok).toContain("Сохранено");
    const err = renderToStaticMarkup(createElement(NoticeBanner, { notice: { type: "err", text: "Ошибка" } }));
    expect(err).toContain('class="notice notice--err"');
    expect(err).toContain("Ошибка");
    expect(err).not.toContain("admin-toast");
    expect(err).not.toContain("Скрыть уведомление");
  });

  it("NoticeBanner во floating-режиме получает класс тоста и кнопку закрытия", () => {
    const floating = renderToStaticMarkup(
      createElement(NoticeBanner, {
        notice: { type: "ok", text: "Платёж одобрен" },
        floating: true,
        onDismiss: () => undefined
      })
    );
    expect(floating).toContain('class="notice notice--ok admin-toast"');
    expect(floating).toContain('aria-label="Скрыть уведомление"');
    expect(floating).toContain("Платёж одобрен");

    const noHandler = renderToStaticMarkup(
      createElement(NoticeBanner, { notice: { type: "err", text: "Сбой" }, floating: true })
    );
    expect(noHandler).toContain("admin-toast");
    expect(noHandler).not.toContain("Скрыть уведомление");
    expect(noHandler).not.toContain("<button");
  });

  it("AdminLoading и AdminError показывают спиннер, заголовок, сообщение и повтор", () => {
    const loading = renderToStaticMarkup(createElement(AdminLoading, null, "ЖДЁМ…"));
    expect(loading).toContain('class="spinner"');
    expect(loading).toContain("ЖДЁМ…");
    expect(loading).toContain('role="status"');

    const dflt = renderToStaticMarkup(createElement(AdminError, { message: "Сбой", onRetry: () => undefined }));
    expect(dflt).toContain("НЕ УДАЛОСЬ ЗАГРУЗИТЬ ДАННЫЕ");
    expect(dflt).toContain("Сбой");
    expect(dflt).toContain("ПОВТОРИТЬ");
    expect(dflt).toContain('role="alert"');

    const custom = renderToStaticMarkup(
      createElement(AdminError, { title: "НЕТ СВЯЗИ", message: "Таймаут", onRetry: () => undefined })
    );
    expect(custom).toContain("НЕТ СВЯЗИ");
    expect(custom).toContain("Таймаут");
  });

  it("AdminPager скрыт при total = 0 и показывает диапазон и доступность кнопок", () => {
    expect(
      renderToStaticMarkup(createElement(AdminPager, { total: 0, limit: 25, offset: 0, onChange: () => undefined }))
    ).toBe("");

    const single = renderToStaticMarkup(
      createElement(AdminPager, { total: 25, limit: 25, offset: 0, onChange: () => undefined })
    ).replace(/\u00a0/g, " ");
    expect(single).toContain("ПОКАЗАНО 1–25 ИЗ 25");
    expect(single).toMatch(/<button[^>]*disabled=""[^>]*>.*?НАЗАД/s);
    expect(single).toMatch(/<button[^>]*disabled=""[^>]*>.*?ДАЛЬШЕ/s);

    const middle = renderToStaticMarkup(
      createElement(AdminPager, { total: 60, limit: 25, offset: 25, onChange: () => undefined })
    ).replace(/\u00a0/g, " ");
    expect(middle).toContain("ПОКАЗАНО 26–50 ИЗ 60");
    expect(middle).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?НАЗАД/s);
    expect(middle).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?ДАЛЬШЕ/s);

    const last = renderToStaticMarkup(
      createElement(AdminPager, { total: 60, limit: 25, offset: 50, onChange: () => undefined })
    ).replace(/\u00a0/g, " ");
    expect(last).toContain("ПОКАЗАНО 51–60 ИЗ 60");
    expect(last).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?НАЗАД/s);
    expect(last).toMatch(/<button[^>]*disabled=""[^>]*>.*?ДАЛЬШЕ/s);

    const blocked = renderToStaticMarkup(
      createElement(AdminPager, { total: 60, limit: 25, offset: 25, disabled: true, onChange: () => undefined })
    );
    expect(blocked).toMatch(/<button[^>]*disabled=""[^>]*>.*?НАЗАД/s);
    expect(blocked).toMatch(/<button[^>]*disabled=""[^>]*>.*?ДАЛЬШЕ/s);
  });
});
