import { describe, expect, it } from "vitest";
import { telegramErrorMessage, telegramPhase } from "./telegramFeedback";

const NOW = 1_800_000_000_000;
const unconfigured = { provider: "disabled", configured: false, linked: false, pairing: null } as const;
const configured = { ...unconfigured, provider: "personal", configured: true } as const;

describe("Состояния подключения Telegram", () => {
  it("предлагает первичное подключение, когда бот не настроен", () => {
    expect(telegramPhase(unconfigured, NOW)).toBe("unconfigured");
  });

  it("предлагает привязать настроенного бота без активной ссылки", () => {
    expect(telegramPhase(configured, NOW)).toBe("configured_not_linked");
  });

  it("ждёт подтверждения до истечения самой свежей ссылки", () => {
    const expiresAt = NOW + 1_000;
    expect(telegramPhase({ ...configured, pairing: { expiresAt } }, NOW, NOW - 1)).toBe("waiting");
    expect(telegramPhase({ ...configured, pairing: { expiresAt: NOW } }, NOW, expiresAt)).toBe("waiting");
  });

  it("считает ссылку истёкшей на точной границе и после исчезновения из статуса", () => {
    expect(telegramPhase({ ...configured, pairing: { expiresAt: NOW } }, NOW)).toBe("expired");
    expect(telegramPhase(configured, NOW + 1, NOW)).toBe("expired");
  });

  it("не показывает истечение после привязки или отключения", () => {
    expect(telegramPhase({ ...configured, linked: true }, NOW, NOW - 1)).toBe("connected");
    expect(telegramPhase(unconfigured, NOW, NOW - 1)).toBe("unconfigured");
    expect(telegramPhase(configured, NOW)).toBe("configured_not_linked");
  });

  it("сохраняет отдельную фазу режима совместимости", () => {
    expect(telegramPhase({ ...configured, provider: "legacy", linked: true }, NOW, NOW - 1)).toBe("legacy");
  });
});

describe("Подсказки при ошибках Telegram", () => {
  it.each([
    ["401: токен отклонён", /отклонил токен.*@BotFather.*Заменить токен.*удалите бота с этого ПК/i],
    ["409: конфликт опроса или активен webhook", /используется другим приложением.*Остановите/],
    ["429: превышен лимит Telegram", /ограничил запросы.*повторит попытку автоматически/],
    ["Ошибка соединения с Telegram", /Нет связи с Telegram.*проверьте интернет/i],
    ["Не удалось расшифровать токен", /прочитать сохранённый токен.*подключите бота заново/i]
  ] as const)("объясняет ошибку опроса «%s»", (error, guidance) => {
    expect(telegramErrorMessage("polling", new Error(error))).toMatch(guidance);
  });

  it("различает ошибку настройки токена и ошибку создания ссылки", () => {
    expect(telegramErrorMessage("configure")).toMatch(/токен.*@BotFather/);
    expect(telegramErrorMessage("link")).toMatch(/создать ссылку.*другому аккаунту/);
  });

  it("объясняет, что повторная проверка доступна через 30 секунд", () => {
    expect(telegramErrorMessage("test", new Error("Повторная проверка возможна через 12 с"))).toMatch(/через 30 секунд/);
    expect(telegramErrorMessage("test", 429)).toMatch(/через 30 секунд/);
  });

  it("при 401 в Mini App предлагает открыть пульт кнопкой в боте, без /app", () => {
    expect(telegramErrorMessage("mini", 401)).toMatch(/Сеанс завершён.*«App»/);
    expect(telegramErrorMessage("mini", 401)).not.toContain("/app");
  });

  it("не передаёт секреты и технические детали даже при неизвестной ошибке", () => {
    const fixture = `0:${"fake-token".repeat(2)}`;
    const detail = "at TelegramClient.request (internal.ts:1:2)";
    const raw = new Error(`Unexpected error: ${fixture}\n${detail}`);
    expect(telegramErrorMessage("polling", raw)).toMatch(/обновить состояние бота.*проверьте подключение/i);
    for (const stage of ["configure", "link", "polling", "test", "mini"] as const) {
      const message = telegramErrorMessage(stage, raw);
      expect(message.includes(fixture)).toBe(false);
      expect(message.includes(detail)).toBe(false);
      expect(message).not.toContain("Unexpected error");
    }
  });
});
