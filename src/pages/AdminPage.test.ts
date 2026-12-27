import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TARIFF_SETTINGS,
  type AdminSettingsDTO,
  type AdminStatsDTO,
  type AdminUserListDTO,
  type AdminPaymentListDTO,
  type SubscriptionInfoDTO
} from "../../shared/subscription";
import type { ListingReportListDTO } from "../../shared/reports";
import { APP_VERSION } from "../lib/build";
import { AdminDashboard, AdminGate, AdminPage, adminTabFromQuery } from "./AdminPage";

const NOW = 1_800_000_000_000;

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
  openExternalUrl: vi.fn(),
  syncTelegramChrome: vi.fn()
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

function info(overrides: Partial<SubscriptionInfoDTO> = {}): SubscriptionInfoDTO {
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
    tariff: { ...DEFAULT_TARIFF_SETTINGS },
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

function stats(overrides: Partial<AdminStatsDTO> = {}): AdminStatsDTO {
  return {
    now: NOW,
    registrations: 12,
    activeSubscriptions: 3,
    expiredSubscriptions: 1,
    bannedUsers: 0,
    renewals: 2,
    approvedPayments: 5,
    pendingPayments: 1,
    rejectedPayments: 1,
    starsPayments: 3,
    kaspiPayments: 2,
    usdtPayments: 1,
    adminPayments: 0,
    revenueStars: 1800,
    revenueKzt: 9000,
    revenueUsdt: 10.01,
    conversionPct: 25,
    paidConversionPct: 16.7,
    watchlistsActive: 7,
    watchlistsTotal: 9,
    remindersSent: 4,
    ...overrides
  };
}

function settingsPoll(overrides: Partial<AdminSettingsDTO> = {}) {
  return poll({ tariff: { ...DEFAULT_TARIFF_SETTINGS }, updatedAt: null, ...overrides });
}

function usersPoll(overrides: Partial<AdminUserListDTO> = {}) {
  return poll({ items: [], total: 0, limit: 25, offset: 0, ...overrides });
}

function paymentsPoll(overrides: Partial<AdminPaymentListDTO> = {}) {
  return poll({ items: [], total: 0, limit: 25, offset: 0, ...overrides });
}

function reportsPoll(overrides: Partial<ListingReportListDTO> = {}) {
  return poll({ items: [], total: 0, openCount: 0, limit: 25, offset: 0, ...overrides });
}

function renderPage(access: unknown, extra: unknown[] = [], path = "/admin"): string {
  polling.index = 0;
  polling.results = [access, ...extra];
  return renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: [path] }, createElement(AdminPage))
  ).replace(/\u00a0/g, " ");
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("AdminPage: каркас, загрузка и ошибка проверки доступа", () => {
  it("показывает загрузку проверки доступа и ссылку возврата в пульт", () => {
    const html = renderPage(poll(null, { loading: true }));
    expect(html).toContain("ПРОВЕРКА ДОСТУПА…");
    expect(html).toContain("В ПУЛЬТ");
    expect(html).toContain('href="/console"');
    expect(html).toContain(`v${APP_VERSION}`);
    expect(html).toContain("SWEEP (24) · АДМИН-ПАНЕЛЬ");
    expect(html).toContain("ДОСТУП ТОЛЬКО ВЛАДЕЛЬЦУ @SWEEP24_KZ_BOT");
    expect(html).toContain('class="admin"');
    expect(html).not.toContain("Требуется вход через Telegram");
    expect(html).not.toContain("<h1>Админ-панель</h1>");
    expect(html).not.toContain("role=\"tablist\"");
  });

  it("показывает ошибку проверки доступа с повтором", () => {
    const html = renderPage(poll(null, { loading: false, error: "API недоступен" }));
    expect(html).toContain("АДМИН-ПАНЕЛЬ НЕДОСТУПНА");
    expect(html).toContain("API недоступен");
    expect(html).toContain("ПОВТОРИТЬ");
    expect(html).not.toContain("Требуется вход через Telegram");
    expect(html).not.toContain("<h1>Админ-панель</h1>");
  });

  it("не-владельцу показывает заглушку входа через Telegram без вкладок админки", () => {
    const html = renderPage(poll(info({ isAdmin: false })));
    expect(html).toContain("ДОСТУП ОГРАНИЧЕН");
    expect(html).toContain("Требуется вход через Telegram");
    expect(html).toContain("владельца бота @sweep24_kz_bot");
    expect(html).toContain("ОТКРЫТЬ @SWEEP24_KZ_BOT");
    expect(html).toContain("ПРОВЕРИТЬ ДОСТУП");
    expect(html).not.toContain("<h1>Админ-панель</h1>");
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain("Настройки тарифа");
  });

  it("владельцу показывает дашборд и статистику обзора", () => {
    polling.index = 0;
    polling.results = [poll(info({ isAdmin: true })), poll(stats())];
    const html = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ["/admin"] }, createElement(AdminPage))
    ).replace(/\u00a0/g, " ");
    expect(html).toContain("<h1>Админ-панель</h1>");
    expect(html).toContain("ВЛАДЕЛЕЦ · @sweep24_kz_bot");
    expect(html).toContain('role="tablist"');
    expect(html).toContain("Обзор");
    expect(html).toContain("Пользователи");
    expect(html).toContain("Платежи и чеки");
    expect(html).toContain("Жалобы");
    expect(html).toContain("Тариф");
    expect(html).toContain('id="admin-overview-title"');
    expect(html).toContain("Статистика");
    expect(html).toContain("Регистрации");
    expect(html).not.toContain("Требуется вход через Telegram");
    expect(html).not.toContain("ПРОВЕРКА ДОСТУПА…");
  });

  it("если после успешного входа обновление доступа упало — оставляет дашборд и показывает предупреждение", () => {
    const html = renderPage(poll(info({ isAdmin: true }), { error: "Таймаут обновления" }), [poll(stats())]);
    expect(html).toContain("Не удалось обновить статус доступа: Таймаут обновления");
    expect(html).toContain('class="notice notice--err admin__stale"');
    expect(html).toContain("<h1>Админ-панель</h1>");
    expect(html).toContain('id="admin-overview-title"');
  });

  it("открывает вкладку из ?tab=reports и отклоняет неизвестную вкладку в пользу обзора", () => {
    const reports = renderPage(poll(info({ isAdmin: true })), [reportsPoll()], "/admin?tab=reports");
    expect(reports).toContain('id="admin-panel-reports"');
    expect(reports).toContain('id="admin-reports-title"');
    expect(reports).toMatch(/id="admin-tab-reports"[^>]*aria-selected="true"/);
    expect(reports).not.toContain('id="admin-overview-title"');

    const fallback = renderPage(poll(info({ isAdmin: true })), [poll(stats())], "/admin?tab=../../etc");
    expect(fallback).toContain('id="admin-panel-overview"');
    expect(fallback).toContain('id="admin-overview-title"');
    expect(adminTabFromQuery("users")).toBe("users");
    expect(adminTabFromQuery("payments")).toBe("payments");
    expect(adminTabFromQuery("settings")).toBe("settings");
    expect(adminTabFromQuery(null)).toBe("overview");
    expect(adminTabFromQuery("other")).toBe("overview");
  });
});

describe("AdminGate", () => {
  it("объясняет вход владельца через бота и даёт кнопки открытия бота и повторной проверки", () => {
    const html = renderToStaticMarkup(createElement(AdminGate, { onRetry: () => undefined }));
    expect(html).toContain("ДОСТУП ОГРАНИЧЕН");
    expect(html).toContain("Требуется вход через Telegram");
    expect(html).toContain("@sweep24_kz_bot");
    expect(html).toContain("Mini App «App»");
    expect(html).toContain("ОТКРЫТЬ @SWEEP24_KZ_BOT");
    expect(html).toContain("ПРОВЕРИТЬ ДОСТУП");
    expect(html).toContain('aria-labelledby="admin-gate-title"');
    expect(html).toContain('id="admin-gate-title"');
  });
});

describe("AdminDashboard: вкладки", () => {
  function renderDashboard(
    initialTab: "overview" | "users" | "payments" | "reports" | "settings",
    results: unknown[]
  ): string {
    polling.index = 0;
    polling.results = results;
    return renderToStaticMarkup(createElement(AdminDashboard, { initialTab })).replace(/\u00a0/g, " ");
  }

  it("по умолчанию открывает обзор и помечает активную вкладку ARIA-атрибутами", () => {
    const html = renderDashboard("overview", [poll(stats())]);
    expect(html).toMatch(
      /<button[^>]*id="admin-tab-overview"[^>]*aria-selected="true"[^>]*aria-controls="admin-panel-overview"[^>]*tabindex="0"[^>]*class="admin__tab is-active"/
    );
    expect(html).toMatch(
      /<button[^>]*id="admin-tab-users"[^>]*aria-selected="false"[^>]*aria-controls="admin-panel-users"[^>]*tabindex="-1"[^>]*class="admin__tab"/
    );
    expect(html).toContain('id="admin-panel-overview"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('aria-labelledby="admin-tab-overview"');
    expect(html).toContain("Пользователи и подписки, платежи и чеки, жалобы на объявления, тариф и статистика SWEEP (24)");
    expect(html).toContain('id="admin-overview-title"');
    expect(html).not.toContain('id="admin-users-title"');
    expect(html).not.toContain('id="admin-payments-title"');
    expect(html).not.toContain('id="admin-reports-title"');
    expect(html).not.toContain('id="admin-settings-title"');
  });

  it("открывает вкладку пользователей по initialTab", () => {
    const html = renderDashboard("users", [settingsPoll(), usersPoll()]);
    expect(html).toContain('id="admin-panel-users"');
    expect(html).toContain('aria-labelledby="admin-tab-users"');
    expect(html).toMatch(/id="admin-tab-users"[^>]*aria-selected="true"/);
    expect(html).toContain('id="admin-users-title"');
    expect(html).toContain("Пользователи и подписки");
    expect(html).not.toContain('id="admin-overview-title"');
  });

  it("открывает вкладку платежей по initialTab", () => {
    const html = renderDashboard("payments", [paymentsPoll()]);
    expect(html).toContain('id="admin-panel-payments"');
    expect(html).toContain('aria-labelledby="admin-tab-payments"');
    expect(html).toMatch(/id="admin-tab-payments"[^>]*aria-selected="true"/);
    expect(html).toContain('id="admin-payments-title"');
    expect(html).toContain("Платежи и чеки");
    expect(html).not.toContain('id="admin-users-title"');
  });

  it("открывает вкладку жалоб по initialTab", () => {
    const html = renderDashboard("reports", [reportsPoll()]);
    expect(html).toContain('id="admin-panel-reports"');
    expect(html).toContain('aria-labelledby="admin-tab-reports"');
    expect(html).toMatch(/id="admin-tab-reports"[^>]*aria-selected="true"/);
    expect(html).toContain('id="admin-reports-title"');
    expect(html).toContain("Жалобы на объявления");
    expect(html).not.toContain('id="admin-payments-title"');
    expect(html).not.toContain('id="admin-settings-title"');
  });

  it("открывает вкладку тарифа по initialTab", () => {
    const html = renderDashboard("settings", [settingsPoll()]);
    expect(html).toContain('id="admin-panel-settings"');
    expect(html).toContain('aria-labelledby="admin-tab-settings"');
    expect(html).toMatch(/id="admin-tab-settings"[^>]*aria-selected="true"/);
    expect(html).toContain('id="admin-settings-title"');
    expect(html).toContain("Настройки тарифа");
    expect(html).toContain("СОХРАНИТЬ ТАРИФ");
    expect(html).not.toContain('id="admin-payments-title"');
  });
});
