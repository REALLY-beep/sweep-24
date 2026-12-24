import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatAlertMessage,
  formatPriceDropDigestLine,
  formatPriceDropMessage,
  notifyTelegram,
  safeTelegramUrl,
  telegramConfigured
} from "./telegram";

const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Telegram-уведомления", () => {
  it("safeTelegramUrl пропускает только https-ссылки на olx.kz", () => {
    expect(safeTelegramUrl("https://www.olx.kz/d/obyavlenie/abc-ID1.html")).toBe(
      "https://www.olx.kz/d/obyavlenie/abc-ID1.html"
    );
    expect(safeTelegramUrl("https://olx.kz/d/x")).toBe("https://olx.kz/d/x");
    expect(safeTelegramUrl("http://www.olx.kz/d/x")).toBeNull();
    expect(safeTelegramUrl("https://olx.kz.evil.example/d/x")).toBeNull();
    expect(safeTelegramUrl("https://evil.example/?next=olx.kz")).toBeNull();
    expect(safeTelegramUrl("javascript:alert(1)")).toBeNull();
    expect(safeTelegramUrl("not a url")).toBeNull();
  });

  it("formatAlertMessage экранирует HTML и кавычки в атрибуте ссылки", () => {
    const msg = formatAlertMessage({
      title: 'iPhone 13 <b>"Pro"</b> & \'чехол\'',
      price: 250000,
      city: "Алматы <script>",
      discountPct: 21.5,
      verdict: "deal",
      url: 'https://www.olx.kz/d/x?q="><script>alert(1)</script>',
      score: 78
    });
    expect(msg).toContain("&lt;b&gt;");
    expect(msg).toContain("&quot;Pro&quot;");
    expect(msg).toContain("&amp;");
    expect(msg).toContain("&#39;чехол&#39;");
    expect(msg).toContain("Алматы &lt;script&gt;");
    expect(msg).not.toContain("<script>");
    expect(msg).toContain("+21.5% к рынку");
    expect(msg).toContain("Скор: 78/100");
    const hrefMatch = msg.match(/<a href="([^"]+)">/);
    expect(hrefMatch).not.toBeNull();
    expect(hrefMatch![1]).not.toContain('"');
    expect(hrefMatch![1]).not.toContain("<");
  });

  it("formatAlertMessage не вставляет ссылку на сторонний или небезопасный URL", () => {
    const base = { title: "iPhone 13", price: 250000, city: "Алматы", discountPct: 12, verdict: "fair", score: 50 };
    for (const url of ["http://www.olx.kz/d/x", "https://evil.example/d/x", "javascript:alert(1)"]) {
      const msg = formatAlertMessage({ ...base, url });
      expect(msg, url).not.toContain("<a href=");
    }
    const noDiscount = formatAlertMessage({ ...base, discountPct: null, url: "https://www.olx.kz/d/x" });
    expect(noDiscount).toContain("без рыночной оценки");
  });

  it("formatPriceDropMessage экранирует данные, показывает старую и новую цену, разницу и процент", () => {
    const msg = formatPriceDropMessage({
      title: 'iPhone 13 <b>"Pro"</b> & \'чехол\'',
      oldPrice: 250_000,
      price: 200_000,
      city: "Алматы <script>",
      discountPct: 12.5,
      verdict: "deal",
      url: 'https://www.olx.kz/d/x?q="><script>alert(1)</script>',
      score: 78
    });
    expect(msg).toContain("<b>▼ ЦЕНА СНИЖЕНА</b>");
    expect(msg).toContain("Алматы &lt;script&gt;");
    expect(msg).toContain("iPhone 13 &lt;b&gt;&quot;Pro&quot;&lt;/b&gt; &amp; &#39;чехол&#39;");
    expect(msg).not.toContain("<script>");
    expect(msg).toContain("<s>250 000 ₸</s> → <b>200 000 ₸</b>");
    expect(msg).toContain("−50 000 ₸ (−20.0%)");
    expect(msg).toContain("К рынку: +12.5%");
    expect(msg).toContain("Скор: 78/100");
    const href = msg.match(/<a href="([^"]+)">/);
    expect(href).not.toBeNull();
    expect(href![1]).not.toContain('"');
    expect(href![1]).not.toContain("<");
  });

  it("formatPriceDropMessage без оценки и без безопасной ссылки не ломается; DEMO скрывает ссылку", () => {
    const base = {
      title: "iPhone 13",
      oldPrice: 150_000,
      price: 120_000,
      city: "Алматы",
      discountPct: null,
      verdict: "unknown",
      url: "https://evil.example/x",
      score: null
    };
    const msg = formatPriceDropMessage(base);
    expect(msg).toContain("без оценки");
    expect(msg).not.toContain("<a href=");
    expect(msg).not.toContain("Скор:");
    expect(msg).toContain("−30 000 ₸ (−20.0%)");

    const demo = formatPriceDropMessage(
      { ...base, discountPct: -5, url: "https://www.olx.kz/d/x", score: 50 },
      { demo: true }
    );
    expect(demo).toContain("<b>DEMO</b>");
    expect(demo).toContain("К рынку: -5.0%");
    expect(demo).not.toContain("<a href=");
    expect(demo).not.toContain("olx.kz");

    const emptyOld = formatPriceDropMessage({ ...base, oldPrice: 0, price: 100, discountPct: 0 });
    expect(emptyOld).toContain("−0.0%");
  });

  it("formatPriceDropDigestLine компактно показывает снижение и соблюдает DEMO/ссылку", () => {
    const line = formatPriceDropDigestLine({
      title: "iPhone 13 <Pro>",
      oldPrice: 250_000,
      price: 200_000,
      city: "Алматы",
      discountPct: 12.5,
      verdict: "deal",
      url: "https://www.olx.kz/d/x?a=1&b=2"
    });
    expect(line).toContain("▼");
    expect(line).toContain("iPhone 13 &lt;Pro&gt;");
    expect(line).toContain("<s>250 000</s> → 200 000 ₸");
    expect(line).toContain("к рынку +12.5%");
    expect(line).toContain('<a href="https://www.olx.kz/d/x?a=1&amp;b=2">открыть</a>');

    const suspicious = formatPriceDropDigestLine(
      {
        title: "iPhone 13",
        oldPrice: 100_000,
        price: 80_000,
        city: "Алматы",
        discountPct: -30,
        verdict: "suspicious",
        url: "https://evil.example/x"
      },
      { demo: true }
    );
    expect(suspicious).toContain("⚠");
    expect(suspicious).toContain("к рынку -30.0%");
    expect(suspicious).not.toContain("<a href=");
    expect(suspicious).not.toContain("evil.example");

    const noDiscount = formatPriceDropDigestLine({
      title: "iPhone 13",
      oldPrice: 100_000,
      price: 90_000,
      city: "Алматы",
      discountPct: null,
      verdict: "unknown",
      url: "https://www.olx.kz/d/x"
    });
    expect(noDiscount).not.toContain("к рынку");
  });

  it("демо-сообщение помечено DEMO и не содержит внешней ссылки", () => {
    const msg = formatAlertMessage(
      {
        title: "iPhone 13",
        price: 250000,
        city: "Алматы",
        discountPct: 21.5,
        verdict: "deal",
        url: "https://www.olx.kz/d/x",
        score: 78
      },
      { demo: true }
    );
    expect(msg).toContain("<b>DEMO</b>");
    expect(msg).not.toContain("<a href=");
    expect(msg).not.toContain("olx.kz");
  });

  it("в демо-режиме Telegram выключен по умолчанию и включается только явным флагом", () => {
    expect(telegramConfigured("olx")).toBe(false);
    expect(telegramConfigured("demo")).toBe(false);
    process.env.TELEGRAM_BOT_TOKEN = "token";
    process.env.TELEGRAM_CHAT_ID = "chat";
    expect(telegramConfigured("olx")).toBe(true);
    expect(telegramConfigured("demo")).toBe(false);
    process.env.TELEGRAM_ALLOW_DEMO = "yes";
    expect(telegramConfigured("demo")).toBe(false);
    process.env.TELEGRAM_ALLOW_DEMO = "1";
    expect(telegramConfigured("demo")).toBe(true);
    process.env.TELEGRAM_ALLOW_DEMO = "TRUE";
    expect(telegramConfigured("demo")).toBe(true);
  });

  it("notifyTelegram не делает сетевых запросов в демо-режиме без разрешения", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "token";
    process.env.TELEGRAM_CHAT_ID = "chat";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(notifyTelegram("<b>DEMO</b> x", { demo: true })).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("notifyTelegram отправляет HTML-сообщение в боевом режиме", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "secret-token";
    process.env.TELEGRAM_CHAT_ID = "12345";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(notifyTelegram("<b>ПЕРЕХВАТ</b>")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/botsecret-token/sendMessage");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as { chat_id: string; text: string; parse_mode: string };
    expect(body.chat_id).toBe("12345");
    expect(body.text).toBe("<b>ПЕРЕХВАТ</b>");
    expect(body.parse_mode).toBe("HTML");
  });

  it("notifyTelegram повторяет запрос при 429 и дочитывает тело ответа", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "secret-token";
    process.env.TELEGRAM_CHAT_ID = "12345";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, description: "Too Many Requests" }), {
          status: 429,
          headers: { "retry-after": "0" }
        })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(notifyTelegram("x")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("notifyTelegram логирует ошибку доставки без токена и возвращает false", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "very-secret-token";
    process.env.TELEGRAM_CHAT_ID = "12345";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: false, description: "Bad token very-secret-token" }), { status: 401 })
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(notifyTelegram("x")).resolves.toBe(false);
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("HTTP 401");
    expect(logged).not.toContain("very-secret-token");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockRejectedValueOnce(new Error("network down"));
    await expect(notifyTelegram("x")).resolves.toBe(false);
  });
});
