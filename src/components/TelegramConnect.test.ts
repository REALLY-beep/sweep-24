import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramConnectionDTO } from "../../shared/telegram";
import { isTelegramMiniApp } from "../lib/telegram";
import { TelegramConnect } from "./TelegramConnect";

vi.mock("../lib/telegram", () => ({
  isTelegramMiniApp: vi.fn(),
  openExternalUrl: vi.fn()
}));

const unconfigured: TelegramConnectionDTO = {
  provider: "disabled",
  configured: false,
  linked: false,
  username: null,
  linkedAt: null,
  pairing: null,
  miniAppUrl: null,
  lastError: null
};
const connected: TelegramConnectionDTO = {
  ...unconfigured,
  provider: "personal",
  configured: true,
  linked: true,
  username: "sweep_test_bot",
  linkedAt: 1_800_000_000_000
};

function render(status: TelegramConnectionDTO) {
  return renderToStaticMarkup(createElement(TelegramConnect, {
    status, refresh: vi.fn(), onImport: vi.fn(), dirty: false
  }));
}

beforeEach(() => {
  vi.stubGlobal("window", { location: { hostname: "localhost" } });
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
});

afterEach(() => vi.unstubAllGlobals());

describe("TelegramConnect", () => {
  it("направляет в наш автономный бот и не предлагает создавать личный", () => {
    const html = render(unconfigured);
    expect(html).toContain("@sweep24_kz_bot — бот SWEEP (24)");
    expect(html).toContain("Мониторинг 24/7 и Mini App работают на сервере бота");
    expect(html).toMatch(/<button\b[^>]*>Открыть SWEEP в Telegram<\/button>/);
    expect(html).toContain("Свяжите этот пульт с аккаунтом в блоке «Синхронизация с Telegram» ниже");
    expect(html).not.toContain("Локальная база этого пульта отдельно");
    expect(html).not.toMatch(/BotFather|личный бот|tg-token/i);
  });

  it("не меняет путь подключения из-за локального статуса или старой привязки", () => {
    const html = render(connected);
    expect(html).toContain("@sweep24_kz_bot — бот SWEEP (24)");
    expect(html).toMatch(/<button\b[^>]*>Открыть SWEEP в Telegram<\/button>/);
    expect(html).not.toContain("sweep_test_bot");
  });

  it("скрывает управление ботом внутри Mini App даже на локальном адресе", () => {
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    expect(render(unconfigured)).toBe("");
    expect(render(connected)).toBe("");
  });

  it("для удалённого веб-пульта направляет в Telegram", () => {
    vi.stubGlobal("window", { location: { hostname: "console.example.test" } });
    const html = render(unconfigured);
    expect(html).toContain("Откройте SWEEP через @sweep24_kz_bot в Telegram");
    expect(html).not.toMatch(/<button\b|<input\b|BotFather|личный бот/i);
  });
});
