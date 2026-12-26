import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, setMeta } from "../db";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { LISTING_REPORT_REASONS, type ListingReportDTO } from "../../shared/reports";
import {
  REPORT_CALLBACK_MAX_BYTES,
  buildListingReportNotificationMarkup,
  buildListingReportOwnerMarkup,
  formatAlertMessage,
  formatListingReportOwnerMessage,
  formatPriceDropDigestLine,
  formatPriceDropMessage,
  listingReportCommentCallback,
  listingReportMenuCallback,
  listingReportSubmitCallback,
  notifyOwnerListingReport,
  notifyTelegram,
  parseListingReportCallback,
  safeTelegramUrl,
  telegramConfigured
} from "./telegram";

function reportDTO(overrides: Partial<ListingReportDTO> = {}): ListingReportDTO {
  return {
    id: 7,
    listingId: "o-00001",
    userId: "43",
    telegramUserId: "43",
    username: "seller_kz",
    firstName: "Алиса",
    reason: "scam",
    comment: null,
    status: "open",
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    reviewedAt: null,
    reviewedBy: null,
    listing: {
      id: "o-00001",
      title: "iPhone 13 128GB",
      price: 150_000,
      city: "Алматы",
      url: "https://www.olx.kz/d/obyavlenie/abc.html",
      source: "olx",
      sellerName: "Продавец"
    },
    ...overrides
  };
}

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

  it("собирает и разбирает callback жалобы в пределах 64 байт", () => {
    expect(listingReportMenuCallback("o-00001")).toBe("rpt:o-00001");
    expect(listingReportSubmitCallback("o-00001", "scam")).toBe("rpt:scam:o-00001");
    expect(listingReportCommentCallback("o-00001", "irrelevant")).toBe("rptc:irrelevant:o-00001");
    for (const reason of LISTING_REPORT_REASONS) {
      const submit = listingReportSubmitCallback("o-00001", reason);
      const comment = listingReportCommentCallback("o-00001", reason);
      expect(submit).toBe(`rpt:${reason}:o-00001`);
      expect(comment).toBe(`rptc:${reason}:o-00001`);
      expect(Buffer.byteLength(submit!)).toBeLessThanOrEqual(REPORT_CALLBACK_MAX_BYTES);
      expect(Buffer.byteLength(comment!)).toBeLessThanOrEqual(REPORT_CALLBACK_MAX_BYTES);
    }
    expect(parseListingReportCallback("rpt:o-00001")).toEqual({ kind: "menu", listingId: "o-00001" });
    expect(parseListingReportCallback("rpt:scam:o-00001")).toEqual({
      kind: "submit",
      listingId: "o-00001",
      reason: "scam"
    });
    expect(parseListingReportCallback("rpt:badreason:o-00001")).toEqual({
      kind: "submit",
      listingId: "o-00001",
      reason: "badreason"
    });
    expect(parseListingReportCallback("rptc:spam:o-00001")).toEqual({
      kind: "comment",
      listingId: "o-00001",
      reason: "spam"
    });
    expect(parseListingReportCallback("rptc:spam:")).toBeNull();
    expect(parseListingReportCallback("menu")).toBeNull();
    expect(parseListingReportCallback("rpt:")).toBeNull();

    const exact = "x".repeat(48);
    expect(Buffer.byteLength(listingReportCommentCallback(exact, "irrelevant")!)).toBe(64);
    const tooLong = "x".repeat(49);
    expect(listingReportMenuCallback(tooLong)).toBeNull();
    expect(listingReportSubmitCallback(tooLong, "spam")).toBeNull();
    expect(listingReportCommentCallback(tooLong, "spam")).toBeNull();
    expect(buildListingReportNotificationMarkup(tooLong)).toBeNull();

    const markup = buildListingReportNotificationMarkup("o-00001");
    expect(markup?.inline_keyboard.flat()[0]).toMatchObject({
      text: "🚩 Пожаловаться",
      callback_data: "rpt:o-00001"
    });
  });

  it("formatListingReportOwnerMessage экранирует данные и показывает лот, причину, комментарий и автора", () => {
    const text = formatListingReportOwnerMessage(reportDTO({
      comment: "Просят предоплату <script> & 'срочно'",
      reason: "irrelevant",
      firstName: 'Алиса "A"',
      username: null,
      telegramUserId: "430043",
      listing: {
        id: "o-00001",
        title: 'iPhone <b>"Pro"</b>',
        price: 150_000,
        city: "Алматы <script>",
        url: "https://www.olx.kz/d/obyavlenie/abc.html",
        source: "olx",
        sellerName: "Продавец"
      }
    }));
    expect(text).toContain("Новая жалоба на объявление");
    expect(text).toContain("Лот: <b>iPhone &lt;b&gt;&quot;Pro&quot;&lt;/b&gt;</b> · 150 000 ₸ · Алматы &lt;script&gt;");
    expect(text).toContain("Причина: Не тот товар / не по теме");
    expect(text).toContain("Комментарий: Просят предоплату &lt;script&gt; &amp; &#39;срочно&#39;");
    expect(text).toContain("Автор: Алиса &quot;A&quot; (ID 430043)");
    expect(text).not.toContain("<script>");
    expect(text).not.toContain("<b>\"Pro\"</b>");

    const fallback = formatListingReportOwnerMessage(reportDTO({
      comment: null,
      username: null,
      firstName: null,
      telegramUserId: null,
      userId: "default",
      listing: null
    }), { created: false });
    expect(fallback).toContain("Жалоба обновлена");
    expect(fallback).toContain("o-00001 (не найден в каталоге)");
    expect(fallback).toContain("Комментарий: —");
    expect(fallback).toContain("профиль default");
  });

  it("buildListingReportOwnerMarkup добавляет только безопасные кнопки лота и HTTPS-админки", () => {
    const full = buildListingReportOwnerMarkup(reportDTO(), {
      adminUrl: "https://sweep.example/admin",
      listingUrl: "https://www.olx.kz/d/obyavlenie/abc.html"
    });
    expect(full?.inline_keyboard.flat()).toEqual([
      { text: "🔗 Открыть объявление", url: "https://www.olx.kz/d/obyavlenie/abc.html" },
      { text: "🛠 Жалобы в админке", web_app: { url: "https://sweep.example/admin" } }
    ]);
    expect(buildListingReportOwnerMarkup(reportDTO(), {
      adminUrl: "http://sweep.example/admin",
      listingUrl: "https://evil.example/phish"
    })).toBeNull();
    expect(buildListingReportOwnerMarkup(reportDTO({ listing: null }))).toBeNull();
  });

  it("notifyOwnerListingReport отправляет владельцу жалобу с кнопками и не раскрывает токен", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "secret-token";
    process.env.TELEGRAM_CHAT_ID = "12345";
    const db = openDb(":memory:");
    setMeta(db, K.mini, "https://sweep.example/");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await notifyOwnerListingReport(db, reportDTO({ comment: "Просят предоплату" }), {
        created: true
      });
      expect(result).toMatchObject({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.telegram.org/botsecret-token/sendMessage");
      const body = JSON.parse(String(init.body)) as {
        chat_id: string;
        text: string;
        reply_markup: { inline_keyboard: { text: string; url?: string; web_app?: { url: string } }[][] };
      };
      expect(body.chat_id).toBe("12345");
      expect(body.text).toContain("Новая жалоба на объявление");
      expect(body.text).toContain("iPhone 13 128GB");
      expect(body.text).toContain("Мошенничество или обман");
      expect(body.text).toContain("Комментарий: Просят предоплату");
      expect(body.text).toContain("Автор: @seller_kz (ID 43)");
      expect(body.text).not.toContain("secret-token");
      const buttons = body.reply_markup.inline_keyboard.flat();
      expect(buttons.some((b) => b.url === "https://www.olx.kz/d/obyavlenie/abc.html")).toBe(true);
      expect(buttons.some((b) => b.web_app?.url === "https://sweep.example/admin?tab=reports")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("notifyOwnerListingReport без настроенного Telegram не делает сетевых запросов", async () => {
    const db = openDb(":memory:");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(notifyOwnerListingReport(db, reportDTO())).resolves.toMatchObject({
        ok: false,
        error: "Telegram не настроен"
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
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

  it("notifyTelegram отправляет HTML-сообщение в боевом режиме и передаёт reply_markup только при наличии", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "secret-token";
    process.env.TELEGRAM_CHAT_ID = "12345";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(notifyTelegram("<b>ПЕРЕХВАТ</b>")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/botsecret-token/sendMessage");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as {
      chat_id: string;
      text: string;
      parse_mode: string;
      reply_markup?: unknown;
    };
    expect(body.chat_id).toBe("12345");
    expect(body.text).toBe("<b>ПЕРЕХВАТ</b>");
    expect(body.parse_mode).toBe("HTML");
    expect("reply_markup" in body).toBe(false);

    const replyMarkup = buildListingReportNotificationMarkup("o-00001");
    await expect(notifyTelegram("<b>x</b>", { replyMarkup })).resolves.toBe(true);
    const withMarkup = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)) as {
      reply_markup?: unknown;
    };
    expect(withMarkup.reply_markup).toEqual(replyMarkup);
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
