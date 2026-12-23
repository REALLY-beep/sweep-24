import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramConnectionDTO } from "../../shared/telegram";
import { isTelegramMiniApp } from "../lib/telegram";
import { useNow } from "../lib/useNow";
import { TelegramConnect } from "./TelegramConnect";

vi.mock("../lib/telegram", () => ({
  getTelegramInitData: vi.fn(),
  isTelegramMiniApp: vi.fn(),
  openExternalUrl: vi.fn()
}));
vi.mock("../lib/useNow", () => ({ useNow: vi.fn() }));

const NOW = 1_800_000_000_000;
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
  linkedAt: NOW
};

function render(status: TelegramConnectionDTO) {
  return renderToStaticMarkup(createElement(TelegramConnect, {
    status, refresh: vi.fn(), onImport: vi.fn(), dirty: false
  }));
}

beforeEach(() => {
  vi.stubGlobal("window", { location: { hostname: "localhost" } });
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
  vi.mocked(useNow).mockReturnValue(NOW);
});

afterEach(() => vi.unstubAllGlobals());

describe("TelegramConnect", () => {
  it("объясняет подключение личного бота и показывает кнопку «Зайти»", () => {
    const html = render(unconfigured);
    expect(html).toMatch(/<button\b[^>]*>Зайти<\/button>/);
    expect(html).toMatch(/<button\b[^>]*>Открыть @sweep24_kz_bot<\/button>/);
    expect(html).toContain("автономный бот SWEEP");
    expect(html).toContain("без токена и @BotFather");
    expect(html).toContain("личный бот");
    expect(html).toContain("Дополнительный логин и пароль не нужны");
    expect(html).not.toMatch(/\.env\b|chat_id|npm\s+(?:run|start)/i);
  });

  it("показывает подсказку об одноразовой ссылке и точный обратный отсчёт", () => {
    const html = render({ ...connected, linked: false, linkedAt: null, pairing: { expiresAt: NOW + 125_000 } });
    expect(html).toContain("Ожидаем подтверждение в Telegram");
    expect(html).toMatch(/«Запустить».*@sweep_test_bot.*02:05/);
    expect(html).toContain("Ссылка одноразовая");
    expect(html).toMatch(/<button\b[^>]*>Получить новую ссылку<\/button>/);
  });

  it("после привязки показывает проверку связи и памятку для телефона", () => {
    const html = render(connected);
    expect(html).toContain("Подключено");
    expect(html).toMatch(/<button\b[^>]*>Проверить связь<\/button>/);
    expect(html).toContain("Как получать уведомления на телефоне");
    expect(html).toContain("Разрешите уведомления Telegram");
    expect(html).not.toMatch(/\.env\b|chat_id|npm\s+(?:run|start)/i);
  });

  it("скрывает управление ботом внутри Mini App даже на локальном адресе", () => {
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    expect(render(unconfigured)).toBe("");
    expect(render(connected)).toBe("");
  });

  it("для удалённого веб-пульта показывает подсказку вместо входа и поля токена", () => {
    vi.stubGlobal("window", { location: { hostname: "console.example.test" } });
    const html = render(unconfigured);
    expect(html).toContain("в локальном пульте на ПК");
    expect(html).not.toMatch(/<button\b|<input\b|tg-token|@BotFather/);
  });

  it("в режиме совместимости оставляет проверку связи и скрывает настройки Mini App", () => {
    const html = render({ ...connected, provider: "legacy", username: null });
    expect(html).toContain("режим совместимости");
    expect(html).toMatch(/<button\b[^>]*>Проверить связь<\/button>/);
    expect(html).not.toMatch(/Мини-приложение в Telegram|Публичный HTTPS-адрес|tg-url/);
  });
});
