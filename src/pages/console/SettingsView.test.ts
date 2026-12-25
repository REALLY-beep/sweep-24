import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationSettings, NotificationStatusDTO } from "../../../shared/notifications";
import type { TelegramConnectionDTO } from "../../../shared/telegram";
import { isTelegramMiniApp } from "../../lib/telegram";
import { SettingsView } from "./SettingsView";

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

vi.mock("../../lib/usePolling", () => ({
  usePolling: vi.fn(() => polling.results[polling.index++] ?? polling.empty())
}));

vi.mock("../../lib/useNow", () => ({ useNow: () => NOW }));

const outlet = vi.hoisted(() => ({ context: null as unknown }));

vi.mock("react-router-dom", () => ({
  useOutletContext: () => outlet.context
}));

vi.mock("../../lib/telegram", () => ({
  isTelegramMiniApp: vi.fn(() => false),
  openExternalUrl: vi.fn(),
  getTelegramInitData: () => "",
  getTelegramMiniSession: () => "",
  setTelegramMiniSession: vi.fn()
}));

const SETTINGS: NotificationSettings = {
  enabled: true,
  mode: "instant",
  digestMinutes: 60,
  quietHours: { enabled: false, start: "23:00", end: "08:00" },
  filter: "all",
  minPrice: null,
  maxPrice: null,
  minDiscountPct: null
};

const STATUS: NotificationStatusDTO = {
  configured: true,
  enabled: true,
  mode: "instant",
  quietNow: false,
  pending: 2,
  sent24h: 5,
  failed24h: 0,
  lastSentAt: NOW - 10_000,
  nextAttemptAt: NOW + 10_000,
  lastError: null
};

const CONNECTED: TelegramConnectionDTO = {
  provider: "personal",
  configured: true,
  linked: true,
  username: "sweep_test_bot",
  linkedAt: NOW,
  pairing: null,
  miniAppUrl: null,
  lastError: null
};

function poll(data: unknown = null, overrides: Record<string, unknown> = {}) {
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

function renderSettings(
  notifications: unknown,
  fastMode: unknown = poll({ enabled: false }),
  telegram: unknown = poll(CONNECTED)
) {
  polling.index = 0;
  polling.results = [notifications, fastMode];
  outlet.context = {
    telegram,
    stats: poll({ ingestMode: "olx" }),
    watchlists: poll(null),
    coverage: poll(null)
  };
  return renderToStaticMarkup(createElement(SettingsView));
}

beforeEach(() => {
  vi.stubGlobal("window", { location: { hostname: "localhost" } });
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SettingsView: Telegram-панель не теряется при загрузке и ошибке уведомлений", () => {
  it("показывает Telegram и Mini App, пока настройки уведомлений ещё загружаются", () => {
    const html = renderSettings(poll(null, { loading: true }));
    expect(html).toContain("ЗАГРУЗКА НАСТРОЕК…");
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Mini App на телефоне");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
    expect(html).not.toContain("Когда и как присылать");
    expect(html).not.toContain("Следующая попытка");
    expect(html).not.toContain("Последняя отправка");
  });

  it("показывает Telegram и Mini App при ошибке загрузки уведомлений", () => {
    const html = renderSettings(poll(null, { loading: false, error: "API недоступен" }));
    expect(html).toContain("API НЕ ОТВЕЧАЕТ");
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Mini App на телефоне");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
    expect(html).not.toContain("Когда и как присылать");
  });

  it("при ошибке статуса Telegram показывает нейтральную подпись канала и сам текст ошибки", () => {
    const html = renderSettings(
      poll(null, { loading: true }),
      poll({ enabled: false }),
      poll(null, { error: "Не удалось получить статус Telegram" })
    );
    expect(html).toContain("Telegram и очередь");
    expect(html).toMatch(/class="setstatus"[^>]*>.*?<span class="setstatus__text">—<\/span>/s);
    expect(html).toContain("Не удалось получить статус Telegram");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("Следующая попытка");
  });

  it("без соединения и ошибки Telegram не рисует пустую панель канала, но оставляет Fast-режим и перенос", () => {
    const html = renderSettings(
      poll(null, { loading: true }),
      poll({ enabled: false }),
      poll(null, { loading: true, error: null })
    );
    expect(html).not.toContain("Telegram и очередь");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
  });
});

describe("SettingsView: порядок разделов и отсутствие ручной синхронизации", () => {
  it("ставит Telegram → «Когда и как присылать» → Fast-режим → «Перенос данных»", () => {
    const html = renderSettings(poll({ settings: SETTINGS, status: STATUS }), poll({ enabled: true }));
    const channel = html.indexOf('id="set-channel-title"');
    const rules = html.indexOf('id="set-rules-title"');
    const fast = html.indexOf('id="set-fast-title"');
    const transfer = html.indexOf('id="set-transfer-title"');
    expect(channel).toBeGreaterThan(-1);
    expect(rules).toBeGreaterThan(channel);
    expect(fast).toBeGreaterThan(rules);
    expect(transfer).toBeGreaterThan(fast);

    expect(html).toContain("Когда и как присылать");
    expect(html).toContain("Следующая попытка");
    expect(html).toContain("Последняя отправка");
    expect(html).toContain("Mini App на телефоне");
    expect(html).toContain("Удалить бота с этого ПК");
  });

  it("не показывает ручной сервер синхронизации, привязку устройства и имя устройства", () => {
    const html = renderSettings(poll({ settings: SETTINGS, status: STATUS }), poll({ enabled: true }));
    for (const stale of [
      "Синхронизация с Telegram",
      "Синхронизация устройств с Telegram",
      "Устройства и пульт",
      "Привязать устройство",
      "АДРЕС СЕРВЕРА СИНХРОНИЗАЦИИ",
      "НАЗВАНИЕ УСТРОЙСТВА",
      "sync-server-url",
      "sync-device-name",
      "sync-connect"
    ]) {
      expect(html, stale).not.toContain(stale);
    }
  });

  it("в Mini App скрывает управление ботом, но оставляет состояние канала и правила", () => {
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    const html = renderSettings(poll({ settings: SETTINGS, status: STATUS }), poll({ enabled: true }));
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Когда и как присылать");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("Удалить бота с этого ПК");
  });
});
