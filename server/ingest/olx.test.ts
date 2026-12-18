import { describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../db";
import {
  OlxBlockedError,
  OlxKzAdapter,
  OlxResponseError,
  extractRamFromText,
  extractStorageFromText,
  parseFormattedPriceLabel,
  parseOlxApiBatch,
  pollOlxOnce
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

describe("pollOlxOnce: частичные обходы и журнал", () => {
  function memoryDb(): Db {
    return openDb(":memory:");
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
});
