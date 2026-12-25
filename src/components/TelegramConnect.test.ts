import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramConnectionDTO } from "../../shared/telegram";
import { isTelegramMiniApp } from "../lib/telegram";
import { useNow } from "../lib/useNow";
import { connectTelegramToken, publicHttpsOrigin, TelegramConnect } from "./TelegramConnect";

const apiMock = vi.hoisted(() => ({
  telegramConfigure: vi.fn(),
  telegramLink: vi.fn(),
  telegramMiniApp: vi.fn(),
  testNotification: vi.fn(),
  telegramDisconnect: vi.fn(),
  telegramRemoveConfiguration: vi.fn()
}));

vi.mock("../lib/api", () => ({ api: apiMock }));

vi.mock("../lib/telegram", () => ({
  getTelegramInitData: () => "",
  getTelegramMiniSession: () => "",
  setTelegramMiniSession: vi.fn(),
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
const miniReady: TelegramConnectionDTO = {
  ...connected,
  miniAppUrl: "https://sweep.example.kz/"
};

function render(status: TelegramConnectionDTO) {
  return renderToStaticMarkup(createElement(TelegramConnect, {
    status, refresh: vi.fn()
  }));
}

function stubPublicHttps(hostname: string, origin = `https://${hostname}`) {
  vi.stubGlobal("window", { location: { hostname, protocol: "https:", origin } });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("window", { location: { hostname: "localhost" } });
  vi.mocked(isTelegramMiniApp).mockReturnValue(false);
  vi.mocked(useNow).mockReturnValue(NOW);
});

afterEach(() => vi.unstubAllGlobals());

describe("TelegramConnect: подключение личного бота", () => {
  it("предлагает создать личного бота через @BotFather и не рекламирует автономного бота", () => {
    const html = render(unconfigured);
    expect(html).toMatch(/<button\b[^>]*>Подключить бота<\/button>/);
    expect(html).toContain("Личный бот в Telegram");
    expect(html).toContain("@BotFather");
    expect(html).toContain("отдельный сервер синхронизации не нужен");
    expect(html).not.toContain("@sweep24_kz_bot");
    expect(html).not.toContain("автономный");
    expect(html).not.toMatch(/tg-token|tg-mini-url|Сохранить и зайти/);
  });

  it("показывает подсказку об одноразовой ссылке и точный обратный отсчёт", () => {
    const html = render({ ...connected, linked: false, linkedAt: null, pairing: { expiresAt: NOW + 125_000 } });
    expect(html).toContain("Ожидаем подтверждение в Telegram");
    expect(html).toMatch(/«Запустить».*@sweep_test_bot.*02:05/);
    expect(html).toContain("Ссылка одноразовая");
    expect(html).toMatch(/<button\b[^>]*>Получить новую ссылку<\/button>/);
    expect(html).not.toContain("Mini App на телефоне");
  });

  it("сообщает об истёкшей ссылке и предлагает получить новую", () => {
    const html = render({ ...connected, linked: false, linkedAt: null, pairing: { expiresAt: NOW } });
    expect(html).toContain("Срок действия ссылки истёк");
    expect(html).toMatch(/<button\b[^>]*>Получить новую ссылку<\/button>/);
  });

  it("для настроенного, но ещё не привязанного бота предлагает «Зайти»", () => {
    const html = render({ ...connected, linked: false, linkedAt: null });
    expect(html).toContain("Бот уже настроен");
    expect(html).toMatch(/<button\b[^>]*>Зайти<\/button>/);
  });

  it("после привязки показывает проверку связи, памятку и явный блок Mini App на телефоне", () => {
    const html = render(connected);
    expect(html).toContain("Подключено · @sweep_test_bot");
    expect(html).toMatch(/<button\b[^>]*>Проверить связь<\/button>/);
    expect(html).toMatch(/<button\b[^>]*>Открыть бота<\/button>/);
    expect(html).toMatch(/<button\b[^>]*>Отключить<\/button>/);
    expect(html).toContain("Как получать уведомления на телефоне");
    expect(html).toContain("Разрешите уведомления Telegram");
    expect(html).toContain('class="tg-connect__mini" aria-label="Mini App на телефоне"');
    expect(html).toContain("<strong>Mini App на телефоне</strong>");
    expect(html).toContain("«App»");
    expect(html).toContain("общей базой ПК");
    expect(html).toContain("отдельный сервер синхронизации не нужен");
    expect(html).toContain('id="tg-mini-url"');
    expect(html).toMatch(/<button\b[^>]*>Сохранить адрес<\/button>/);
    expect(html).not.toMatch(/<button\b[^>]*>Удалить адрес<\/button>/);
    expect(html).toContain("Обычный локальный адрес не подходит");
    expect(html).toMatch(/<button\b[^>]*>Удалить бота с этого ПК<\/button>/);
    expect(html).toContain("/help");
    expect(html).not.toContain("Синхронизация с Telegram");
    expect(html).not.toContain("@sweep24_kz_bot");
  });

  it("не ломается без привязки и показывает только первичное подключение", () => {
    const html = render({ ...connected, linked: false, linkedAt: null, username: null });
    expect(html).toMatch(/<button\b[^>]*>Зайти<\/button>/);
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("Как получать уведомления на телефоне");
  });
});

describe("TelegramConnect: Mini App на публичном HTTPS-адресе", () => {
  it("показывает сохранённый адрес и кнопку удаления", () => {
    const html = render(miniReady);
    expect(html).toMatch(/id="tg-mini-url"[^>]*value="https:\/\/sweep\.example\.kz\/"/);
    expect(html).toMatch(/<button\b[^>]*>Удалить адрес<\/button>/);
    expect(html).toContain("Отправьте боту /app");
    expect(html).toContain("закройте публичный доступ к пульту");
  });

  it("автоматически подставляет window.location.origin, если пульт открыт по публичному HTTPS", () => {
    stubPublicHttps("sweep.example.kz");
    const html = render(connected);
    expect(html).toMatch(/id="tg-mini-url"[^>]*value="https:\/\/sweep\.example\.kz"/);
    expect(html).toContain("Публичный HTTPS-адрес этого пульта подставлен автоматически.");
    expect(html).not.toContain("Обычный локальный адрес не подходит");
  });

  it("сохранённый адрес имеет приоритет над origin этого пульта", () => {
    stubPublicHttps("other.example.kz");
    const html = render(miniReady);
    expect(html).toMatch(/id="tg-mini-url"[^>]*value="https:\/\/sweep\.example\.kz\/"/);
    expect(html).not.toContain('value="https://other.example.kz"');
    expect(html).not.toContain("подставлен автоматически");
  });

  it("не скрывает настройку на удалённом веб-пульте и работает без локального адреса", () => {
    stubPublicHttps("console.example.test");
    const html = render(unconfigured);
    expect(html).toMatch(/<button\b[^>]*>Подключить бота<\/button>/);
    expect(html).not.toContain("локальном пульте на ПК");
    expect(html).not.toMatch(/tg-token|tg-mini-url/);
  });

  it.each([
    "localhost",
    "app.localhost",
    "printer.local",
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.20",
    "169.254.10.5",
    "[::1]",
    "0.0.0.0"
  ])("не подставляет локальный или частный HTTPS-адрес %s", (hostname) => {
    stubPublicHttps(hostname);
    expect(publicHttpsOrigin()).toBe("");
  });

  it.each(["sweep.example.kz", "172.15.0.1", "172.32.0.1", "8.8.8.8"])(
    "подставляет публичный HTTPS-origin %s",
    (hostname) => {
      stubPublicHttps(hostname);
      expect(publicHttpsOrigin()).toBe(`https://${hostname}`);
    }
  );

  it("не подставляет origin без HTTPS и вне браузера", () => {
    vi.stubGlobal("window", { location: { hostname: "sweep.example.kz", protocol: "http:", origin: "http://sweep.example.kz" } });
    expect(publicHttpsOrigin()).toBe("");
    vi.stubGlobal("window", undefined);
    expect(publicHttpsOrigin()).toBe("");
  });
});

describe("TelegramConnect: ошибки токена", () => {
  it("для 401 показывает понятную ошибку и действия «Заменить токен» / «Удалить бота с этого ПК»", () => {
    const html = render({ ...connected, lastError: "401: токен отклонён" });
    expect(html).toMatch(/class="tg-connect__alert" role="alert"/);
    expect(html).toContain(
      "Telegram отклонил токен. Получите новый токен в @BotFather и нажмите «Заменить токен» или удалите бота с этого ПК."
    );
    expect(html).toMatch(/<button\b[^>]*>Заменить токен<\/button>/);
    expect((html.match(/>Удалить бота с этого ПК</g) ?? []).length).toBe(2);
    expect(html).toContain("Подключено · @sweep_test_bot");
  });

  it("для нерасшифрованного токена показывает ошибку и те же действия", () => {
    const html = render({ ...unconfigured, provider: "personal", lastError: "Не удалось расшифровать токен" });
    expect(html).toContain("Не удалось прочитать сохранённый токен");
    expect(html).toMatch(/<button\b[^>]*>Заменить токен<\/button>/);
    expect((html.match(/>Удалить бота с этого ПК</g) ?? []).length).toBe(2);
  });

  it("для временной ошибки 429 показывает alert, но не предлагает замену токена", () => {
    const html = render({ ...connected, lastError: "429: превышен лимит Telegram" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Telegram временно ограничил запросы");
    expect(html).not.toMatch(/<button\b[^>]*>Заменить токен<\/button>/);
    expect((html.match(/>Удалить бота с этого ПК</g) ?? []).length).toBe(1);
  });

  it("не показывает alert для режима совместимости", () => {
    const html = render({ ...connected, provider: "legacy", lastError: "401: токен отклонён" });
    expect(html).not.toContain('class="tg-connect__alert"');
  });
});

describe("TelegramConnect: режим совместимости и Mini App", () => {
  it("в режиме совместимости оставляет проверку связи и скрывает Mini App и удаление", () => {
    const html = render({ ...connected, provider: "legacy", username: null });
    expect(html).toContain("Подключено · режим совместимости");
    expect(html).toContain("Подключён канал уведомлений");
    expect(html).toMatch(/<button\b[^>]*>Проверить связь<\/button>/);
    expect(html).not.toContain("Mini App на телефоне");
    expect(html).not.toContain("tg-mini-url");
    expect(html).not.toContain("Удалить бота с этого ПК");
  });

  it("скрывает управление ботом внутри Mini App даже на локальном адресе", () => {
    vi.mocked(isTelegramMiniApp).mockReturnValue(true);
    expect(render(unconfigured)).toBe("");
    expect(render(connected)).toBe("");
  });
});

describe("connectTelegramToken", () => {
  it("после сохранения нового токена создаёт ссылку, если чат ещё не привязан", async () => {
    apiMock.telegramConfigure.mockResolvedValueOnce({ ...connected, linked: false, linkedAt: null });
    apiMock.telegramLink.mockResolvedValueOnce({ url: "https://t.me/sweep_test_bot?start=code", expiresAt: NOW + 600_000 });
    await expect(connectTelegramToken("123:new-token")).resolves.toEqual({
      linked: false,
      link: { url: "https://t.me/sweep_test_bot?start=code", expiresAt: NOW + 600_000 }
    });
    expect(apiMock.telegramConfigure).toHaveBeenCalledWith("123:new-token");
    expect(apiMock.telegramLink).toHaveBeenCalledTimes(1);
  });

  it("не создаёт новую ссылку, если тот же бот уже привязан к чату", async () => {
    apiMock.telegramConfigure.mockResolvedValueOnce(connected);
    await expect(connectTelegramToken("123:rotated-token")).resolves.toEqual({ linked: true, link: null });
    expect(apiMock.telegramConfigure).toHaveBeenCalledWith("123:rotated-token");
    expect(apiMock.telegramLink).not.toHaveBeenCalled();
  });

  it("не создаёт ссылку, если Telegram не принял новый токен", async () => {
    apiMock.telegramConfigure.mockRejectedValueOnce(new Error("Проверьте токен"));
    await expect(connectTelegramToken("bad")).rejects.toThrow("Проверьте токен");
    expect(apiMock.telegramLink).not.toHaveBeenCalled();
  });
});
