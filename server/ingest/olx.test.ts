import { describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../db";
import { parseQuery } from "../domain/normalize";
import { checkQueryWatchlists } from "../services/queryWatch";
import { activateSubscription } from "../services/subscriptions";
import {
  OlxBlockedError,
  OlxKzAdapter,
  OlxResponseError,
  computeDiscoveryLatencyMs,
  extractRamFromText,
  extractStorageFromText,
  parseFormattedPriceLabel,
  parseOlxApiBatch,
  pollOlxOnce,
  validRefreshedAt
} from "./olx";

const NOW = 1_800_000_000_000;
const API = "https://www.olx.kz/api/v1/offers/";

function makeOffer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 101,
    url: "https://www.olx.kz/d/obyavlenie/iphone-13-ID101.html",
    title: "iPhone 13 128GB",
    description: "<p>Состояние хорошее, всё работает, без дефектов</p>",
    created_time: new Date(NOW - 60_000).toISOString(),
    last_refresh_time: new Date(NOW - 30_000).toISOString(),
    status: "active",
    params: [
      { key: "price", value: { value: 250000, currency: "KZT", label: "250 000 тг.", negotiable: false } },
      { key: "capacity", value: { label: "128 ГБ" } }
    ],
    location: { city: { name: "Алматы" }, region: { name: "Алматинская область" } },
    user: { name: "Нурлан", created: new Date(NOW - 400 * 24 * 3600 * 1000).toISOString() },
    photos: [{ url: "https://example.invalid/photo.jpg" }],
    promotion: { top_ad: false },
    ...overrides
  };
}

function payloadWith(offers: Record<string, unknown>[], organic?: number[]) {
  return {
    data: offers,
    metadata: organic ? { source: { organic } } : undefined
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function singleOrganic(offer: Record<string, unknown>) {
  return { data: [offer], metadata: { source: { organic: [0], promoted: [] } } };
}

describe("парсер цены и памяти OLX", () => {
  it("parseFormattedPriceLabel понимает целые форматы и отклоняет неоднозначные", () => {
    expect(parseFormattedPriceLabel("250 000 тг.")).toBe(250000);
    expect(parseFormattedPriceLabel("250,000 ₸")).toBe(250000);
    expect(parseFormattedPriceLabel("120\u00a0000 тенге")).toBe(120000);
    expect(parseFormattedPriceLabel("1 000 000 ₸")).toBe(1000000);
    expect(parseFormattedPriceLabel("29990 тг")).toBe(29990);
    expect(parseFormattedPriceLabel("0.3")).toBeNull();
    expect(parseFormattedPriceLabel("1,5")).toBeNull();
    expect(parseFormattedPriceLabel("12 34")).toBeNull();
    expect(parseFormattedPriceLabel("abc")).toBeNull();
    expect(parseFormattedPriceLabel("0")).toBeNull();
    expect(parseFormattedPriceLabel("250.000")).toBeNull();
    expect(parseFormattedPriceLabel("12,345,67")).toBeNull();
  });

  it("extractStorageFromText не считает 5G/4G объёмом памяти", () => {
    expect(extractStorageFromText("Samsung Galaxy S23 5G")).toBeNull();
    expect(extractStorageFromText("iphone 15 pro 5g")).toBeNull();
    expect(extractStorageFromText("Samsung Galaxy S23 5G 256GB")).toBe(256);
    expect(extractStorageFromText("8/256")).toBe(256);
    expect(extractStorageFromText("6гб/128")).toBe(128);
    expect(extractStorageFromText("1 ТБ")).toBe(1024);
    expect(extractStorageFromText("4G LTE 64 ГБ")).toBe(64);
  });

  it("пары ОЗУ/память согласованы между хранилищем и ОЗУ", () => {
    expect(extractStorageFromText("Pixel 8 8gb/128gb")).toBe(128);
    expect(extractStorageFromText("Redmi Note 13 Pro 8+256")).toBe(256);
    expect(extractStorageFromText("6гб/128")).toBe(128);
    expect(extractStorageFromText("Samsung S23 5G 8 ГБ ОЗУ")).toBeNull();
    expect(extractStorageFromText("256 ГБ")).toBe(256);
    expect(extractRamFromText("Pixel 8 8gb/128gb", 128)).toBe(8);
    expect(extractRamFromText("Pixel 8 8gb/128gb", 256)).toBeNull();
    expect(extractRamFromText("6гб/128", null)).toBe(6);
    expect(extractRamFromText("просто телефон", 128)).toBeNull();
  });
});

describe("перехват после обновления OLX: расчёт", () => {
  it("validRefreshedAt отклоняет отсутствующее, неположительное, будущее и нечисловое время", () => {
    expect(validRefreshedAt(NOW - 1000, NOW)).toBe(NOW - 1000);
    expect(validRefreshedAt(NOW, NOW)).toBe(NOW);
    expect(validRefreshedAt(NOW + 1, NOW)).toBeNull();
    expect(validRefreshedAt(0, NOW)).toBeNull();
    expect(validRefreshedAt(-1, NOW)).toBeNull();
    expect(validRefreshedAt(null, NOW)).toBeNull();
    expect(validRefreshedAt(undefined, NOW)).toBeNull();
    expect(validRefreshedAt(Number.NaN, NOW)).toBeNull();
    expect(validRefreshedAt(Number.POSITIVE_INFINITY, NOW)).toBeNull();
    expect(validRefreshedAt(NOW - 1000, Number.NaN)).toBeNull();
  });

  it("computeDiscoveryLatencyMs возвращает разницу или null, а не ложный ноль", () => {
    expect(computeDiscoveryLatencyMs(NOW - 30_000, NOW)).toBe(30_000);
    expect(computeDiscoveryLatencyMs(NOW, NOW)).toBe(0);
    expect(computeDiscoveryLatencyMs(NOW + 1, NOW)).toBeNull();
    expect(computeDiscoveryLatencyMs(null, NOW)).toBeNull();
    expect(computeDiscoveryLatencyMs(undefined, NOW)).toBeNull();
    expect(computeDiscoveryLatencyMs(0, NOW)).toBeNull();
    expect(computeDiscoveryLatencyMs(-5, NOW)).toBeNull();
    expect(computeDiscoveryLatencyMs(Number.NaN, NOW)).toBeNull();
    expect(computeDiscoveryLatencyMs(NOW - 1000, Number.NaN)).toBeNull();
  });
});

describe("parseOlxApiBatch: конверт и органические выдачи", () => {
  it("отклоняет неожиданный конверт вместо записи успешного пустого обхода", () => {
    for (const bad of [null, undefined, [], "x", 42, {}, { data: null }, { data: {} }, { data: "nope" }, { error: "bad" }]) {
      expect(() => parseOlxApiBatch(bad, NOW), JSON.stringify(bad)).toThrow(OlxResponseError);
    }
  });

  it("пустой массив data — валидная пустая лента", () => {
    const batch = parseOlxApiBatch({ data: [] }, NOW);
    expect(batch.offers).toEqual([]);
    expect(batch.organicCount).toBe(0);
    expect(batch.promotedCount).toBe(0);
  });

  it("явный organic: [] авторитетен и не возвращает промо через фолбэк", () => {
    const promo = makeOffer({ id: 1, promotion: { top_ad: true } });
    const batch = parseOlxApiBatch({ data: [promo], metadata: { source: { organic: [] } } }, NOW);
    expect(batch.offers).toEqual([]);
    expect(batch.organicCount).toBe(0);
    expect(batch.promotedCount).toBe(1);
  });

  it("organic-индексы выбирают только органические объявления, promoted исключаются", () => {
    const a = makeOffer({ id: 1, title: "iPhone 13 128GB" });
    const promo = makeOffer({ id: 2, title: "iPhone 13 Pro 256GB", promotion: { top_ad: true } });
    const b = makeOffer({ id: 3, title: "iPhone 14 128GB" });

    const selected = parseOlxApiBatch({ data: [a, promo, b], metadata: { source: { organic: [0, 2] } } }, NOW);
    expect(selected.offers.map((o) => o.externalId)).toEqual(["1", "3"]);
    expect(selected.organicCount).toBe(2);
    expect(selected.promotedCount).toBe(1);

    const byPromoted = parseOlxApiBatch({ data: [a, promo, b], metadata: { source: { promoted: [1] } } }, NOW);
    expect(byPromoted.offers.map((o) => o.externalId)).toEqual(["1", "3"]);

    const fallback = parseOlxApiBatch({ data: [a, promo, b] }, NOW);
    expect(fallback.offers.map((o) => o.externalId)).toEqual(["1", "3"]);
  });

  it("дубли внешних id внутри выдачи не дублируются", () => {
    const first = makeOffer({ id: 7 });
    const duplicate = makeOffer({ id: 7, title: "iPhone 13 128GB duplicate" });
    const batch = parseOlxApiBatch({ data: [first, duplicate], metadata: { source: { organic: [0, 1] } } }, NOW);
    expect(batch.offers).toHaveLength(1);
  });

  it("считает пропуски: старые, без цены, неактивные, чужая валюта, битые", () => {
    const stale = makeOffer({ id: 1, created_time: new Date(NOW - 48 * 3600 * 1000).toISOString() });
    const noPrice = makeOffer({ id: 2, params: [{ key: "price", value: { value: 0, currency: "KZT", label: "0 тг" } }] });
    const inactive = makeOffer({ id: 3, status: "removed" });
    const usd = makeOffer({
      id: 4,
      params: [{ key: "price", value: { value: 500, currency: "USD", label: "$500" } }]
    });
    const broken = makeOffer({ id: 5, url: "javascript:alert(1)" });
    const batch = parseOlxApiBatch(
      { data: [stale, noPrice, inactive, usd, broken], metadata: { source: { organic: [0, 1, 2, 3, 4] } } },
      NOW
    );
    expect(batch.offers).toEqual([]);
    expect(batch.skipped).toEqual({ stale: 1, noPrice: 1, invalid: 1, inactive: 1, currency: 1 });
  });

  it("цена: строка/число, округление и отказ от нуля после округления", () => {
    const withPrice = (value: unknown, extra: Record<string, unknown> = {}) => {
      const batch = parseOlxApiBatch(
        {
          data: [
            makeOffer({
              params: [{ key: "price", value: { currency: "KZT", ...extra, value } }]
            })
          ],
          metadata: { source: { organic: [0] } }
        },
        NOW
      );
      return batch.offers[0]?.price ?? batch.skipped;
    };
    expect(withPrice(250000)).toBe(250000);
    expect(withPrice(250000.6)).toBe(250001);
    expect(withPrice("250000")).toBe(250000);
    expect(withPrice("250 000")).toBe(250000);
    expect(withPrice("250000.25")).toBe(250000);
    expect(withPrice("250,000", { label: "250.000 ₸" })).toEqual({ stale: 0, noPrice: 1, invalid: 0, inactive: 0, currency: 0 });
    // Неоднозначное машинное значение с запятой не разбирается как число, но валидная подпись спасает цену
    expect(withPrice("250,000", { label: "250,000 ₸" })).toBe(250000);
    expect(withPrice("", { label: "250,000 ₸" })).toBe(250000);
    expect(withPrice(0.3, { label: "0.3" })).toEqual({ stale: 0, noPrice: 1, invalid: 0, inactive: 0, currency: 0 });
    expect(withPrice(0.3, { label: "25 000 ₸" })).toBe(25000);
    expect(withPrice(-5)).toEqual({ stale: 0, noPrice: 1, invalid: 0, inactive: 0, currency: 0 });
    expect(withPrice(NaN)).toEqual({ stale: 0, noPrice: 1, invalid: 0, inactive: 0, currency: 0 });
  });

  it("Samsung S23 5G без объёма памяти не получает выдуманные 5 ГБ", () => {
    const offer = makeOffer({
      id: 11,
      title: "Samsung Galaxy S23 5G",
      description: "Отличное состояние, 5G",
      params: [{ key: "price", value: { value: 190000, currency: "KZT" } }]
    });
    const batch = parseOlxApiBatch({ data: [offer], metadata: { source: { organic: [0] } } }, NOW);
    expect(batch.offers).toHaveLength(1);
    expect(batch.offers[0].modelKey).toBe("galaxy-s23");
    expect(batch.offers[0].storageGb).toBeNull();
  });

  it("Pixel 8 с заголовком «8gb/128gb» получает память 128 ГБ и ОЗУ 8 ГБ", () => {
    const offer = makeOffer({
      id: 13,
      title: "Google Pixel 8 8gb/128gb Obsidian",
      description: "Состояние хорошее",
      params: [{ key: "price", value: { value: 190000, currency: "KZT" } }]
    });
    const batch = parseOlxApiBatch({ data: [offer], metadata: { source: { organic: [0] } } }, NOW);
    expect(batch.offers).toHaveLength(1);
    expect(batch.offers[0].modelKey).toBe("pixel-8");
    expect(batch.offers[0].storageGb).toBe(128);
    expect(batch.offers[0].ramGb).toBe(8);
  });

  it("номер модели со знаком «+», слэш после модели и явная ОЗУ не путаются с памятью", () => {
    const priceOnly = [{ key: "price", value: { value: 210000, currency: "KZT" } }];
    const batch = parseOlxApiBatch(
      {
        data: [
          makeOffer({ id: 15, title: "Samsung S24+ 256GB", params: priceOnly }),
          makeOffer({ id: 16, title: "iPhone 16/256", params: priceOnly }),
          makeOffer({ id: 17, title: "Google Pixel 8 16 ГБ ОЗУ 256 ГБ", params: priceOnly })
        ],
        metadata: { source: { organic: [0, 1, 2] } }
      },
      NOW
    );
    expect(batch.offers).toHaveLength(3);
    expect(batch.offers[0]).toMatchObject({ modelKey: "galaxy-s24", storageGb: 256, ramGb: null });
    expect(batch.offers[1]).toMatchObject({ modelKey: "iphone-16", storageGb: 256, ramGb: null });
    expect(batch.offers[2]).toMatchObject({ modelKey: "pixel-8", storageGb: 256, ramGb: null });
  });

  it("парсит HTML описания, район, продавца и состояние", () => {
    const offer = makeOffer({
      id: 12,
      description: "<p>Состояние хорошее &amp; всё работает.</p><br />Без сколов и трещин.",
      location: { city: { name: "Алматы" }, district: { name: "Бостандыкский" } },
      user: { name: "Алия", created: new Date(NOW - 10 * 24 * 3600 * 1000).toISOString() },
      photos: []
    });
    const batch = parseOlxApiBatch({ data: [offer], metadata: { source: { organic: [0] } } }, NOW);
    const l = batch.offers[0];
    expect(l.description).toBe("Состояние хорошее & всё работает. Без сколов и трещин.");
    expect(l.district).toBe("Бостандыкский");
    expect(l.sellerName).toBe("Алия");
    expect(l.sellerNew).toBe(true);
    expect(l.hasPhoto).toBe(false);
    expect(l.isDamaged).toBe(false);
    expect(l.condition).not.toBe("damaged");
  });
});

describe("OlxKzAdapter.fetchListings: сеть, таймаут и отмена", () => {
  it("строит URL с offset, limit и category_id", () => {
    const adapter = new OlxKzAdapter({ apiUrl: API, limit: 50, categoryId: 85 });
    const url = new URL(adapter.buildUrl(50));
    expect(url.searchParams.get("offset")).toBe("50");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("category_id")).toBe("85");
  });

  it("успешный ответ разбирается, а внешняя отмена снимает слушатель", async () => {
    const payload = payloadWith([makeOffer({ id: 21 })], [0]);
    const fetchMock = vi.fn(async () => jsonResponse(payload));
    const adapter = new OlxKzAdapter({ apiUrl: API, fetchImpl: fetchMock });
    const batch = await adapter.fetchListings(NOW);
    expect(batch.offers).toHaveLength(1);
    expect(batch.offers[0].externalId).toBe("21");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("offset=0");
    expect(init.method).toBe("GET");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("403/429 отменяют тело ответа и бросают OlxBlockedError с Retry-After", async () => {
    for (const status of [403, 429]) {
      let cancelled = false;
      const res = {
        status,
        ok: false,
        headers: new Headers({ "retry-after": "7" }),
        body: {
          cancel: async () => {
            cancelled = true;
          }
        }
      } as unknown as Response;
      const adapter = new OlxKzAdapter({ apiUrl: API, fetchImpl: async () => res });
      const err = await adapter.fetchListings(NOW).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OlxBlockedError);
      expect((err as OlxBlockedError).status).toBe(status);
      expect((err as OlxBlockedError).retryAfterMs).toBe(7000);
      expect(cancelled).toBe(true);
    }
  });

  it("не-OK ответ отменяет тело и не пытается читать его", async () => {
    let cancelled = false;
    let textCalled = false;
    const res = {
      status: 500,
      ok: false,
      headers: new Headers(),
      body: {
        cancel: async () => {
          cancelled = true;
        }
      },
      text: async () => {
        textCalled = true;
        return "";
      }
    } as unknown as Response;
    const adapter = new OlxKzAdapter({ apiUrl: API, fetchImpl: async () => res });
    await expect(adapter.fetchListings(NOW)).rejects.toThrow("HTTP 500");
    expect(cancelled).toBe(true);
    expect(textCalled).toBe(false);
  });

  it("не-JSON и JSON-ошибка отклоняются, а не считаются пустой лентой", async () => {
    const htmlAdapter = new OlxKzAdapter({
      apiUrl: API,
      fetchImpl: async () => new Response("<html>captcha</html>", { status: 200 })
    });
    await expect(htmlAdapter.fetchListings(NOW)).rejects.toThrow(/не-JSON/);

    const errAdapter = new OlxKzAdapter({
      apiUrl: API,
      fetchImpl: async () => jsonResponse({ error: "internal" }, 200)
    });
    await expect(errAdapter.fetchListings(NOW)).rejects.toThrow(OlxResponseError);
  });

  it("таймаут действует и на чтение тела ответа", async () => {
    let aborted = false;
    const adapter = new OlxKzAdapter({
      apiUrl: API,
      timeoutMs: 1000,
      fetchImpl: async (_url, init) => {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                aborted = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              });
            })
        } as unknown as Response;
      }
    });
    const started = Date.now();
    await expect(adapter.fetchListings(NOW)).rejects.toThrow(/не передал ответ полностью/);
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("внешняя отмена во время чтения тела прерывает запрос и пробрасывает исходную ошибку", async () => {
    const controller = new AbortController();
    const adapter = new OlxKzAdapter({
      apiUrl: API,
      timeoutMs: 10_000,
      fetchImpl: async (_url, init) => {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("external body stop")));
              setTimeout(() => controller.abort(), 30);
            })
        } as unknown as Response;
      }
    });
    const started = Date.now();
    await expect(adapter.fetchListings(NOW, { signal: controller.signal })).rejects.toThrow("external body stop");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("уже отменённый сигнал не запускает сетевой запрос", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn(async () => {
      throw new Error("should not be called");
    });
    const adapter = new OlxKzAdapter({ apiUrl: API, fetchImpl: fetchMock });
    await expect(adapter.fetchListings(NOW, { signal: controller.signal })).rejects.toThrow();
  });
});

describe("произвольный query-поиск OLX (не телефоны)", () => {
  it("buildQueryUrl содержит query/offset/limit и не содержит category_id", () => {
    const adapter = new OlxKzAdapter({ apiUrl: API, limit: 50, categoryId: 85 });
    const url = new URL(adapter.buildQueryUrl("ноутбук ASUS", 0));
    expect(url.searchParams.get("offset")).toBe("0");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("query")).toBe("ноутбук ASUS");
    expect(url.searchParams.has("category_id")).toBe(false);
  });

  it("старое объявление допускается в query-режиме, модель/бренд/память пустые, категория из OLX", () => {
    const old = makeOffer({
      id: 901,
      title: "Ноутбук ASUS Vivobook 16 512GB",
      description: "<p>Состояние отличное, как новый, без дефектов</p>",
      created_time: new Date(NOW - 400 * 24 * 3600 * 1000).toISOString(),
      category: { id: 80, type: "electronics" },
      params: [{ key: "price", value: { value: 250000, currency: "KZT", label: "250 000 тг.", negotiable: true } }]
    });
    const payload = { data: [old], metadata: { source: { organic: [0], promoted: [] } } };

    // В телефонной ленте это же объявление отбрасывается как старое
    expect(parseOlxApiBatch(payload, NOW).offers).toEqual([]);

    const batch = parseOlxApiBatch(payload, NOW, { queryMode: true, maxAgeHours: null });
    expect(batch.offers).toHaveLength(1);
    expect(batch.skipped.stale).toBe(0);
    const l = batch.offers[0];
    expect(l).toMatchObject({
      externalId: "901",
      price: 250000,
      city: "Алматы",
      category: "electronics",
      modelKey: null,
      modelName: null,
      brand: null,
      storageGb: null,
      ramGb: null,
      condition: "like_new",
      hasPhoto: true,
      priceNegotiable: true
    });
    expect(l.description).toBe("Состояние отличное, как новый, без дефектов");
  });

  it("query-режим требует явный status active и валюту KZT, а телефонная лента сохраняет совместимость", () => {
    const oldCreated = new Date(NOW - 100 * 24 * 3600 * 1000).toISOString();
    const kztPrice = { key: "price", value: { value: 50000, currency: "KZT" } };
    const accepted = makeOffer({
      id: 915,
      title: "Ноутбук Lenovo IdeaPad 3",
      created_time: oldCreated,
      params: [{ key: "price", value: { value: 50000, currency: "kzt" } }]
    });
    const noStatus = makeOffer({ id: 916, status: undefined, created_time: oldCreated, params: [kztPrice] });
    const nullStatus = makeOffer({ id: 917, status: null, created_time: oldCreated, params: [kztPrice] });
    const blankStatus = makeOffer({ id: 918, status: "  ", created_time: oldCreated, params: [kztPrice] });
    const noCurrency = makeOffer({
      id: 919,
      created_time: oldCreated,
      params: [{ key: "price", value: { value: 50000 } }]
    });
    const blankCurrency = makeOffer({
      id: 920,
      created_time: oldCreated,
      params: [{ key: "price", value: { value: 50000, currency: "   " } }]
    });
    const batch = parseOlxApiBatch(
      { data: [accepted, noStatus, nullStatus, blankStatus, noCurrency, blankCurrency], metadata: { source: { organic: [0, 1, 2, 3, 4, 5] } } },
      NOW,
      { queryMode: true, maxAgeHours: null }
    );
    expect(batch.offers.map((o) => o.externalId)).toEqual(["915"]);
    expect(batch.skipped).toEqual({ stale: 0, noPrice: 0, invalid: 0, inactive: 3, currency: 2 });

    // В телефонной ленте отсутствие статуса/валюты по-прежнему трактуется совместимо (KZT).
    const compat = parseOlxApiBatch(
      {
        data: [
          makeOffer({
            id: 921,
            created_time: new Date(NOW - 60_000).toISOString(),
            status: undefined,
            params: [{ key: "price", value: { value: 50000 } }]
          })
        ],
        metadata: { source: { organic: [0] } }
      },
      NOW
    );
    expect(compat.offers).toHaveLength(1);
    expect(compat.offers[0].currency).toBe("KZT");
  });

  it("query-режим всё ещё отбрасывает неактивные, без цены и в чужой валюте; категория по умолчанию other", () => {
    const base = {
      created_time: new Date(NOW - 100 * 24 * 3600 * 1000).toISOString(),
      category: undefined
    };
    const ok = makeOffer({ id: 911, title: "Велосипед горный", params: [{ key: "price", value: { value: 50000, currency: "KZT" } }], ...base });
    const inactive = makeOffer({ id: 912, status: "removed", ...base });
    const noPrice = makeOffer({ id: 913, params: [{ key: "price", value: { value: 0, currency: "KZT", label: "0" } }], ...base });
    const usd = makeOffer({ id: 914, params: [{ key: "price", value: { value: 100, currency: "USD" } }], ...base });
    const batch = parseOlxApiBatch(
      { data: [ok, inactive, noPrice, usd], metadata: { source: { organic: [0, 1, 2, 3] } } },
      NOW,
      { queryMode: true, maxAgeHours: null }
    );
    expect(batch.offers).toHaveLength(1);
    expect(batch.offers[0].category).toBe("other");
    expect(batch.skipped).toEqual({ stale: 0, noPrice: 1, invalid: 0, inactive: 1, currency: 1 });
  });

  it("fetchQueryListings снимает category_id из настроенного OLX_API_URL и разбирает старые лоты", async () => {
    const old = makeOffer({
      id: 921,
      title: "Ноутбук Lenovo IdeaPad 3",
      created_time: new Date(NOW - 90 * 24 * 3600 * 1000).toISOString(),
      category: { type: "electronics" }
    });
    const fetchMock = vi.fn(async () => jsonResponse(singleOrganic(old)));
    const adapter = new OlxKzAdapter({
      apiUrl: `${API}?category_id=85&custom=1`,
      limit: 50,
      categoryId: 85,
      fetchImpl: fetchMock
    });
    const batch = await adapter.fetchQueryListings("ноутбук", NOW);
    expect(batch.offers).toHaveLength(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    const parsedUrl = new URL(url);
    expect(parsedUrl.searchParams.get("query")).toBe("ноутбук");
    expect(parsedUrl.searchParams.has("category_id")).toBe(false);
    expect(parsedUrl.searchParams.get("custom")).toBe("1");
  });
});

describe("pollOlxOnce: частичные обходы и журнал", () => {
  function memoryDb(): Db {
    const db = openDb(":memory:");
    // Платный тариф владельца: прежние сценарии очереди уведомлений и query-поисков.
    activateSubscription(db, undefined, 365, { now: NOW - 1000 });
    return db;
  }

  type CallPlan = (offset: number) => Response | Promise<Response>;

  function plannedFetch(plan: CallPlan) {
    const calls: number[] = [];
    const fetchImpl = async (input: string) => {
      const offset = Number(new URL(input).searchParams.get("offset") ?? "0");
      calls.push(offset);
      return plan(offset);
    };
    return { calls, fetchImpl };
  }

  function makeAdapter(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) {
    return new OlxKzAdapter({ apiUrl: API, limit: 1, fetchImpl });
  }

  it("первая страница успешна, вторая упала: лоты первой страницы сохранены, обход частичный", async () => {
    const db = memoryDb();
    const offer = makeOffer({ id: 301, title: "iPhone 13 128GB" });
    const { calls, fetchImpl } = plannedFetch((offset) =>
      offset === 0 ? jsonResponse(singleOrganic(offer)) : new Response("err", { status: 500 })
    );
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 2, pageDelayMs: 0, silent: true });
    expect(calls).toEqual([0, 1]);
    expect(res.inserted).toBe(1);
    expect(res.insertedIds).toHaveLength(1);
    expect(res.complete).toBe(false);
    expect(res.status).toBe("error");
    expect(res.fetched).toBe(1);
    expect(res.note).toContain("частичный обход");
    const rows = db.prepare("SELECT id, source FROM listings").all() as unknown as { id: string; source: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("olx");
    const run = db.prepare("SELECT status, inserted, fetched, note FROM crawl_runs ORDER BY id DESC LIMIT 1").get() as unknown as {
      status: string;
      inserted: number;
      fetched: number;
      note: string;
    };
    expect(run.status).toBe("error");
    expect(run.inserted).toBe(1);
    expect(run.fetched).toBe(1);
    expect(run.note).toContain("частичный обход");
    db.close();
  });

  it("вторая страница заблокирована (403): статус blocked и Retry-After", async () => {
    const db = memoryDb();
    const offer = makeOffer({ id: 302 });
    const { fetchImpl } = plannedFetch((offset) =>
      offset === 0
        ? jsonResponse(singleOrganic(offer))
        : new Response("blocked", { status: 403, headers: { "retry-after": "30" } })
    );
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 2, pageDelayMs: 0, silent: true });
    expect(res.inserted).toBe(1);
    expect(res.complete).toBe(false);
    expect(res.status).toBe("blocked");
    expect(res.retryAfterMs).toBe(30000);
    expect(res.note).toContain("частичный обход");
    db.close();
  });

  it("обе страницы успешны: обход полный, дубли не вставляются", async () => {
    const db = memoryDb();
    const first = makeOffer({ id: 303, created_time: new Date(NOW - 120_000).toISOString() });
    const second = makeOffer({ id: 304, created_time: new Date(NOW - 60_000).toISOString() });
    const { fetchImpl } = plannedFetch((offset) =>
      offset === 0 ? jsonResponse(singleOrganic(first)) : jsonResponse(singleOrganic(second))
    );
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 2, pageDelayMs: 0, silent: true });
    expect(res.inserted).toBe(2);
    expect(res.fetched).toBe(2);
    expect(res.complete).toBe(true);
    expect(res.status).toBe("ok");
    expect(res.note).not.toContain("частичный");
    const count = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
    expect(count).toBe(2);
    db.close();
  });

  it("перенесённый из истории лот не воскрешается телефонной лентой", async () => {
    const db = memoryDb();
    const offer = makeOffer({ id: 308 });
    const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(offer)));
    const adapter = makeAdapter(fetchImpl);
    const first = await pollOlxOnce(db, adapter, { now: NOW, pages: 1, silent: true });
    expect(first.inserted).toBe(1);
    db.exec("DELETE FROM alerts; DELETE FROM notifications; DELETE FROM listings;");
    const second = await pollOlxOnce(db, adapter, { now: NOW + 1000, pages: 1, silent: true });
    expect(second.inserted).toBe(0);
    const n = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
    expect(n).toBe(0);
    db.close();
  });

  it("телефонная лента дополняет generic-лот из query-поиска: id/избранное/статус/алерты сохранены, уведомление объединено", async () => {
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevChat = process.env.TELEGRAM_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_CHAT_ID = "test-chat";
    const db = memoryDb();
    try {
      // Произвольный поиск «iphone» (без модели) сохраняет телефон как generic-лот и ставит уведомление.
      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
        "iphone",
        JSON.stringify(parseQuery("iphone")),
        NOW
      );
      const genericOffer = makeOffer({
        id: 951,
        title: "Телефон iPhone 13 128GB",
        description: "<p>Состояние хорошее, всё работает</p>",
        created_time: new Date(NOW - 120 * 24 * 3600 * 1000).toISOString(),
        params: [{ key: "price", value: { value: 200000, currency: "KZT" } }]
      });
      const queryAdapter = new OlxKzAdapter({
        apiUrl: API,
        fetchImpl: async () => jsonResponse(singleOrganic(genericOffer))
      });
      const qres = await checkQueryWatchlists(db, queryAdapter, { now: NOW, queue: true });
      expect(qres).toMatchObject({ status: "ok", inserted: 1, matched: 1 });

      const before = db
        .prepare("SELECT id, caught_at, favorite, status, model_key, valuation_json FROM listings")
        .get() as unknown as {
        id: string;
        caught_at: number;
        favorite: number;
        status: string;
        model_key: string | null;
        valuation_json: string;
      };
      expect(before.model_key).toBeNull();
      expect((JSON.parse(before.valuation_json) as { method: string }).method).toBe("none");
      db.prepare("UPDATE listings SET favorite = 1, status = 'contacted' WHERE id = ?").run(before.id);
      const alertBefore = db
        .prepare("SELECT id, listing_id, watchlist_id, created_at FROM alerts ORDER BY id")
        .all() as unknown as { id: number; listing_id: string; watchlist_id: number; created_at: number }[];
      expect(alertBefore).toHaveLength(1);

      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
        "iphone 13 128",
        JSON.stringify(parseQuery("iphone 13 128")),
        NOW
      );
      const phoneOffer = makeOffer({
        id: 951,
        title: "iPhone 13 128GB",
        description: "<p>Состояние хорошее, без дефектов</p>",
        created_time: new Date(NOW - 60_000).toISOString()
      });
      const phoneAdapter = new OlxKzAdapter({
        apiUrl: API,
        fetchImpl: async () => jsonResponse(singleOrganic(phoneOffer))
      });
      const res = await pollOlxOnce(db, phoneAdapter, { now: NOW + 1000, pages: 1 });
      expect(res).toMatchObject({ status: "ok", inserted: 0, alerts: 1 });

      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(1);
      const after = db
        .prepare(
          "SELECT id, caught_at, favorite, status, model_key, model_name, brand, storage_gb, ram_gb, valuation_json, phone_processed_at FROM listings"
        )
        .get() as unknown as {
        id: string;
        caught_at: number;
        favorite: number;
        status: string;
        model_key: string | null;
        model_name: string | null;
        brand: string | null;
        storage_gb: number | null;
        ram_gb: number | null;
        valuation_json: string;
        phone_processed_at: number | null;
      };
      expect(after.id).toBe(before.id);
      expect(after.caught_at).toBe(before.caught_at);
      expect(after.favorite).toBe(1);
      expect(after.status).toBe("contacted");
      expect(after.model_key).toBe("iphone-13");
      expect(after.model_name).toBe("iPhone 13");
      expect(after.brand).toBe("Apple");
      expect(after.storage_gb).toBe(128);
      expect(after.ram_gb).toBeNull();
      const valuation = JSON.parse(after.valuation_json) as { method: string; verdict: string; marketEstimate: number | null };
      expect(valuation.method).not.toBe("none");
      expect(valuation.verdict).not.toBe("unknown");
      expect(valuation.marketEstimate).not.toBeNull();
      expect(after.phone_processed_at).not.toBeNull();

      const alertsAfter = db
        .prepare("SELECT id, listing_id, watchlist_id, created_at FROM alerts ORDER BY id")
        .all() as unknown as { id: number; listing_id: string; watchlist_id: number; created_at: number }[];
      expect(alertsAfter).toHaveLength(2);
      expect(alertsAfter[0]).toEqual(alertBefore[0]);
      expect(alertsAfter[1]).toMatchObject({ listing_id: before.id, watchlist_id: 2, created_at: NOW + 1000 });

      const notifs = db
        .prepare("SELECT dedupe_key, listing_id, status, watchlist_ids FROM notifications")
        .all() as unknown as { dedupe_key: string; listing_id: string; status: string; watchlist_ids: string }[];
      expect(notifs).toHaveLength(1);
      expect(notifs[0]).toMatchObject({ dedupe_key: before.id, listing_id: before.id, status: "pending" });
      expect(JSON.parse(notifs[0].watchlist_ids)).toEqual([1, 2]);

      // Повторный опрос идемпотентен: дублей лота, алертов и уведомлений нет.
      const again = await pollOlxOnce(db, phoneAdapter, { now: NOW + 2000, pages: 1 });
      expect(again).toMatchObject({ status: "ok", inserted: 0, alerts: 0 });
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number }).n)).toBe(2);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(1);
    } finally {
      if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevToken;
      if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
      else process.env.TELEGRAM_CHAT_ID = prevChat;
      db.close();
    }
  });

  it("обогащение generic-лота не дублирует уже отправленное уведомление, но алерт новому телефонному поиску создаёт", async () => {
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevChat = process.env.TELEGRAM_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_CHAT_ID = "test-chat";
    const db = memoryDb();
    try {
      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
        "iphone",
        JSON.stringify(parseQuery("iphone")),
        NOW
      );
      const genericOffer = makeOffer({
        id: 952,
        title: "Телефон iPhone 13 128GB",
        description: "<p>Состояние хорошее, всё работает</p>",
        created_time: new Date(NOW - 120 * 24 * 3600 * 1000).toISOString(),
        params: [{ key: "price", value: { value: 200000, currency: "KZT" } }]
      });
      const queryAdapter = new OlxKzAdapter({
        apiUrl: API,
        fetchImpl: async () => jsonResponse(singleOrganic(genericOffer))
      });
      await checkQueryWatchlists(db, queryAdapter, { now: NOW, queue: true });
      db.prepare("UPDATE notifications SET status = 'sent', sent_at = ?").run(NOW);
      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
        "iphone 13 128",
        JSON.stringify(parseQuery("iphone 13 128")),
        NOW
      );
      const phoneOffer = makeOffer({ id: 952, created_time: new Date(NOW - 60_000).toISOString() });
      const phoneAdapter = new OlxKzAdapter({
        apiUrl: API,
        fetchImpl: async () => jsonResponse(singleOrganic(phoneOffer))
      });
      const res = await pollOlxOnce(db, phoneAdapter, { now: NOW + 1000, pages: 1 });
      expect(res).toMatchObject({ status: "ok", inserted: 0, alerts: 1 });
      const notifs = db
        .prepare("SELECT listing_id, status, watchlist_ids FROM notifications")
        .all() as unknown as { listing_id: string; status: string; watchlist_ids: string }[];
      expect(notifs).toHaveLength(1);
      expect(notifs[0].status).toBe("sent");
      expect(JSON.parse(notifs[0].watchlist_ids)).toEqual([1]);
      const alerts = db
        .prepare("SELECT watchlist_id FROM alerts ORDER BY watchlist_id")
        .all() as unknown as { watchlist_id: number }[];
      expect(alerts.map((a) => a.watchlist_id)).toEqual([1, 2]);
      const row = db.prepare("SELECT model_key FROM listings").get() as unknown as { model_key: string | null };
      expect(row.model_key).toBe("iphone-13");
    } finally {
      if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevToken;
      if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
      else process.env.TELEGRAM_CHAT_ID = prevChat;
      db.close();
    }
  });

  it("изменение цены существующего лота пишет историю, пересчитывает оценку и шлёт price_drop только при снижении", async () => {
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevChat = process.env.TELEGRAM_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    process.env.TELEGRAM_CHAT_ID = "test-chat";
    const db = memoryDb();
    try {
      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
        "iphone 13 128",
        JSON.stringify(parseQuery("iphone 13 128")),
        NOW
      );
      const offerAt = (price: number) =>
        makeOffer({
          id: 501,
          title: "iPhone 13 128GB",
          params: [
            { key: "price", value: { value: price, currency: "KZT", label: `${price} тг.` } },
            { key: "capacity", value: { label: "128 ГБ" } }
          ]
        });
      const adapterFor = (price: number) => {
        const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(offerAt(price))));
        return makeAdapter(fetchImpl);
      };

      // Первый тихий опрос: лот, начальный замер истории и in-app алерт, но без Telegram.
      const first = await pollOlxOnce(db, adapterFor(250_000), { now: NOW, pages: 1, silent: true });
      expect(first).toMatchObject({ status: "ok", inserted: 1, alerts: 1 });
      const kinds = () =>
        (
          db
            .prepare("SELECT kind, price, old_price, observed_at FROM listing_price_history ORDER BY observed_at DESC, id DESC")
            .all() as unknown as { kind: string; price: number; old_price: number | null; observed_at: number }[]
        ).map((r) => ({ ...r }));
      expect(kinds()).toEqual([{ kind: "initial", price: 250_000, old_price: null, observed_at: NOW }]);
      const before = db
        .prepare("SELECT id, price, discount_pct, valuation_json FROM listings")
        .get() as unknown as { id: string; price: number; discount_pct: number | null; valuation_json: string };
      expect(before.price).toBe(250_000);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(0);

      // Снижение цены: история, пересчёт оценки и одно уведомление price_drop.
      const drop = await pollOlxOnce(db, adapterFor(200_000), { now: NOW + 1000, pages: 1 });
      expect(drop).toMatchObject({ status: "ok", inserted: 0, alerts: 0 });
      const afterDrop = db
        .prepare("SELECT id, price, discount_pct, valuation_json FROM listings")
        .get() as unknown as { id: string; price: number; discount_pct: number | null; valuation_json: string };
      expect(afterDrop.id).toBe(before.id);
      expect(afterDrop.price).toBe(200_000);
      expect(JSON.parse(afterDrop.valuation_json)).not.toEqual(JSON.parse(before.valuation_json));
      expect(afterDrop.discount_pct).not.toBe(before.discount_pct);
      expect(kinds()[0]).toEqual({ kind: "drop", price: 200_000, old_price: 250_000, observed_at: NOW + 1000 });
      const notifs = db
        .prepare("SELECT dedupe_key, listing_id, kind, text, digest_line, watchlist_ids FROM notifications")
        .all() as unknown as {
        dedupe_key: string;
        listing_id: string;
        kind: string;
        text: string;
        digest_line: string;
        watchlist_ids: string;
      }[];
      expect(notifs).toHaveLength(1);
      expect(notifs[0]).toMatchObject({
        dedupe_key: `price_drop:${before.id}:${NOW + 1000}:250000:200000`,
        listing_id: before.id,
        kind: "price_drop"
      });
      expect(JSON.parse(notifs[0].watchlist_ids)).toEqual([1]);
      expect(notifs[0].text).toContain("ЦЕНА СНИЖЕНА");
      expect(notifs[0].digest_line).toContain("▼");

      // Рост цены пишется в историю, но уведомления не создаёт.
      const rise = await pollOlxOnce(db, adapterFor(230_000), { now: NOW + 2000, pages: 1 });
      expect(rise).toMatchObject({ status: "ok", inserted: 0, alerts: 0 });
      expect(kinds()[0]).toEqual({ kind: "rise", price: 230_000, old_price: 200_000, observed_at: NOW + 2000 });
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(1);

      // Тихий опрос (silent) пишет снижение в историю, но не ставит уведомление.
      const silentDrop = await pollOlxOnce(db, adapterFor(210_000), { now: NOW + 3000, pages: 1, silent: true });
      expect(silentDrop).toMatchObject({ status: "ok", inserted: 0, alerts: 0 });
      expect(kinds()[0]).toEqual({ kind: "drop", price: 210_000, old_price: 230_000, observed_at: NOW + 3000 });
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(1);
      expect(
        (db.prepare("SELECT price FROM listings").get() as unknown as { price: number }).price
      ).toBe(210_000);
    } finally {
      if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevToken;
      if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
      else process.env.TELEGRAM_CHAT_ID = prevChat;
      db.close();
    }
  });

  it("повторный опрос не дублирует уже сохранённые объявления", async () => {
    const db = memoryDb();
    const offer = makeOffer({ id: 305 });
    const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(offer)));
    const adapter = makeAdapter(fetchImpl);
    const first = await pollOlxOnce(db, adapter, { now: NOW, pages: 1, silent: true });
    const second = await pollOlxOnce(db, adapter, { now: NOW + 1000, pages: 1, silent: true });
    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    expect(second.complete).toBe(true);
    db.close();
  });

  it("короткая первая страница завершает добор без запроса второй", async () => {
    const db = memoryDb();
    const adapter = new OlxKzAdapter({
      apiUrl: API,
      limit: 50,
      fetchImpl: async () => jsonResponse(singleOrganic(makeOffer({ id: 306 })))
    });
    const calls: string[] = [];
    const orig = adapter.fetchListings.bind(adapter);
    adapter.fetchListings = async (now, opts) => {
      calls.push(String(opts?.offset ?? 0));
      return orig(now, opts);
    };
    const res = await pollOlxOnce(db, adapter, { now: NOW, pages: 2, pageDelayMs: 0, silent: true });
    expect(calls).toEqual(["0"]);
    expect(res.complete).toBe(true);
    expect(res.status).toBe("ok");
    expect(res.inserted).toBe(1);
    db.close();
  });

  it("сбой первой страницы: пустой результат, статус error и запись в журнал", async () => {
    const db = memoryDb();
    const { fetchImpl } = plannedFetch(() => jsonResponse({ error: "schema changed" }));
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 2, pageDelayMs: 0, silent: true });
    expect(res.inserted).toBe(0);
    expect(res.complete).toBe(false);
    expect(res.status).toBe("error");
    expect(res.note).toContain("неожиданный формат");
    const total = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
    expect(total).toBe(0);
    const run = db.prepare("SELECT status FROM crawl_runs ORDER BY id DESC LIMIT 1").get() as unknown as { status: string };
    expect(run.status).toBe("error");
    db.close();
  });

  it("блокировка на первой странице даёт статус blocked", async () => {
    const db = memoryDb();
    const { fetchImpl } = plannedFetch(
      () => new Response("blocked", { status: 429, headers: { "retry-after": "45" } })
    );
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 1, silent: true });
    expect(res.status).toBe("blocked");
    expect(res.retryAfterMs).toBe(45000);
    expect(res.complete).toBe(false);
    db.close();
  });

  it("объявление с нераспознанной моделью сохраняется без числовой оценки", async () => {
    const db = memoryDb();
    const offer = makeOffer({
      id: 307,
      title: "Телефон в отличном состоянии",
      description: "Просто телефон, модель не указана",
      params: [{ key: "price", value: { value: 100000, currency: "KZT" } }]
    });
    const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(offer)));
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 1, silent: true });
    expect(res.inserted).toBe(1);
    const row = db
      .prepare("SELECT model_key, market_estimate, discount_pct, verdict FROM listings WHERE external_id = ?")
      .get("307") as unknown as {
      model_key: string | null;
      market_estimate: number | null;
      discount_pct: number | null;
      verdict: string;
    };
    expect(row.model_key).toBeNull();
    expect(row.market_estimate).toBeNull();
    expect(row.discount_pct).toBeNull();
    expect(row.verdict).toBe("unknown");
    db.close();
  });

  it("категорийный опрос сохраняет refreshedAt и перехват после обновления OLX", async () => {
    const db = memoryDb();
    const offer = makeOffer({ id: 401 });
    const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(offer)));
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { now: NOW, pages: 1, silent: true });
    expect(res.inserted).toBe(1);
    const row = db
      .prepare(
        "SELECT caught_at, latency_ms, refreshed_at, discovery_latency_ms, discovery_kind FROM listings WHERE external_id = '401'"
      )
      .get() as unknown as {
      caught_at: number;
      latency_ms: number;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
    };
    // created_time = NOW - 60 с, last_refresh_time = NOW - 30 с
    expect(row).toEqual({
      caught_at: NOW,
      latency_ms: 60_000,
      refreshed_at: NOW - 30_000,
      discovery_latency_ms: 30_000,
      discovery_kind: "category"
    });
    db.close();
  });

  it("первичный добор помечает замер как backfill, чтобы не искажать статистику", async () => {
    const db = memoryDb();
    const offer = makeOffer({ id: 402 });
    const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(offer)));
    const res = await pollOlxOnce(db, makeAdapter(fetchImpl), {
      now: NOW,
      pages: 1,
      backfill: true,
      silent: true
    });
    expect(res.inserted).toBe(1);
    const row = db
      .prepare("SELECT refreshed_at, discovery_latency_ms, discovery_kind FROM listings WHERE external_id = '402'")
      .get() as unknown as {
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
    };
    expect(row).toEqual({
      refreshed_at: NOW - 30_000,
      discovery_latency_ms: 30_000,
      discovery_kind: "backfill"
    });
    db.close();
  });

  it("будущий или отсутствующий last_refresh_time даёт null вместо ложного замера", async () => {
    const db = memoryDb();
    const future = makeOffer({ id: 403, last_refresh_time: new Date(NOW + 60_000).toISOString() });
    const missing = makeOffer({ id: 404, last_refresh_time: undefined });
    const adapter = new OlxKzAdapter({
      apiUrl: API,
      limit: 2,
      fetchImpl: async () =>
        jsonResponse({ data: [future, missing], metadata: { source: { organic: [0, 1] } } })
    });
    const res = await pollOlxOnce(db, adapter, { now: NOW, pages: 1, silent: true });
    expect(res.inserted).toBe(2);
    const rows = db
      .prepare(
        "SELECT external_id, refreshed_at, discovery_latency_ms, discovery_kind FROM listings ORDER BY external_id"
      )
      .all() as unknown as {
      external_id: string;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
    }[];
    expect(rows).toEqual([
      { external_id: "403", refreshed_at: null, discovery_latency_ms: null, discovery_kind: "category" },
      { external_id: "404", refreshed_at: null, discovery_latency_ms: null, discovery_kind: "category" }
    ]);
    db.close();
  });

  it("при двух страницах каждая получает своё время получения ответа", async () => {
    const db = memoryDb();
    const first = makeOffer({
      id: 405,
      created_time: new Date(NOW - 120_000).toISOString(),
      last_refresh_time: new Date(NOW - 50_000).toISOString()
    });
    const second = makeOffer({
      id: 406,
      created_time: new Date(NOW - 60_000).toISOString(),
      last_refresh_time: new Date(NOW - 40_000).toISOString()
    });
    const { fetchImpl } = plannedFetch((offset) =>
      offset === 0 ? jsonResponse(singleOrganic(first)) : jsonResponse(singleOrganic(second))
    );
    // Date.now(): старт опроса → получение 1-й страницы → получение 2-й страницы → длительность обхода
    const times = [NOW, NOW + 3000, NOW + 7000, NOW + 7100];
    let call = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => times[Math.min(call++, times.length - 1)]);
    try {
      const res = await pollOlxOnce(db, makeAdapter(fetchImpl), { pages: 2, pageDelayMs: 0, silent: true });
      expect(res.inserted).toBe(2);
    } finally {
      spy.mockRestore();
    }
    const rows = db
      .prepare(
        "SELECT external_id, caught_at, latency_ms, refreshed_at, discovery_latency_ms, discovery_kind, phone_processed_at FROM listings ORDER BY external_id"
      )
      .all() as unknown as {
      external_id: string;
      caught_at: number;
      latency_ms: number;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
      phone_processed_at: number | null;
    }[];
    expect(rows).toEqual([
      {
        external_id: "405",
        caught_at: NOW + 3000,
        latency_ms: 123_000,
        refreshed_at: NOW - 50_000,
        discovery_latency_ms: 53_000,
        discovery_kind: "category",
        phone_processed_at: NOW + 3000
      },
      {
        external_id: "406",
        caught_at: NOW + 7000,
        latency_ms: 67_000,
        refreshed_at: NOW - 40_000,
        discovery_latency_ms: 47_000,
        discovery_kind: "category",
        phone_processed_at: NOW + 7000
      }
    ]);
    db.close();
  });

  it("обогащение generic-лота сохраняет первое обнаружение и диагностику query-поиска", async () => {
    const db = memoryDb();
    const genericOffer = makeOffer({
      id: 960,
      title: "Ноутбук ASUS Vivobook 16",
      description: "<p>Состояние отличное, всё работает</p>",
      created_time: new Date(NOW - 120 * 24 * 3600 * 1000).toISOString(),
      last_refresh_time: new Date(NOW - 60_000).toISOString()
    });
    db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
      "ноутбук",
      JSON.stringify(parseQuery("ноутбук")),
      NOW
    );
    const queryAdapter = new OlxKzAdapter({
      apiUrl: API,
      fetchImpl: async () => jsonResponse(singleOrganic(genericOffer))
    });
    const checked = await checkQueryWatchlists(db, queryAdapter, { now: NOW, queue: false });
    expect(checked).toMatchObject({ status: "ok", inserted: 1 });

    const phoneOffer = makeOffer({
      id: 960,
      title: "iPhone 13 128GB",
      description: "<p>Состояние хорошее, без дефектов</p>",
      created_time: new Date(NOW - 60_000).toISOString()
    });
    const phoneAdapter = new OlxKzAdapter({
      apiUrl: API,
      fetchImpl: async () => jsonResponse(singleOrganic(phoneOffer))
    });
    // Телефонная лента «встречает» тот же лот спустя час после первого обнаружения
    const res = await pollOlxOnce(db, phoneAdapter, { now: NOW + 3600_000, pages: 1, silent: true });
    expect(res).toMatchObject({ status: "ok", inserted: 0 });

    const after = db
      .prepare(
        "SELECT caught_at, model_key, refreshed_at, discovery_latency_ms, discovery_kind, valuation_json FROM listings"
      )
      .get() as unknown as {
      caught_at: number;
      model_key: string | null;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
      valuation_json: string;
    };
    expect(after.caught_at).toBe(NOW);
    expect(after.model_key).toBe("iphone-13");
    expect(after.refreshed_at).toBe(NOW - 60_000);
    expect(after.discovery_latency_ms).toBeNull();
    expect(after.discovery_kind).toBe("query");
    // Возраст для оценки считается на момент первого обнаружения, а не обогащения:
    // postedAt = NOW - 60 с, caught_at = NOW → 60 с, а не 3600 + 60 с.
    const valuation = JSON.parse(after.valuation_json) as {
      method: string;
      reasons: { label: string; value: string }[];
    };
    expect(valuation.method).not.toBe("none");
    const ageReason = valuation.reasons.find((r) => r.label === "Возраст на момент обнаружения");
    expect(ageReason?.value).toContain("60 с");
    db.close();
  });

  it("ретеншн удаляет старые лоты не чаще раза в 10 минут и срабатывает при откате часов", async () => {
    const db = memoryDb();
    const retention = 14 * 24 * 3600 * 1000;
    const insertOld = (id: string, externalId: string, caughtAt: number) => {
      db.prepare(
        `INSERT INTO listings (
           id, source, external_id, url, title, description, price, city, condition,
           seller_name, posted_at, caught_at, latency_ms, valuation_json, created_at
         ) VALUES (?, 'olx', ?, ?, 'iPhone 13 128GB', 'old', 100000, 'Алматы', 'good',
           'Продавец', ?, ?, 1000, '{}', ?)`
      ).run(
        id,
        externalId,
        `https://www.olx.kz/d/obyavlenie/${externalId}.html`,
        caughtAt - 1000,
        caughtAt,
        caughtAt
      );
    };
    const listingIds = () =>
      (db.prepare("SELECT id FROM listings ORDER BY id").all() as unknown as { id: string }[]).map((r) => r.id);

    const { fetchImpl } = plannedFetch(() => jsonResponse(singleOrganic(makeOffer({ id: 501 }))));
    const adapter = makeAdapter(fetchImpl);

    // Первый проход всегда проверяет ретеншн: удаляет старый лот, его алерт и уведомление.
    db.prepare(
      "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)"
    ).run("pixel 8 256", JSON.stringify(parseQuery("pixel 8 256")), NOW);
    const watchlistId = Number((db.prepare("SELECT last_insert_rowid() AS id").get() as { id: number }).id);
    insertOld("old-1", "9001", NOW - retention - 1000);
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES ('old-1', ?, ?, 'in_app')").run(
      watchlistId,
      NOW
    );
    db.prepare(
      `INSERT INTO notifications(user_id, dedupe_key, listing_id, kind, status, next_attempt_at, created_at, text, digest_line)
       VALUES ('default', 'old-1', 'old-1', 'alert', 'pending', ?, ?, 'old', 'old')`
    ).run(NOW, NOW);

    await pollOlxOnce(db, adapter, { now: NOW, pages: 1, silent: true });
    expect(listingIds()).not.toContain("old-1");
    expect(
      Number((db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE listing_id = 'old-1'").get() as { n: number }).n)
    ).toBe(0);
    expect(
      Number((db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE listing_id = 'old-1'").get() as { n: number }).n)
    ).toBe(0);

    // В пределах 10 минут просроченный лот остаётся в базе.
    insertOld("old-2", "9002", NOW - retention - 1000);
    await pollOlxOnce(db, adapter, { now: NOW + 5 * 60 * 1000, pages: 1, silent: true });
    expect(listingIds()).toContain("old-2");

    // Через 10 минут очистка выполняется снова.
    await pollOlxOnce(db, adapter, { now: NOW + 10 * 60 * 1000, pages: 1, silent: true });
    expect(listingIds()).not.toContain("old-2");

    // Если часы ушли назад, троттлинг не должен блокировать очистку.
    insertOld("old-3", "9003", NOW - retention - 20_000);
    await pollOlxOnce(db, adapter, { now: NOW + 60_000, pages: 1, silent: true });
    expect(listingIds()).not.toContain("old-3");
    db.close();
  });
});
