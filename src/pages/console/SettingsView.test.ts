import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationSettings, NotificationStatusDTO } from "../../../shared/notifications";
import { DEFAULT_TARIFF_SETTINGS, type SubscriptionInfoDTO } from "../../../shared/subscription";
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
  minDiscountPct: null,
  city: null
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
  telegram: unknown = poll(CONNECTED),
  sync: unknown = poll({ linked: false }),
  subscription: unknown = polling.empty(),
  payments: unknown = polling.empty()
) {
  polling.index = 0;
  polling.results = [notifications, fastMode, sync, subscription, payments];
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
  it("показывает Telegram, QR и кнопку @sweep24_kz_bot, пока настройки уведомлений ещё загружаются", () => {
    const html = renderSettings(poll(null, { loading: true }));
    expect(html).toContain("ЗАГРУЗКА НАСТРОЕК…");
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Бот @sweep24_kz_bot");
    expect(html).toContain("Открыть бота в Telegram");
    expect(html).toContain('aria-label="QR-код для открытия @sweep24_kz_bot"');
    expect(html).toContain("ПОДКЛЮЧЕНИЕ ЭТОГО ПК");
    expect(html).toContain("ПОВТОРИТЬ");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
    expect(html).not.toContain("Когда и как присылать");
    expect(html).not.toContain("Следующая попытка");
    expect(html).not.toContain("Последняя отправка");
    for (const legacy of ["Mini App на телефоне", "@BotFather", "tg-token", "tg-mini-url", "Личный бот", "Сохранить и зайти"]) {
      expect(html, legacy).not.toContain(legacy);
    }
  });

  it("показывает Telegram, QR и кнопку бота при ошибке загрузки уведомлений", () => {
    const html = renderSettings(poll(null, { loading: false, error: "API недоступен" }));
    expect(html).toContain("API НЕ ОТВЕЧАЕТ");
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Бот @sweep24_kz_bot");
    expect(html).toContain("Открыть бота в Telegram");
    expect(html).toContain('aria-label="QR-код для открытия @sweep24_kz_bot"');
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
    expect(html).not.toContain("Когда и как присылать");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("@BotFather");
    expect(html).not.toContain("tg-token");
  });

  it("при ошибке статуса Telegram показывает нейтральную подпись канала и сам текст ошибки без блока бота", () => {
    const html = renderSettings(
      poll(null, { loading: true }),
      poll({ enabled: false }),
      poll(null, { error: "Не удалось получить статус Telegram" })
    );
    expect(html).toContain("Telegram и очередь");
    expect(html).toMatch(/class="setstatus"[^>]*>.*?<span class="setstatus__text">—<\/span>/s);
    expect(html).toContain("Не удалось получить статус Telegram");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("Открыть бота в Telegram");
    expect(html).not.toContain("@sweep24_kz_bot");
    expect(html).not.toContain("QR-код");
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
    expect(html).not.toContain("Открыть бота в Telegram");
    expect(html).not.toContain("@sweep24_kz_bot");
    expect(html).not.toContain("QR-код");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
  });
});

describe("SettingsView: порядок разделов и отсутствие ручного мастера токена", () => {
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
    expect(html).toContain("Бот @sweep24_kz_bot");
    expect(html).toContain("Открыть бота в Telegram");
    expect(html).toContain('aria-label="QR-код для открытия @sweep24_kz_bot"');
    expect(html).toContain("💻 Подключенные устройства");
    expect(html).toContain("Удалить бота с этого ПК");
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("@BotFather");
    expect(html).not.toContain("tg-token");
    expect(html).not.toContain("tg-mini-url");
  });

  it("держит панель настольного приложения в левой колонке под Telegram, а не под сеткой", () => {
    const html = renderSettings(poll({ settings: SETTINGS, status: STATUS }), poll({ enabled: true }));
    const cols = html.split('<div class="settings__col">');
    expect(cols).toHaveLength(3);
    expect(cols[1]).toContain('id="set-channel-title"');
    expect(cols[1]).toContain('id="set-desktop-title"');
    expect(cols[1]).not.toContain('id="set-rules-title"');
    expect(cols[2]).toContain('id="set-rules-title"');
    expect(cols[2]).toContain('id="set-fast-title"');
    expect(cols[2]).toContain('id="set-transfer-title"');
    expect(cols[2]).not.toContain('id="set-desktop-title"');
    expect(html.match(/setpanel--desktop/g)).toHaveLength(1);
    expect(html.match(/СЕКЦИЯ 04\.3/g)).toHaveLength(1);
    expect(html).toContain("СЕКЦИЯ 04.3 / НАСТОЛЬНОЕ ПРИЛОЖЕНИЕ");
    expect(html).toContain("СЕКЦИЯ 04.5 / ПЕРЕНОС ДАННЫХ");
  });

  it("на узких экранах сохраняет порядок Telegram → правила → Fast → перенос → настольное приложение", () => {
    const css = readFileSync(new URL("../../styles/console.css", import.meta.url), "utf8");
    const narrow = css.slice(css.indexOf("@media (max-width: 1200px)"), css.indexOf("@media (max-width: 1180px)"));
    expect(narrow).toMatch(/\.settings__grid\s*\{[^}]*grid-template-columns:\s*1fr;/s);
    expect(narrow).toMatch(/\.settings__col\s*\{[^}]*display:\s*contents;/s);
    expect(narrow).toMatch(/\.setpanel--desktop\s*\{[^}]*order:\s*5;/s);
  });

  it("не показывает старый мастер токена, Mini App и ручную панель SyncConnect", () => {
    const html = renderSettings(poll({ settings: SETTINGS, status: STATUS }), poll({ enabled: true }));
    for (const stale of [
      "Mini App на телефоне",
      "@BotFather",
      "tg-token",
      "tg-mini-url",
      "Личный бот",
      "Сохранить и зайти",
      "Синхронизация с Telegram",
      "Синхронизация устройств с Telegram",
      "Устройства и пульт",
      "Привязать устройство",
      "sync-server-url",
      "sync-device-name",
      'class="sync-connect"',
      "sync-connect__fields",
      "sync-connect__loading",
      "sync-connect__pending",
      "sync-connect__link"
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
    expect(html).not.toContain("Открыть бота в Telegram");
    expect(html).not.toContain("@sweep24_kz_bot");
    expect(html).not.toContain("QR-код");
    expect(html).not.toContain("ПОДКЛЮЧЕНИЕ ЭТОГО ПК");
  });

  it("показывает селект города уведомлений: «Все города» по умолчанию и выбранный город", () => {
    const all = renderSettings(poll({ settings: SETTINGS, status: STATUS }), poll({ enabled: true }));
    expect(all).toContain('id="set-city"');
    expect(all).toContain("ГОРОД ДЛЯ УВЕДОМЛЕНИЙ");
    expect(all).toMatch(/<option value="" selected="">Все города<\/option>/);
    expect(all).toContain('<option value="Алматы">Алматы</option>');
    expect(all).toContain('<option value="Усть-Каменогорск">Усть-Каменогорск</option>');

    const chosen = renderSettings(
      poll({ settings: { ...SETTINGS, city: "Алматы" }, status: STATUS }),
      poll({ enabled: true })
    );
    expect(chosen).toMatch(/<option value="Алматы" selected="">Алматы<\/option>/);
    expect(chosen).toContain('<option value="">Все города</option>');
    expect(chosen).not.toMatch(/<option value="" selected="">Все города<\/option>/);
  });
});

describe("SettingsView: канал на подключённом сервере", () => {
  const DISABLED_CONNECTION: TelegramConnectionDTO = {
    provider: "disabled",
    configured: false,
    linked: false,
    username: null,
    linkedAt: null,
    pairing: null,
    miniAppUrl: null,
    lastError: null
  };
  const LOCAL_FAILED_STATUS: NotificationStatusDTO = {
    ...STATUS,
    configured: false,
    enabled: false,
    pending: 0,
    sent24h: 0,
    failed24h: 7,
    lastSentAt: null,
    nextAttemptAt: null,
    lastError: "Unauthorized"
  };

  it("на привязанном к серверу ПК без локального бота показывает «Уведомления через сервер» и не выводит старую ошибку", () => {
    const html = renderSettings(
      poll({ settings: SETTINGS, status: LOCAL_FAILED_STATUS }),
      poll({ enabled: false }),
      poll(DISABLED_CONNECTION),
      poll({ linked: true })
    );
    expect(html).toContain("Уведомления через сервер");
    expect(html).not.toContain("Telegram не настроен");
    expect(html).not.toContain("Unauthorized");
    expect(html).not.toContain("Последняя ошибка");
    expect(html).toContain("Локальная очередь на этом ПК не используется");
    expect(html).toContain("Мгновенная отправка");
    expect(html).not.toContain("Следующая попытка");
    expect(html).not.toContain("Последняя отправка");
  });

  it("без привязки к серверу и без локального бота оставляет «Telegram не настроен» и очередь", () => {
    const html = renderSettings(
      poll({ settings: SETTINGS, status: LOCAL_FAILED_STATUS }),
      poll({ enabled: false }),
      poll(DISABLED_CONNECTION),
      poll({ linked: false })
    );
    expect(html).toContain("Telegram не настроен");
    expect(html).not.toContain("Уведомления через сервер");
    expect(html).not.toContain("Unauthorized");
    expect(html).toContain("Следующая попытка");
    expect(html).toContain("Последняя отправка");
  });
});

describe("SettingsView: встроенная панель подписки", () => {
  const SUBSCRIPTION: SubscriptionInfoDTO = {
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
    usdtInvoice: null
  };

  it("показывает панель подписки до настроек канала и не дублирует её", () => {
    const html = renderSettings(
      poll({ settings: SETTINGS, status: STATUS }),
      poll({ enabled: false }),
      poll(CONNECTED),
      poll({ linked: false }),
      poll(SUBSCRIPTION),
      poll({ items: [] })
    ).replace(/\u00a0/g, " ");
    expect(html).toContain("Подписка SWEEP (24)");
    expect(html).toContain("БЕСПЛАТНЫЙ ТАРИФ");
    expect(html).toContain("ОПЛАТИТЬ 600 ⭐ В TELEGRAM");
    expect(html).toContain("TELEGRAM STARS · РАЗОВЫЙ ПЛАТЁЖ");
    expect(html).not.toContain("ОТПРАВИТЬ ЧЕК KASPI");
    expect(html).not.toContain("Kaspi");
    expect(html).not.toContain("USDT");
    expect(html.match(/id="set-subscription-title"/g)).toHaveLength(1);
    const subscriptionAt = html.indexOf('id="set-subscription-title"');
    const channelAt = html.indexOf('id="set-channel-title"');
    const transferAt = html.indexOf('id="set-transfer-title"');
    expect(subscriptionAt).toBeGreaterThan(-1);
    expect(channelAt).toBeGreaterThan(subscriptionAt);
    expect(transferAt).toBeGreaterThan(channelAt);
    expect(html).toContain("Telegram и очередь");
    expect(html).toContain("Fast-режим");
    expect(html).toContain("Перенос данных");
  });
});
