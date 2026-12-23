import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TELEGRAM_META, type TelegramConnectionDTO, type TelegramLinkDTO } from "../shared/telegram";
import { buildApp } from "./app";
import { getMeta, openDb } from "./db";
import { consumeTelegramPairingCode, type SecretCipher } from "./services/telegramConnection";

const NOW = 1_800_000_000_000;
const USERNAME = "sweep_test_bot";
const TOKEN_MARKER = "fake-test-";
const TOKEN_FIXTURE = `0:${TOKEN_MARKER.repeat(2)}`;
const CIPHER_FIXTURE = "test-ciphertext";
const cipher: SecretCipher = {
  encrypt: () => CIPHER_FIXTURE,
  decrypt: (value) => value === CIPHER_FIXTURE ? TOKEN_FIXTURE : ""
};
const prefix = "/api/telegram";

function signInitData(authDateSec: number, userId = 101): string {
  const fields: Record<string, string> = {
    auth_date: String(authDateSec),
    query_id: "AAE-test",
    user: JSON.stringify({ id: userId, first_name: "Test" })
  };
  const data = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(TOKEN_FIXTURE).digest();
  const hash = createHmac("sha256", secret).update(data).digest("hex");
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .concat(`hash=${hash}`)
    .join("&");
}

beforeEach(() => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
  vi.stubEnv("TELEGRAM_CHAT_ID", undefined);
  vi.stubEnv("TELEGRAM_ALLOW_DEMO", undefined);
  vi.stubEnv("SWEEP_REQUIRE_AUTH", undefined);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Сеть отключена в тестах Telegram"); }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function makeApp(secretCipher: SecretCipher | null = cipher) {
  let clock = NOW;
  const db = openDb(":memory:");
  const telegramFetch = vi.fn<typeof fetch>(async () => Response.json({
    ok: true,
    result: { id: 123, username: USERNAME, is_bot: true }
  }));
  const app = buildApp({
    db, mode: "olx", secretCipher: secretCipher ?? undefined, telegramFetchImpl: telegramFetch, now: () => clock
  });
  onTestFinished(async () => {
    try {
      await app.close();
    } finally {
      db.close();
    }
  });
  await app.ready();

  const configure = (token = TOKEN_FIXTURE) => app.inject({
    method: "POST", url: `${prefix}/configure`, payload: { token }
  });
  const status = () => app.inject({ method: "GET", url: `${prefix}/status` });
  const link = () => app.inject({ method: "POST", url: `${prefix}/link` });
  const createLink = async () => {
    const response = await link();
    expect(response.statusCode).toBe(200);
    const { url, expiresAt } = response.json<TelegramLinkDTO>();
    const target = new URL(url);
    expect(target.origin).toBe("https://t.me");
    expect(target.pathname).toBe(`/${USERNAME}`);
    const code = target.searchParams.get("start");
    expect(code).toBeTruthy();
    return { code: code!, expiresAt };
  };
  const consume = (code: string, user = 101) => consumeTelegramPairingCode(db, code, user, user, clock);
  return { app, db, telegramFetch, configure, status, link, createLink, consume, setNow: (now: number) => { clock = now; } };
}

async function makeConfiguredApp() {
  const fixture = await makeApp();
  expect((await fixture.configure()).statusCode).toBe(200);
  return fixture;
}

describe("API подключения Telegram", () => {
  it("возвращает начальный статус без конфигурации", async () => {
    const { status, telegramFetch } = await makeApp();
    const response = await status();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      provider: "disabled", configured: false, linked: false, username: null,
      linkedAt: null, pairing: null, miniAppUrl: null, lastError: null
    } satisfies TelegramConnectionDTO);
    expect(telegramFetch).not.toHaveBeenCalled();
  });

  it("отклоняет токен неверного формата до запроса в Telegram", async () => {
    const { configure, telegramFetch } = await makeApp();
    const invalid = "invalid-token-fixture";
    const response = await configure(invalid);
    expect(response.statusCode).toBe(400);
    expect(response.body.includes(invalid)).toBe(false);
    expect(telegramFetch).not.toHaveBeenCalled();
  });

  it("отказывается настраивать бота без защищённого хранилища", async () => {
    const { configure, status, telegramFetch } = await makeApp(null);
    const response = await configure();
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/защищённому хранилищу/);
    expect((await status()).json()).toMatchObject({ configured: false });
    expect(telegramFetch).not.toHaveBeenCalled();
  });

  it("не сохраняет конфигурацию, если сохранённый токен нельзя расшифровать", async () => {
    const { configure, db, status } = await makeApp({
      ...cipher,
      decrypt: () => { throw new Error(`Cipher failure: ${TOKEN_FIXTURE}`); }
    });
    const response = await configure();
    expect(response.statusCode).toBe(400);
    expect(response.body.includes(TOKEN_FIXTURE)).toBe(false);
    expect(response.body).not.toContain("Cipher failure");
    expect(getMeta(db, TELEGRAM_META.token)).toBeNull();
    expect((await status()).json()).toMatchObject({ provider: "disabled", configured: false });
  });

  it("отклоняет токен при getMe 401 и скрывает детали ответа Telegram", async () => {
    const { configure, status, telegramFetch } = await makeApp();
    telegramFetch.mockResolvedValueOnce(Response.json({
      ok: false, description: `Unauthorized: ${TOKEN_FIXTURE}`
    }, { status: 401 }));
    const response = await configure();
    expect(response.statusCode).toBe(400);
    expect(telegramFetch).toHaveBeenCalledTimes(1);
    expect(response.body.includes(TOKEN_FIXTURE)).toBe(false);
    expect(response.body).not.toContain("Unauthorized");
    expect((await status()).json()).toMatchObject({ configured: false, linked: false });
  });

  it("обрабатывает сетевой сбой getMe без утечки деталей запроса", async () => {
    const { configure, telegramFetch, status } = await makeApp();
    telegramFetch.mockRejectedValueOnce(new TypeError(`Fetch failed for ${TOKEN_FIXTURE}`));
    const response = await configure();
    expect(response.statusCode).toBe(400);
    expect(response.body.includes(TOKEN_FIXTURE)).toBe(false);
    expect(response.body).not.toContain("Fetch failed");
    expect((await status()).json()).toMatchObject({ configured: false, linked: false });
  });

  it("настраивает персонального бота и не отдаёт токен или шифротекст в статусе", async () => {
    const { configure, status, db, telegramFetch } = await makeApp();
    const response = await configure();
    expect(response.statusCode).toBe(200);
    expect(telegramFetch).toHaveBeenCalledTimes(1);
    const [url, init] = telegramFetch.mock.calls[0];
    expect(String(url).split("/").at(-1)).toBe("getMe");
    expect(init?.method).toBe("POST");
    expect(getMeta(db, TELEGRAM_META.token)).toBe(CIPHER_FIXTURE);
    const current = await status();
    expect(current.statusCode).toBe(200);
    for (const reply of [response, current]) {
      expect(reply.json()).toMatchObject({
        provider: "personal", configured: true, linked: false, username: USERNAME, pairing: null
      });
      expect(reply.json()).not.toHaveProperty("token");
      expect(reply.body.includes(TOKEN_FIXTURE)).toBe(false);
      expect(reply.body.includes(CIPHER_FIXTURE)).toBe(false);
    }
  });

  it("выдаёт ссылку на десять минут и публикует только время истечения", async () => {
    const { createLink, status } = await makeConfiguredApp();
    const { code, expiresAt } = await createLink();
    expect(expiresAt).toBe(NOW + 10 * 60_000);
    const response = await status();
    expect(response.json()).toMatchObject({ linked: false, pairing: { expiresAt } });
    expect(response.body.includes(code)).toBe(false);
  });

  it("создание новой ссылки отменяет предыдущий код", async () => {
    const { createLink, consume, setNow } = await makeConfiguredApp();
    const first = await createLink();
    setNow(NOW + 60_000);
    const second = await createLink();
    expect(second.expiresAt).toBe(first.expiresAt + 60_000);
    expect(consume(first.code)).toBe(false);
    expect(consume(second.code)).toBe(true);
  });

  it("отклоняет истёкший код ровно в момент истечения", async () => {
    const { createLink, consume, status, setNow } = await makeConfiguredApp();
    const { code, expiresAt } = await createLink();
    setNow(expiresAt);
    expect(consume(code)).toBe(false);
    expect((await status()).json()).toMatchObject({ linked: false, pairing: null });
  });

  it("не позволяет повторно использовать код тем же владельцем", async () => {
    const { createLink, consume, status, setNow } = await makeConfiguredApp();
    const { code, expiresAt } = await createLink();
    setNow(expiresAt - 1);
    expect(consume(code)).toBe(true);
    expect(consume(code)).toBe(false);
    expect((await status()).json()).toMatchObject({ linked: true, linkedAt: expiresAt - 1, pairing: null });
  });

  it("не выдаёт код для уже привязанного бота и не меняет первого владельца", async () => {
    const { createLink, link, consume, db } = await makeConfiguredApp();
    const { code } = await createLink();
    expect(consume(code, 101)).toBe(true);
    expect((await link()).statusCode).toBe(400);
    expect(consume(code, 202)).toBe(false);
    expect(getMeta(db, TELEGRAM_META.owner)).toBe("101");
    expect(getMeta(db, TELEGRAM_META.chat)).toBe("101");
  });

  it("отключает чат, сохраняет конфигурацию персонального бота и разрешает новую привязку", async () => {
    const { app, createLink, consume, telegramFetch } = await makeConfiguredApp();
    const { code } = await createLink();
    expect(consume(code)).toBe(true);
    const response = await app.inject({ method: "POST", url: `${prefix}/disconnect` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      provider: "personal", configured: true, linked: false, username: USERNAME, linkedAt: null, pairing: null
    });
    const next = await createLink();
    expect(consume(next.code, 202)).toBe(true);
    expect(telegramFetch).toHaveBeenCalledTimes(1);
  });

  it("отклоняет некорректные адреса Mini App и сохраняет ранее заданный HTTPS-адрес", async () => {
    const { app, status } = await makeConfiguredApp();
    const patch = (url: string) => app.inject({ method: "PATCH", url: `${prefix}/mini-app`, payload: { url } });
    const allowed = "https://console.example.test/panel";
    expect((await patch(allowed)).statusCode).toBe(200);
    for (const url of ["bad url", "http://console.example.test", `${allowed}?preview=1`, `${allowed}#panel`,
      "https://user:password@console.example.test"]) {
      expect((await patch(url)).statusCode).toBe(400);
    }
    expect((await status()).json()).toMatchObject({ miniAppUrl: allowed });
  });

  it("не допускает удалённое управление ботом и запросы через прокси", async () => {
    const { app, telegramFetch } = await makeApp();
    for (const address of [
      { remoteAddress: "192.0.2.10", headers: { host: "console.example.test" } },
      { remoteAddress: "127.0.0.1", headers: { host: "localhost", "x-forwarded-proto": "https" } }
    ]) {
      const response = await app.inject({
        ...address, method: "POST", url: `${prefix}/configure`, payload: { token: TOKEN_FIXTURE }
      });
      expect(response.statusCode).toBe(403);
      expect(response.body.includes(TOKEN_FIXTURE)).toBe(false);
    }
    expect(telegramFetch).not.toHaveBeenCalled();
  });

  it("возвращает 401 удалённым запросам без действующего запуска после включения Mini App", async () => {
    const { app, status } = await makeConfiguredApp();
    const remote = { remoteAddress: "192.0.2.10", headers: { host: "console.example.test" } };
    expect((await app.inject({ ...remote, url: "/api/stats" })).statusCode).toBe(200);
    const patch = await app.inject({
      method: "PATCH", url: `${prefix}/mini-app`, payload: { url: "https://console.example.test/panel" }
    });
    expect(patch.statusCode).toBe(200);
    const response = await app.inject({ ...remote, url: "/api/stats" });
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toMatch(/откройте пульт заново через Telegram/i);
    expect((await status()).statusCode).toBe(200);
  });

  it("не разрывает Mini App через 5 минут: выдаёт продлеваемую сессию", async () => {
    const { app, createLink, consume, setNow } = await makeConfiguredApp();
    const { code } = await createLink();
    consume(code, 101);
    const patch = await app.inject({
      method: "PATCH", url: `${prefix}/mini-app`, payload: { url: "https://console.example.test/panel" }
    });
    expect(patch.statusCode).toBe(200);
    const remote = { remoteAddress: "192.0.2.10", headers: { host: "console.example.test" } };

    // Свежий initData: пульт авторизуется и получает сессию.
    const initData = signInitData(Math.floor(NOW / 1000), 101);
    const first = await app.inject({
      ...remote, url: "/api/stats", headers: { ...remote.headers, "x-telegram-init-data": initData }
    });
    expect(first.statusCode).toBe(200);
    const session = first.headers["x-sweep-session"];
    expect(typeof session).toBe("string");

    // Через 10 минут initData уже просрочен, но сессия продолжает работать и продлевается.
    setNow(NOW + 10 * 60_000);
    const second = await app.inject({
      ...remote, url: "/api/stats", headers: { ...remote.headers, "x-sweep-session": session as string }
    });
    expect(second.statusCode).toBe(200);
    expect(second.headers["x-sweep-session"]).not.toBe(session);

    // Без запросов дольше 12 часов сессия истекает — нужно заново открыть пульт через /app.
    setNow(NOW + 10 * 60_000 + 12 * 3600_000 + 1000);
    const third = await app.inject({
      ...remote, url: "/api/stats",
      headers: { ...remote.headers, "x-sweep-session": second.headers["x-sweep-session"] as string }
    });
    expect(third.statusCode).toBe(401);
  });

  it("не возвращает фрагмент токена при ошибке разбора JSON", async () => {
    const { app, telegramFetch } = await makeApp();
    const response = await app.inject({
      method: "POST",
      url: `${prefix}/configure`,
      headers: { "content-type": "application/json" },
      payload: `{"token": ${TOKEN_FIXTURE}}`
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/Не удалось выполнить запрос Telegram/);
    expect(response.body.includes(TOKEN_MARKER)).toBe(false);
    expect(telegramFetch).not.toHaveBeenCalled();
  });
});
