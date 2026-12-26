import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListingReportDTO, ListingReportListDTO } from "../../../shared/reports";
import { usePolling } from "../../lib/usePolling";
import { AdminReports } from "./AdminReports";

const NOW = 1_800_000_000_000;
const HOUR = 3600 * 1000;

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

function render(results: unknown[]): string {
  polling.index = 0;
  polling.results = results;
  return renderToStaticMarkup(createElement(AdminReports)).replace(/\u00a0/g, " ");
}

function visible(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function report(overrides: Partial<ListingReportDTO> = {}): ListingReportDTO {
  return {
    id: 1,
    listingId: "lot-1",
    userId: "202",
    telegramUserId: "202",
    username: "alice",
    firstName: "Алиса",
    reason: "scam",
    comment: "Просят предоплату",
    status: "open",
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW - 2 * HOUR,
    reviewedAt: null,
    reviewedBy: null,
    listing: {
      id: "lot-1",
      title: "iPhone 13 Pro",
      price: 250000,
      city: "Алматы",
      url: "https://www.olx.kz/d/obyavlenie/lot-1.html",
      source: "olx",
      sellerName: "Айгуль"
    },
    ...overrides
  };
}

function list(overrides: Partial<ListingReportListDTO> = {}): ListingReportListDTO {
  return {
    items: [report()],
    total: 1,
    openCount: 1,
    limit: 25,
    offset: 0,
    ...overrides
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("AdminReports: загрузка, ошибка и пустое состояние", () => {
  it("показывает заголовок и загрузку списка жалоб", () => {
    const html = render([poll(null, { loading: true })]);
    expect(html).toContain('id="admin-reports-title"');
    expect(html).toContain("Жалобы на объявления");
    expect(html).toContain("ЗАГРУЗКА ЖАЛОБ…");
    expect(html).not.toContain("admin-item");
  });

  it("показывает ошибку загрузки с кнопкой повтора", () => {
    const html = render([poll(null, { loading: false, error: "DB locked" })]);
    expect(html).toContain("ЖАЛОБЫ НЕДОСТУПНЫ");
    expect(html).toContain("DB locked");
    expect(html).toContain("ПОВТОРИТЬ");
  });

  it("показывает пустое состояние и подсказку про кнопку «Пожаловаться»", () => {
    const html = render([
      poll(list({ items: [], total: 0, openCount: 0 }))
    ]);
    expect(visible(html)).toContain("НАЙДЕНО ЖАЛОБ: 0 · ОТКРЫТЫХ ВСЕГО: 0 · СТАТУС: Открытые");
    expect(visible(html)).toContain("Открытых жалоб нет");
    expect(html).not.toContain("admin-item");
  });

  it("опрашивает API с фильтром «open», лимитом 25 и интервалом 15 секунд", () => {
    render([poll(list())]);
    const calls = vi.mocked(usePolling).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe(15000);
    expect(calls[0][2]).toEqual(["open", "", 0]);
  });
});

describe("AdminReports: карточки жалоб и действия", () => {
  it("показывает лот, причину, автора, комментарий, статусы и кнопки только у открытых", () => {
    const items: ListingReportDTO[] = [
      report({ id: 10, status: "open", reason: "scam" }),
      report({
        id: 11,
        listingId: "lot-2",
        userId: "default",
        telegramUserId: "101",
        username: "owner",
        firstName: "Владелец",
        reason: "spam",
        comment: "Реклама магазина",
        status: "resolved",
        createdAt: NOW - 3 * HOUR,
        updatedAt: NOW - 2 * HOUR,
        reviewedAt: NOW - HOUR,
        reviewedBy: "101",
        listing: {
          id: "lot-2",
          title: "<img src=x onerror=alert(1)>",
          price: 199000,
          city: "Астана",
          url: "javascript:alert(1)",
          source: "olx",
          sellerName: "Данияр"
        }
      }),
      report({
        id: 12,
        listingId: "lot-gone",
        userId: "303",
        telegramUserId: "303",
        username: "bob",
        firstName: "Боб",
        reason: "other",
        comment: null,
        status: "dismissed",
        reviewedAt: NOW - HOUR,
        reviewedBy: "101",
        listing: null
      })
    ];
    const html = render([poll(list({ items, total: 3, openCount: 1 }))]);
    expect(visible(html)).toContain("НАЙДЕНО ЖАЛОБ: 3 · ОТКРЫТЫХ ВСЕГО: 1 · СТАТУС: Открытые");
    expect(html).toContain("admin-item");
    expect(html).toContain("Мошенничество или обман");
    expect(html).toContain("Спам или реклама");
    expect(html).toContain("Другое");
    expect(html).toContain("iPhone 13 Pro");
    expect(html).toContain("250 000 ₸");
    expect(html).toContain("Просят предоплату");
    expect(html).toContain("@alice");
    expect(html).toContain("default (владелец/ПК) · TG 101 · Владелец · @owner");
    expect(html).toContain("Объявление lot-gone удалено из базы");
    expect(html).toContain('href="https://www.olx.kz/d/obyavlenie/lot-1.html"');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('class="pill pill--open"');
    expect(html).toContain('class="pill pill--resolved"');
    expect(html).toContain('class="pill pill--dismissed"');

    const cards = html.split("<article").slice(1);
    expect(cards).toHaveLength(3);
    expect(cards[0]).toContain("ОТМЕТИТЬ РЕШЁННОЙ");
    expect(cards[0]).toContain("ОТКЛОНИТЬ");
    expect(cards[1]).not.toContain("ОТМЕТИТЬ РЕШЁННОЙ");
    expect(cards[1]).toContain("Жалоба уже обработана: решена.");
    expect(cards[2]).not.toContain("ОТКЛОНИТЬ");
    expect(cards[2]).toContain("Жалоба уже обработана: отклонена.");
  });
});
