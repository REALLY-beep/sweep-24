import { describe, expect, it, vi } from "vitest";
import {
  KASPI_FUTURE_SKEW_MS,
  analyzeKaspiPublicPage,
  amountAppearsInText,
  checkKaspiPublicPage,
  classifyKaspiUrl,
  computeReceiptFingerprint,
  extractCurrencyAmounts,
  extractLabeledAmounts,
  extractReceiptDate,
  extractTextOperationIds,
  extractUrls,
  isOfficialKaspiHost,
  normalizeOperationId,
  parseKaspiAmount,
  parseKaspiReceipt,
  validateReceiptDate
} from "./kaspiReceipt";

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 11, 26, 9, 0, 0);

const RECEIPT_TEXT = [
  "АО Kaspi Bank",
  "Чек перевода",
  "Номер операции: 1234-5678-9012",
  "Сумма перевода: 4 500 ₸",
  "Дата операции: 26.12.2026 11:30"
].join("\n");

describe("Kaspi: номер операции, домены и суммы", () => {
  it("нормализует номер операции: верхний регистр, без пробелов/дефисов, 6..40 символов и хотя бы одна цифра", () => {
    expect(normalizeOperationId(" 1234-5678 9012 ")).toBe("123456789012");
    expect(normalizeOperationId("a1b2c3")).toBe("A1B2C3");
    expect(normalizeOperationId("ABCDEF")).toBeNull();
    expect(normalizeOperationId("12345")).toBeNull();
    expect(normalizeOperationId("1".repeat(41))).toBeNull();
    expect(normalizeOperationId("1234_5678")).toBeNull();
    expect(normalizeOperationId("КИРИЛЛИЦА123")).toBeNull();
    expect(normalizeOperationId(12345678)).toBeNull();
  });

  it("официальный Kaspi — только kaspi.kz и поддомены", () => {
    for (const host of ["kaspi.kz", "KASPI.KZ", "pay.kaspi.kz", "a.b.kaspi.kz", "kaspi.kz."]) {
      expect(isOfficialKaspiHost(host), host).toBe(true);
    }
    for (const host of ["evil.com", "kaspi.kz.evil.com", "evil-kaspi.kz", "notkaspi.kz", "kaspi.kz.ru", ""]) {
      expect(isOfficialKaspiHost(host), host).toBe(false);
    }
  });

  it("разбирает суммы в разных форматах и отклоняет мусор", () => {
    expect(parseKaspiAmount("4 500")).toBe(4500);
    expect(parseKaspiAmount("4\u00a0500,00")).toBe(4500);
    expect(parseKaspiAmount("4.500")).toBe(4500);
    expect(parseKaspiAmount("4,500")).toBe(4500);
    expect(parseKaspiAmount("4500")).toBe(4500);
    expect(parseKaspiAmount("1 234 567,25")).toBe(1234567);
    expect(parseKaspiAmount("4500.00")).toBe(4500);
    expect(parseKaspiAmount("1.234.567")).toBe(1234567);
    expect(parseKaspiAmount("4 500 ₸")).toBe(4500);
    expect(parseKaspiAmount("")).toBeNull();
    expect(parseKaspiAmount("₸")).toBeNull();
    expect(parseKaspiAmount("0")).toBeNull();
    expect(parseKaspiAmount("12,3456")).toBeNull();
    expect(parseKaspiAmount("1.2.3.4")).toBeNull();
    expect(parseKaspiAmount("1 000 000 000 000")).toBeNull();
    expect(parseKaspiAmount(4500)).toBeNull();
  });

  it("извлекает суммы рядом с подписями и валютными метками", () => {
    const text = "Сумма перевода: 4 500 ₸\nИтого к оплате: 5 000 ₸";
    expect(extractLabeledAmounts(text)).toEqual([4500, 5000]);
    expect(extractCurrencyAmounts(text)).toEqual([4500, 5000]);
    expect(extractLabeledAmounts("Amount: 1234.00")).toEqual([1234]);
    expect(extractLabeledAmounts("Всего покупок 3")).toEqual([]);
    expect(extractCurrencyAmounts("к оплате 1 200 тг., зачислено 1 200 KZT и 1 200 тенге")).toEqual([
      1200, 1200, 1200
    ]);
    expect(extractCurrencyAmounts("Kaspi Gold 1 200")).toEqual([]);
  });

  it("amountAppearsInText учитывает пробелы, запятые и копейки, но не подстроки чисел", () => {
    expect(amountAppearsInText("Сумма: 4 500 ₸", 4500)).toBe(true);
    expect(amountAppearsInText("Сумма: 4500", 4500)).toBe(true);
    expect(amountAppearsInText("Сумма: 4,500.00 ₸", 4500)).toBe(true);
    expect(amountAppearsInText("Сумма: 4\u00a0500", 4500)).toBe(true);
    expect(amountAppearsInText("Сумма: 45 000 ₸", 4500)).toBe(false);
    expect(amountAppearsInText("Сумма: 45001 ₸", 4500)).toBe(false);
    expect(amountAppearsInText("Сумма: 4 501 ₸", 4500)).toBe(false);
  });
});

describe("Kaspi: даты и срок чека", () => {
  it("разбирает ISO с зоной, локальное время Казахстана (UTC+5) и даты DD.MM.YY", () => {
    expect(extractReceiptDate("Дата: 2026-12-26T06:30:00Z")).toBe(Date.UTC(2026, 11, 26, 6, 30));
    expect(extractReceiptDate("Дата: 2026-12-26T11:30:00+05:00")).toBe(Date.UTC(2026, 11, 26, 6, 30));
    expect(extractReceiptDate("Дата: 2026-12-26 11:30")).toBe(Date.UTC(2026, 11, 26, 6, 30));
    expect(extractReceiptDate("Дата операции: 26.12.2026 11:30")).toBe(Date.UTC(2026, 11, 26, 6, 30));
    expect(extractReceiptDate("Операция 26/12/26, 11:30:15")).toBe(Date.UTC(2026, 11, 26, 6, 30, 15));
    expect(extractReceiptDate("05.01.27")).toBe(Date.UTC(2027, 0, 5, 7, 0));
    // Год 1970..1999 вне окна приёма чека.
    expect(extractReceiptDate("05.01.99")).toBeNull();
  });

  it("отбрасывает несуществующие даты и выбирает подписанную дату раньше прочих", () => {
    expect(extractReceiptDate("31.02.2026 10:00")).toBeNull();
    expect(extractReceiptDate("32.01.2026")).toBeNull();
    expect(extractReceiptDate("Просто текст без даты")).toBeNull();
    expect(
      extractReceiptDate("Оплата 01.12.2026. Дата операции: 26.12.2026 11:30")
    ).toBe(Date.UTC(2026, 11, 26, 6, 30));
  });

  it("validateReceiptDate: свежий чек — ok, старый/будущий — invalid, без даты — missing", () => {
    expect(validateReceiptDate(null, NOW)).toBe("missing");
    expect(validateReceiptDate(Number.NaN, NOW)).toBe("missing");
    expect(validateReceiptDate(NOW - 29 * DAY, NOW)).toBe("ok");
    expect(validateReceiptDate(NOW - 31 * DAY, NOW)).toBe("invalid");
    expect(validateReceiptDate(NOW + KASPI_FUTURE_SKEW_MS - 1000, NOW)).toBe("ok");
    expect(validateReceiptDate(NOW + KASPI_FUTURE_SKEW_MS + 1000, NOW)).toBe("invalid");
    expect(validateReceiptDate(NOW - 5 * DAY, NOW, 3)).toBe("invalid");
  });
});

describe("Kaspi: номера операций из текста и ссылки", () => {
  it("извлекает номера операций по подписям и убирает повторы", () => {
    const text = "Номер операции: 1234-5678-9012\nOperation ID: TXN-77-ABC\nID операции: 555666777\nНомер операции: 123456789012";
    expect(extractTextOperationIds(text)).toEqual(["123456789012", "TXN77ABC", "555666777"]);
    expect(extractTextOperationIds("Номер операции: 12")).toEqual([]);
    expect(extractTextOperationIds("просто текст 123456789")).toEqual([]);
  });

  it("classifyKaspiUrl: официальный, неофициальный «kaspi»-домен и прочие", () => {
    expect(classifyKaspiUrl("https://kaspi.kz/receipt/1234567890")).toMatchObject({
      official: true,
      suspicious: false
    });
    expect(classifyKaspiUrl("https://pay.kaspi.kz/check?id=1234567890")).toMatchObject({
      official: true,
      suspicious: false
    });
    // http и логин/пароль в официальном URL не считаются подделкой, но и не используются.
    expect(classifyKaspiUrl("http://kaspi.kz/receipt/1234567890")).toMatchObject({
      official: false,
      suspicious: false
    });
    expect(classifyKaspiUrl("https://user:pass@kaspi.kz/receipt/1234567890")).toMatchObject({
      official: false,
      suspicious: false
    });
    for (const link of [
      "https://kaspi.kz.evil.example/receipt/1",
      "https://fakekaspi.com/r/1",
      "https://kaspi@evil.example/receipt/1",
      "https://evil.example/kaspi/receipt",
      "kaspi.kz/receipt/1234567890"
    ]) {
      // «kaspi» в пути обычного домена не считается подделкой.
      const expected = link === "https://evil.example/kaspi/receipt";
      expect(classifyKaspiUrl(link).suspicious, link).toBe(!expected);
      expect(classifyKaspiUrl(link).official, link).toBe(false);
    }
    expect(classifyKaspiUrl("https://example.com/receipt/123")).toMatchObject({
      official: false,
      suspicious: false
    });
  });

  it("extractUrls находит полные ссылки и «голые» kaspi-домены, убирая хвостовую пунктуацию и дубли", () => {
    const text =
      "Чек: https://kaspi.kz/receipt/1234567890). Ещё https://example.com/x и pay.kaspi.kz/check?id=777888999; " +
      "повтор https://kaspi.kz/receipt/1234567890";
    expect(extractUrls(text)).toEqual([
      "https://kaspi.kz/receipt/1234567890",
      "https://example.com/x",
      "https://pay.kaspi.kz/check?id=777888999"
    ]);
  });
});

describe("Kaspi: офлайн-разбор чека", () => {
  it("разбирает текстовый чек: номер операции, сумма, дата и отпечаток", () => {
    const parsed = parseKaspiReceipt({ text: RECEIPT_TEXT });
    expect(parsed.operationId).toBe("123456789012");
    expect(parsed.amountKzt).toBe(4500);
    expect(parsed.receiptDate).toBe(Date.UTC(2026, 11, 26, 6, 30));
    expect(parsed.urls).toEqual([]);
    expect(parsed.officialUrls).toEqual([]);
    expect(parsed.suspiciousUrl).toBeNull();
    expect(parsed.publicUrl).toBeNull();
    expect(parsed.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(parseKaspiReceipt({ text: `  ${RECEIPT_TEXT}  ` }).operationId).toBe("123456789012");
  });

  it("берёт номер операции и публичную ссылку из официального URL", () => {
    const parsed = parseKaspiReceipt({ url: "https://kaspi.kz/receipt/123456789012?utm=1" });
    expect(parsed.operationId).toBe("123456789012");
    expect(parsed.publicUrl).toBe("https://kaspi.kz/receipt/123456789012?utm=1");
    expect(parsed.officialUrls).toEqual(["https://kaspi.kz/receipt/123456789012?utm=1"]);
    expect(parsed.amountKzt).toBeNull();
    expect(parsed.receiptDate).toBeNull();

    const query = parseKaspiReceipt({ url: "https://pay.kaspi.kz/pay?operationId=987-654-321" });
    expect(query.operationId).toBe("987654321");
    expect(query.publicUrl).toBe("https://pay.kaspi.kz/pay?operationId=987-654-321");

    const short = parseKaspiReceipt({ url: "https://kaspi.kz/receipts/987654321" });
    expect(short.operationId).toBe("987654321");
  });

  it("объединяет текст и ссылку, предпочитая номер из публичной ссылки", () => {
    const parsed = parseKaspiReceipt({
      text: `${RECEIPT_TEXT}\nСсылка: https://kaspi.kz/receipt/999999999999`,
      url: "https://pay.kaspi.kz/pay?operationId=111222333"
    });
    expect(parsed.operationId).toBe("999999999999");
    expect(parsed.publicUrl).toBe("https://kaspi.kz/receipt/999999999999");
    expect(parsed.officialUrls).toHaveLength(2);
    expect(parsed.amountKzt).toBe(4500);
    expect(parsed.suspiciousUrl).toBeNull();
  });

  it("помечает неофициальный «kaspi»-домен как подозрительный и не использует его", () => {
    const parsed = parseKaspiReceipt({
      text: "Чек Kaspi: https://kaspi.kz.evil.example/receipt/123456789012\nСумма: 4 500 ₸"
    });
    expect(parsed.suspiciousUrl).toBe("https://kaspi.kz.evil.example/receipt/123456789012");
    expect(parsed.officialUrls).toEqual([]);
    expect(parsed.publicUrl).toBeNull();
    expect(parsed.operationId).toBeNull();
    expect(parsed.amountKzt).toBe(4500);
  });

  it("не считает публичной страницей корень официального сайта без пути", () => {
    const parsed = parseKaspiReceipt({ text: "Откройте https://kaspi.kz и найдите чек" });
    expect(parsed.officialUrls).toEqual(["https://kaspi.kz"]);
    expect(parsed.publicUrl).toBeNull();
  });

  it("computeReceiptFingerprint: явный отпечаток важнее, текст канонизируется, файл учитывается", () => {
    expect(computeReceiptFingerprint({})).toBeNull();
    expect(computeReceiptFingerprint({ fingerprint: "  my   fp  " })).toBe(
      computeReceiptFingerprint({ fingerprint: "my fp", text: "другое" })
    );
    expect(computeReceiptFingerprint({ text: "  Чек   KASPI \n 123 " })).toBe(
      computeReceiptFingerprint({ text: "чек kaspi 123" })
    );
    expect(computeReceiptFingerprint({ text: "чек kaspi 123" })).not.toBe(
      computeReceiptFingerprint({ text: "чек kaspi 124" })
    );
    expect(computeReceiptFingerprint({ url: "https://kaspi.kz/receipt/123456" })).toBe(
      computeReceiptFingerprint({ url: "HTTPS://KASPI.KZ/receipt/123456" })
    );
    const file = computeReceiptFingerprint({
      fileId: "AgACAgIAA",
      fileName: "receipt.pdf",
      mimeType: "application/pdf"
    });
    expect(file).toMatch(/^[0-9a-f]{64}$/);
    expect(file).not.toBe(computeReceiptFingerprint({ fileId: "AgACAgIAA2", fileName: "receipt.pdf" }));
    expect(file).not.toBe(computeReceiptFingerprint({ fileId: "AgACAgIAA", fileName: "receipt.pdf", mimeType: "image/jpeg" }));
  });
});

describe("Kaspi: проверка публичной страницы", () => {
  const expected = { operationId: "1234567890", amountKzt: 4500 };
  const page = (body: string): string => `<html><body>${body}</body></html>`;

  it("analyzeKaspiPublicPage: подтверждает номер операции и сумму", () => {
    expect(
      analyzeKaspiPublicPage(
        page("<h1>Чек Kaspi</h1><div>Номер операции: 1234 5678 90</div><div>Сумма: 4 500 ₸</div>"),
        expected
      )
    ).toEqual({ status: "verified", detail: "номер операции подтверждён" });
    // Сумма может быть записана без валютной метки/с копейками.
    expect(analyzeKaspiPublicPage(page("<p>1234567890 — 4,500.00 KZT</p>"), expected).status).toBe("verified");
  });

  it("analyzeKaspiPublicPage: фиксирует несовпадение суммы, чужой операции и «чек не найден»", () => {
    const wrongAmount = analyzeKaspiPublicPage(
      page("<div>Номер операции: 1234567890</div><div>Сумма: 5 000 ₸</div>"),
      expected
    );
    expect(wrongAmount.status).toBe("mismatch");

    const otherOperation = analyzeKaspiPublicPage(page("<div>Номер операции: ZZZ999888</div>"), expected);
    expect(otherOperation).toEqual({
      status: "mismatch",
      detail: "на публичной странице другой номер операции"
    });

    expect(analyzeKaspiPublicPage(page("<div>Чек не найден</div>"), expected)).toEqual({
      status: "mismatch",
      detail: "публичная страница сообщает, что чек не найден"
    });
    expect(analyzeKaspiPublicPage(page("<div>Receipt not found</div>"), expected).status).toBe("mismatch");
  });

  it("analyzeKaspiPublicPage: без подтверждения — unverified, без номера для сверки — unverified", () => {
    expect(analyzeKaspiPublicPage(page("<div>Kaspi Gold</div>"), expected).status).toBe("unverified");
    expect(analyzeKaspiPublicPage(page(""), expected).status).toBe("unverified");
    expect(analyzeKaspiPublicPage(page("<div>1234567890</div>"), { operationId: null, amountKzt: 4500 })).toEqual({
      status: "unverified",
      detail: "нет номера операции для сверки"
    });
  });

  it("checkKaspiPublicPage: загружает официальную страницу и сверяет данные", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(page("<div>Номер операции: 1234567890</div><div>Сумма: 4 500 ₸</div>"), {
        status: 200,
        headers: { "content-type": "text/html" }
      })
    ) as unknown as typeof fetch;
    const res = await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, fetchImpl);
    expect(res).toEqual({ status: "verified", detail: "номер операции подтверждён" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://kaspi.kz/receipt/1234567890");
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(init.headers).toMatchObject({ "user-agent": "SWEEP24-ReceiptCheck/1.0" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("checkKaspiPublicPage: следует официальному редиректу и отклоняет редирект на чужой домен", async () => {
    const calls: string[] = [];
    const officialFetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      if (calls.length === 1) {
        return new Response(null, { status: 302, headers: { location: "/receipt/final/1234567890" } });
      }
      return new Response(page("<div>1234567890 Челябинск 4 500 ₸</div>"), { status: 200 });
    }) as typeof fetch;
    const ok = await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, officialFetch);
    expect(ok.status).toBe("verified");
    expect(calls).toEqual([
      "https://kaspi.kz/receipt/1234567890",
      "https://kaspi.kz/receipt/final/1234567890"
    ]);

    const evilFetch = (async () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/receipt" } })) as typeof fetch;
    const bad = await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, evilFetch);
    expect(bad).toEqual({ status: "mismatch", detail: "редирект на неофициальный домен" });
  });

  it("checkKaspiPublicPage: сетевые/HTTP-ошибки и плохие ссылки дают unverified, неофициальный URL — mismatch", async () => {
    const never = vi.fn() as unknown as typeof fetch;
    expect(await checkKaspiPublicPage("не ссылка", expected, never)).toEqual({
      status: "unverified",
      detail: "некорректная ссылка"
    });
    expect(await checkKaspiPublicPage("https://evil.example/receipt/123", expected, never)).toEqual({
      status: "mismatch",
      detail: "ссылка ведёт на неофициальный домен"
    });
    expect((never as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

    const throwing = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    expect((await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, throwing)).status).toBe(
      "unverified"
    );

    const notFound = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    expect(await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, notFound)).toEqual({
      status: "unverified",
      detail: "публичная страница вернула HTTP 404"
    });

    const emptyRedirect = (async () => new Response(null, { status: 302 })) as typeof fetch;
    expect((await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, emptyRedirect)).status).toBe(
      "unverified"
    );

    const tooManyRedirects = (async () =>
      new Response(null, { status: 302, headers: { location: "/again" } })) as typeof fetch;
    const loop = await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, tooManyRedirects);
    expect(loop.status).toBe("unverified");
    expect((tooManyRedirects as unknown as ReturnType<typeof vi.fn>)).toBeDefined();

    const huge = (async () =>
      new Response("x", { status: 200, headers: { "content-length": String(600 * 1024) } })) as typeof fetch;
    expect(await checkKaspiPublicPage("https://kaspi.kz/receipt/1234567890", expected, huge)).toEqual({
      status: "unverified",
      detail: "публичная страница слишком большая"
    });
  });
});
