import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, setMeta, type Db } from "../db";
import { parseQuery, type ParsedQuery } from "../domain/normalize";
import { getListingDetail } from "./queries";
import {
  checkQueryWatchlist,
  checkQueryWatchlists,
  createQueryWatchLoop,
  getActiveQueryWatchlists,
  isQueryWatchlist,
  loadQueryDeepOffsets,
  loadQueryFrontiers,
  saveQueryDeepOffsets,
  saveQueryFrontiers
} from "./queryWatch";
import { OlxKzAdapter, type FetchLike, type OlxFeedBatch } from "../ingest/olx";
import { activateSubscription } from "./subscriptions";

const NOW = 1_800_000_000_000;

/** База с активной подпиской владельца: сценарии проверяют платные возможности. */
function paidDb(): Db {
  const db = openDb(":memory:");
  // Годовой запас: отдельные сценарии (ретеншн) прогоняют время на 30+ дней вперёд.
  activateSubscription(db, undefined, 365, { now: NOW - 1000 });
  return db;
}
const API = "https://www.olx.kz/api/v1/offers/";

function count(db: Db, table: "listings" | "alerts" | "notifications"): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function addWatchlist(db: Db, query: string, opts: { active?: boolean; parsed?: ParsedQuery } = {}): number {
  const parsed = opts.parsed ?? parseQuery(query);
  const res = db
    .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, ?, ?, 0)")
    .run(query, JSON.stringify(parsed), opts.active === false ? 0 : 1, NOW);
  return Number(res.lastInsertRowid);
}

function queryOffer(id: string, title: string, price: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
    title,
    description: "Состояние отличное, всё работает, без дефектов",
    // Старое объявление: query-режим не должен отбрасывать его по свежести
    created_time: new Date(NOW - 120 * 24 * 3600 * 1000).toISOString(),
    last_refresh_time: new Date(NOW - 60_000).toISOString(),
    status: "active",
    params: [{ key: "price", value: { value: price, currency: "KZT", label: `${price} тг.`, negotiable: false } }],
    location: { city: { name: "Алматы" }, region: { name: "Алматинская область" } },
    user: { name: "Продавец", created: new Date(NOW - 500 * 24 * 3600 * 1000).toISOString() },
    photos: [{ url: "https://example.invalid/photo.jpg" }],
    category: { id: 80, type: "electronics" },
    promotion: { top_ad: false },
    ...overrides
  };
}

function payload(offers: Record<string, unknown>[]) {
  return { data: offers, metadata: { source: { organic: offers.map((_, i) => i), promoted: [] } } };
}

function adapterWith(handler: (url: URL, call: number) => Record<string, unknown>[]) {
  const calls: URL[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    calls.push(url);
    const offers = handler(url, calls.length);
    return new Response(JSON.stringify(payload(offers)), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  return { calls, adapter: new OlxKzAdapter({ apiUrl: API, limit: 50, fetchImpl }) };
}

function responseAdapter(
  handler: (url: URL, call: number) => Response | Promise<Response>,
  limit = 50
) {
  const calls: URL[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    calls.push(url);
    return handler(url, calls.length);
  };
  return { calls, adapter: new OlxKzAdapter({ apiUrl: API, limit, fetchImpl }) };
}

function okOffers(offers: Record<string, unknown>[]): Response {
  return new Response(JSON.stringify(payload(offers)), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

beforeEach(() => {
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_CHAT_ID = "test-chat";
  delete process.env.TELEGRAM_ALLOW_DEMO;
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("queryWatch: проверка поисков без модели", () => {
  it("проверяет конкретную модель телефона за пределами суточной ленты и сохраняет только совпадения", async () => {
    const db = paidDb();
    try {
      const query = "айфон 13 pro 256 до 250к не битый";
      addWatchlist(db, query);
      const { adapter, calls } = adapterWith(() => [
        queryOffer("catalog-match", "iPhone 13 Pro 256GB", 230_000),
        queryOffer("catalog-storage", "iPhone 13 Pro 128GB", 230_000),
        queryOffer("catalog-model", "iPhone 13 Pro Max 256GB", 230_000),
        queryOffer("catalog-price", "iPhone 13 Pro 256GB", 270_000),
        queryOffer("catalog-damage", "iPhone 13 Pro 256GB, разбит экран", 120_000)
      ]);
      const result = await checkQueryWatchlists(db, adapter, { includeCatalog: true, now: NOW, queue: true });
      expect(result).toMatchObject({ status: "ok", checked: 1, fetched: 5, inserted: 1, matched: 1 });
      expect(calls[0].searchParams.get("query")).toBe("iPhone 13 Pro");
      expect(calls[0].searchParams.get("category_id")).toBe("85");
      expect(db.prepare("SELECT external_id, model_key, storage_gb FROM listings").all()).toEqual([
        { external_id: "catalog-match", model_key: "iphone-13-pro", storage_gb: 256 }
      ]);
      expect(count(db, "notifications")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("сохраняет выдачу за первой страницей и продолжает с правильного смещения после ошибки OLX", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "playstation 5");
      const [target] = getActiveQueryWatchlists(db);
      let failDeep = true;
      const { adapter, calls } = responseAdapter(url => {
        const offset = Number(url.searchParams.get("offset"));
        if (offset === 50 && failDeep) return new Response("", { status: 429, headers: { "Retry-After": "60" } });
        const offer = queryOffer(`ps-${offset}`, `Sony PS5 Slim ${offset}`, 150_000);
        return Response.json({
          ...payload([offer]),
          links: offset < 100 ? { next: { href: `${API}?offset=${offset + 50}` } } : {}
        });
      });
      const first = await checkQueryWatchlist(db, adapter, target, { now: NOW, deepOffset: 50, queue: true });
      expect(first).toMatchObject({ status: "blocked", fetched: 1, inserted: 1, nextOffset: 50, retryAfterMs: 60_000 });
      failDeep = false;
      const second = await checkQueryWatchlist(db, adapter, target, { now: NOW, deepOffset: first.nextOffset, queue: true });
      expect(second).toMatchObject({ status: "ok", fetched: 2, inserted: 1, nextOffset: 100 });
      const third = await checkQueryWatchlist(db, adapter, target, { now: NOW, deepOffset: second.nextOffset, queue: true });
      expect(third).toMatchObject({ status: "ok", fetched: 2, inserted: 1 });
      expect(third.nextOffset).toBeUndefined();
      expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0", "50", "0", "50", "0", "100"]);
      expect(calls.every(url => url.searchParams.get("sort_by") === "created_at:desc")).toBe(true);
      expect(count(db, "alerts")).toBe(3);
      expect(count(db, "notifications")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("за одну проверку дочитывает несколько страниц, дедуплицирует повторы и возвращает курсор", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "playstation 5");
      const [target] = getActiveQueryWatchlists(db);
      const pageOffer = (offset: number) => queryOffer(`ps-${offset}`, `Sony PlayStation 5 Slim ${offset}`, 150_000);
      const { adapter, calls } = responseAdapter(url => {
        const offset = Number(url.searchParams.get("offset"));
        const offers =
          offset === 0
            ? [pageOffer(0)]
            : offset === 50
              ? [pageOffer(50), pageOffer(0)]
              : offset <= 250
                ? [pageOffer(offset)]
                : [];
        return Response.json({
          ...payload(offers),
          links: offset < 250 ? { next: { href: `${API}?offset=${offset + 50}` } } : {}
        });
      });

      const first = await checkQueryWatchlist(db, adapter, target, {
        now: NOW,
        deepOffset: 50,
        maxDeepPages: 2,
        queue: false
      });
      expect(first).toMatchObject({
        status: "ok",
        fetched: 4,
        inserted: 3,
        matched: 3,
        complete: false,
        nextOffset: 150
      });
      expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0", "50", "100"]);

      const second = await checkQueryWatchlist(db, adapter, target, {
        now: NOW,
        deepOffset: first.nextOffset,
        maxDeepPages: 5,
        queue: false
      });
      expect(second).toMatchObject({ status: "ok", fetched: 4, inserted: 3, matched: 3, complete: true });
      expect(second.nextOffset).toBeUndefined();
      expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0", "50", "100", "0", "150", "200", "250"]);
      expect(count(db, "listings")).toBe(6);
      expect(count(db, "alerts")).toBe(6);
    } finally {
      db.close();
    }
  });

  it("не начинает новые страницы после deadline и сохраняет курсор", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "playstation 5");
      const [target] = getActiveQueryWatchlists(db);
      const { adapter, calls } = responseAdapter(url => {
        const offset = Number(url.searchParams.get("offset"));
        return Response.json({
          ...payload([queryOffer(`ps-${offset}`, `Sony PlayStation 5 ${offset}`, 150_000)]),
          links: offset < 200 ? { next: { href: `${API}?offset=${offset + 50}` } } : {}
        });
      });
      const res = await checkQueryWatchlist(db, adapter, target, {
        now: NOW,
        deepOffset: 50,
        maxDeepPages: 5,
        deadline: Date.now() - 1,
        queue: false
      });
      expect(res).toMatchObject({
        status: "ok",
        fetched: 1,
        inserted: 1,
        matched: 1,
        complete: false,
        nextOffset: 50
      });
      expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0"]);
    } finally {
      db.close();
    }
  });

  it("останавливает глубокий обход, если deadline истёк во время паузы между страницами", async () => {
    vi.useFakeTimers();
    const db = paidDb();
    try {
      addWatchlist(db, "playstation 5");
      const [target] = getActiveQueryWatchlists(db);
      const { adapter, calls } = responseAdapter(url => {
        const offset = Number(url.searchParams.get("offset"));
        return Response.json({
          ...payload([queryOffer(`ps-${offset}`, `Sony PlayStation 5 ${offset}`, 150_000)]),
          links: offset < 200 ? { next: { href: `${API}?offset=${offset + 50}` } } : {}
        });
      });
      const pending = checkQueryWatchlist(db, adapter, target, {
        now: NOW,
        deepOffset: 50,
        maxDeepPages: 5,
        deadline: Date.now() + 100,
        queue: false
      });
      await vi.advanceTimersByTimeAsync(300);
      const res = await pending;
      expect(res).toMatchObject({
        status: "ok",
        fetched: 2,
        inserted: 2,
        matched: 2,
        complete: false,
        nextOffset: 100
      });
      expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0", "50"]);
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("считает заполненную страницу без links.next продолжением выдачи", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const [target] = getActiveQueryWatchlists(db);
      const fullPage = Array.from({ length: 50 }, (_, i) =>
        queryOffer(`nb-${i}`, `Ноутбук ASUS Vivobook 16 ${i}`, 200_000)
      );
      const tail = queryOffer("nb-50", "Ноутбук Lenovo IdeaPad 3", 150_000);
      const { adapter, calls } = responseAdapter(url => {
        const offset = Number(url.searchParams.get("offset"));
        const offers = offset === 0 ? fullPage : offset === 50 ? [tail] : [];
        // Пустой links без next — прежний код мог принять его за конец выдачи
        return Response.json({ ...payload(offers), links: {} });
      });
      const res = await checkQueryWatchlist(db, adapter, target, {
        now: NOW,
        deepOffset: 50,
        maxDeepPages: 1,
        queue: false
      });
      expect(res).toMatchObject({
        status: "ok",
        fetched: 51,
        inserted: 51,
        matched: 51,
        complete: true
      });
      expect(res.nextOffset).toBeUndefined();
      expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0", "50"]);
    } finally {
      db.close();
    }
  });

  it("сохраняет и загружает курсоры глубокого обхода, игнорируя битые данные", async () => {
    const db = paidDb();
    try {
      expect(loadQueryDeepOffsets(db).size).toBe(0);
      saveQueryDeepOffsets(db, new Map([[7, 150], [9, 50]]));
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[7, 150], [9, 50]]);
      setMeta(db, "query_watch_deep_offsets", "{broken");
      expect(loadQueryDeepOffsets(db).size).toBe(0);
      setMeta(db, "query_watch_deep_offsets", JSON.stringify({ "7": 150, "0": 50, "9": -1, x: 50 }));
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[7, 150]]);
    } finally {
      db.close();
    }
  });

  it("сохраняет и загружает границы frontier, игнорируя битые данные", () => {
    const db = paidDb();
    try {
      expect(loadQueryFrontiers(db).size).toBe(0);
      saveQueryFrontiers(db, new Map([[7, NOW - 60_000], [9, NOW - 120_000]]));
      expect([...loadQueryFrontiers(db).entries()]).toEqual([
        [7, NOW - 60_000],
        [9, NOW - 120_000]
      ]);
      setMeta(db, "query_watch_frontiers", "{broken");
      expect(loadQueryFrontiers(db).size).toBe(0);
      setMeta(db, "query_watch_frontiers", JSON.stringify({ "7": NOW - 5000, "0": 100, "9": -1, x: 100 }));
      expect([...loadQueryFrontiers(db).entries()]).toEqual([[7, NOW - 5000]]);
    } finally {
      db.close();
    }
  });

  it("цикл запоминает курсор глубокого обхода в БД и продолжает с него после перезапуска", async () => {
    vi.useFakeTimers();
    const db = paidDb();
    try {
      const wl = addWatchlist(db, "ноутбук");
      const pageOffers = (offset: number) =>
        offset < 14
          ? [
              queryOffer(`nb-${offset}`, `Ноутбук ASUS Vivobook ${offset} A`, 200_000),
              queryOffer(`nb-${offset}b`, `Ноутбук Lenovo IdeaPad ${offset} B`, 160_000)
            ]
          : offset === 14
            ? [queryOffer("nb-last", "Ноутбук HP Pavilion 14", 140_000)]
            : [];
      const makeRun = () => {
        const calls: number[] = [];
        const adapter = new OlxKzAdapter({
          apiUrl: API,
          limit: 2,
          fetchImpl: async (input) => {
            const url = new URL(input);
            const offset = Number(url.searchParams.get("offset"));
            calls.push(offset);
            return Response.json({ ...payload(pageOffers(offset)), links: {} });
          }
        });
        return { adapter, calls };
      };

      const firstRun = makeRun();
      const loop1 = createQueryWatchLoop(db, firstRun.adapter, 60_000, () => undefined);
      loop1.start();
      await vi.advanceTimersByTimeAsync(2000);
      loop1.stop();
      await loop1.whenIdle();
      // Первая страница и 4 дополнительные: пауза между страницами укладывается в 2 с
      expect(firstRun.calls).toEqual([0, 2, 4, 6, 8]);
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);

      const secondRun = makeRun();
      const loop2 = createQueryWatchLoop(db, secondRun.adapter, 60_000, () => undefined);
      loop2.start();
      await vi.advanceTimersByTimeAsync(2000);
      loop2.stop();
      await loop2.whenIdle();
      // Перезапуск продолжает с сохранённого смещения, а не начинает со второй страницы
      expect(secondRun.calls).toEqual([0, 10, 12, 14]);
      expect(loadQueryDeepOffsets(db).size).toBe(0);
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("isQueryWatchlist отличает произвольный поиск от телефонного", () => {
    expect(isQueryWatchlist(parseQuery("ноутбук"))).toBe(true);
    expect(isQueryWatchlist(parseQuery("iphone 13 pro 256"))).toBe(false);
    expect(isQueryWatchlist(null)).toBe(false);
  });

  it("сохраняет только релевантные старые объявления как generic и дедуплицирует", async () => {
    const db = paidDb();
    const wl = addWatchlist(db, "ноутбук");
    const laptop = queryOffer("101", "Ноутбук ASUS Vivobook 16 512GB", 250000);
    const tv = queryOffer("102", "Телевизор Samsung 43 дюйма", 180000, { description: "Отличное состояние" });
    const { adapter, calls } = adapterWith(() => [laptop, tv]);

    const [target] = getActiveQueryWatchlists(db);
    expect(target.id).toBe(wl);
    const res = await checkQueryWatchlist(db, adapter, target, { now: NOW, queue: false });
    expect(res).toMatchObject({
      status: "ok",
      fetched: 2,
      relevant: 1,
      inserted: 1,
      matched: 1,
      complete: true,
      retryAfterMs: null
    });
    expect(calls[0].searchParams.get("query")).toBe("ноутбук");
    expect(calls[0].searchParams.has("category_id")).toBe(false);

    const rows = db.prepare("SELECT * FROM listings").all() as unknown as {
      id: string;
      external_id: string;
      category: string;
      model_key: string | null;
      model_name: string | null;
      brand: string | null;
      storage_gb: number | null;
      ram_gb: number | null;
      market_estimate: number | null;
      range_low: number | null;
      range_high: number | null;
      discount_pct: number | null;
      verdict: string;
      valuation_json: string;
      caught_at: number;
      latency_ms: number;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
    }[];
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({
      external_id: "101",
      category: "electronics",
      model_key: "g:asus-vivobook-16",
      model_name: "ASUS VivoBook 16",
      brand: null,
      storage_gb: null,
      ram_gb: null,
      market_estimate: null,
      range_low: null,
      range_high: null,
      discount_pct: null,
      verdict: "unknown",
      caught_at: NOW,
      latency_ms: 120 * 24 * 3600 * 1000,
      refreshed_at: NOW - 60_000,
      discovery_latency_ms: null,
      discovery_kind: "query"
    });
    const valuation = JSON.parse(row.valuation_json) as {
      method: string;
      verdict: string;
      marketEstimate: number | null;
      rangeLow: number | null;
      rangeHigh: number | null;
      discountPct: number | null;
    };
    expect(valuation).toMatchObject({
      method: "none",
      verdict: "unknown",
      marketEstimate: null,
      rangeLow: null,
      rangeHigh: null,
      discountPct: null
    });
    const detail = getListingDetail(db, row.id)!;
    expect(detail.category).toBe("electronics");
    expect(detail.verdict).toBe("unknown");
    expect(detail.alertCount).toBe(1);
    // Возраст на момент обнаружения виден отдельно; перехват после обновления OLX для query-лота не измеряется
    expect(detail.latencyMs).toBe(120 * 24 * 3600 * 1000);
    expect(detail.refreshedAt).toBe(NOW - 60_000);
    expect(detail.discoveryLatencyMs).toBeNull();
    expect(detail.discoveryKind).toBe("query");
    expect((db.prepare("SELECT matches_total FROM watchlists WHERE id = ?").get(wl) as { matches_total: number }).matches_total).toBe(1);
    const alerts = db.prepare("SELECT listing_id, watchlist_id FROM alerts").all() as unknown as {
      listing_id: string;
      watchlist_id: number;
    }[];
    expect(alerts).toEqual([{ listing_id: row.id, watchlist_id: wl }]);

    const again = await checkQueryWatchlist(db, adapter, target, { now: NOW + 1000, queue: false });
    expect(again).toMatchObject({ status: "ok", inserted: 0, matched: 0 });
    expect(count(db, "listings")).toBe(1);
    expect(count(db, "alerts")).toBe(1);
    db.close();
  });

  it("будущий last_refresh_time не сохраняется, а query-лот не даёт замера перехвата", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук");
    const future = queryOffer("150", "Ноутбук ASUS Vivobook 16", 250000, {
      last_refresh_time: new Date(NOW + 60_000).toISOString()
    });
    const { adapter } = adapterWith(() => [future]);
    const res = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(res).toMatchObject({ status: "ok", inserted: 1, matched: 1 });
    const row = db
      .prepare("SELECT caught_at, latency_ms, refreshed_at, discovery_latency_ms, discovery_kind FROM listings")
      .get() as unknown as {
      caught_at: number;
      latency_ms: number;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
    };
    expect(row).toEqual({
      caught_at: NOW,
      latency_ms: 120 * 24 * 3600 * 1000,
      refreshed_at: null,
      discovery_latency_ms: null,
      discovery_kind: "query"
    });
    db.close();
  });

  it("локально применяет цену, город и ключевые слова", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук до 150к Алматы");
    const offers = [
      queryOffer("201", "Ноутбук ASUS Vivobook 16", 250000),
      queryOffer("202", "Ноутбук Lenovo IdeaPad 3", 120000, { location: { city: { name: "Шымкент" } } }),
      queryOffer("203", "Наушники Sony WH-1000XM5", 50000),
      queryOffer("204", "Ноутбук HP Pavilion 15", 140000)
    ];
    const { adapter } = adapterWith(() => offers);
    const res = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(res).toMatchObject({ status: "ok", checked: 1, fetched: 4, inserted: 1, matched: 1 });
    const rows = db.prepare("SELECT external_id FROM listings").all() as unknown as { external_id: string }[];
    expect(rows.map((r) => r.external_id)).toEqual(["204"]);
    db.close();
  });

  it("существующему объявлению создаёт алерт новому поиску без Telegram (queue:false)", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук");
    const offers = [queryOffer("301", "Ноутбук ASUS Vivobook 16", 250000)];
    const { adapter } = adapterWith(() => offers);
    const first = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(first.matched).toBe(1);

    const second = addWatchlist(db, "vivobook");
    const res = await checkQueryWatchlists(db, adapter, { now: NOW + 1000, queue: true, watchlistId: second });
    expect(res).toMatchObject({ status: "ok", inserted: 0, matched: 1 });
    expect(count(db, "listings")).toBe(1);
    expect(count(db, "alerts")).toBe(2);
    expect(count(db, "notifications")).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE watchlist_id = ?").get(second) as { n: number }).n).toBe(1);
    db.close();
  });

  it("queue:false при доборе не ставит Telegram, queue:true ставит только для нового лота", async () => {
    const db = paidDb();
    const wl = addWatchlist(db, "ноутбук");
    const offer1 = queryOffer("401", "Ноутбук ASUS Vivobook 16", 250000);
    const offer2 = queryOffer("402", "Ноутбук Lenovo IdeaPad 3", 180000);
    const { adapter } = adapterWith((_url, call) => (call === 1 ? [offer1] : [offer1, offer2]));

    const first = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(first).toMatchObject({ status: "ok", inserted: 1, matched: 1 });
    expect(count(db, "notifications")).toBe(0);

    const second = await checkQueryWatchlists(db, adapter, { now: NOW + 1000, queue: true });
    expect(second).toMatchObject({ status: "ok", inserted: 1, matched: 1 });
    expect(count(db, "notifications")).toBe(1);
    const n = db
      .prepare(
        "SELECT l.external_id AS external_id, n.watchlist_ids AS watchlist_ids FROM notifications n JOIN listings l ON l.id = n.listing_id"
      )
      .get() as { external_id: string; watchlist_ids: string };
    expect(n.external_id).toBe("402");
    expect(JSON.parse(n.watchlist_ids)).toEqual([wl]);
    db.close();
  });

  it("снижение цены существующего query-лота пишет историю и шлёт price_drop только с queue:true", async () => {
    const db = paidDb();
    const wl = addWatchlist(db, "ноутбук");
    const offerAt = (price: number) => queryOffer("501", "Ноутбук ASUS Vivobook 16", price);
    let current = offerAt(250_000);
    const { adapter } = adapterWith(() => [current]);

    const initial = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(initial).toMatchObject({ status: "ok", inserted: 1, matched: 1 });
    expect(count(db, "notifications")).toBe(0);
    const listingId = (db.prepare("SELECT id FROM listings").get() as { id: string }).id;
    expect(
      getListingDetail(db, listingId)!.priceHistory.map((p) => ({
        kind: p.kind,
        price: p.price,
        oldPrice: p.oldPrice,
        observedAt: p.observedAt
      }))
    ).toEqual([{ kind: "initial", price: 250_000, oldPrice: null, observedAt: NOW }]);

    // queue:false — история и цена обновляются, но уведомление не ставится.
    current = offerAt(230_000);
    const quiet = await checkQueryWatchlists(db, adapter, { now: NOW + 1000, queue: false });
    expect(quiet).toMatchObject({ status: "ok", inserted: 0, matched: 0 });
    expect(count(db, "notifications")).toBe(0);
    let detail = getListingDetail(db, listingId)!;
    expect(detail.price).toBe(230_000);
    expect(detail.previousPrice).toBe(250_000);
    expect(detail.priceChangedAt).toBe(NOW + 1000);
    expect(detail.priceHistory.map((p) => p.kind)).toEqual(["drop", "initial"]);

    // queue:true — снижение ставится в очередь с уникальным ключом изменения.
    current = offerAt(220_000);
    const loud = await checkQueryWatchlists(db, adapter, { now: NOW + 2000, queue: true });
    expect(loud).toMatchObject({ status: "ok", inserted: 0, matched: 0 });
    expect(count(db, "notifications")).toBe(1);
    const notif = db
      .prepare("SELECT dedupe_key, listing_id, kind, watchlist_ids FROM notifications")
      .get() as unknown as { dedupe_key: string; listing_id: string; kind: string; watchlist_ids: string };
    expect(notif).toMatchObject({
      dedupe_key: `price_drop:${listingId}:${NOW + 2000}:230000:220000`,
      listing_id: listingId,
      kind: "price_drop"
    });
    expect(JSON.parse(notif.watchlist_ids)).toEqual([wl]);
    detail = getListingDetail(db, listingId)!;
    expect(detail.priceHistory[0]).toMatchObject({
      kind: "drop",
      price: 220_000,
      oldPrice: 230_000,
      observedAt: NOW + 2000
    });
    expect(detail.previousPrice).toBe(230_000);
    expect(detail.priceChangedAt).toBe(NOW + 2000);

    // Повтор с той же ценой не пишет историю и не дублирует уведомление.
    const same = await checkQueryWatchlists(db, adapter, { now: NOW + 3000, queue: true });
    expect(same).toMatchObject({ status: "ok", inserted: 0, matched: 0 });
    expect(getListingDetail(db, listingId)!.priceHistory).toHaveLength(3);
    expect(count(db, "notifications")).toBe(1);

    // Рост пишется в историю, но price_drop не шлётся; previousPrice — старая цена последнего изменения.
    current = offerAt(240_000);
    const rise = await checkQueryWatchlists(db, adapter, { now: NOW + 4000, queue: true });
    expect(rise).toMatchObject({ status: "ok", inserted: 0, matched: 0 });
    detail = getListingDetail(db, listingId)!;
    expect(detail.price).toBe(240_000);
    expect(detail.priceHistory[0]).toMatchObject({
      kind: "rise",
      price: 240_000,
      oldPrice: 220_000,
      observedAt: NOW + 4000
    });
    expect(detail.previousPrice).toBe(220_000);
    expect(detail.priceChangedAt).toBe(NOW + 4000);
    expect(count(db, "notifications")).toBe(1);

    // Без алерта в момент снижения price_drop не ставится; matchAndAlert лишь создаёт новый in-app алерт.
    db.prepare("DELETE FROM alerts").run();
    current = offerAt(210_000);
    const noAlert = await checkQueryWatchlists(db, adapter, { now: NOW + 5000, queue: true });
    expect(noAlert).toMatchObject({ status: "ok", inserted: 0, matched: 1 });
    expect(getListingDetail(db, listingId)!.priceHistory).toHaveLength(5);
    expect(count(db, "alerts")).toBe(1);
    expect(count(db, "notifications")).toBe(1);
    db.close();
  });

  it("снижение цены на глубокой странице обновляет историю, но не ставит price_drop в очередь", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const target = getActiveQueryWatchlists(db)[0];
      let phase = 0;
      const { adapter } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (phase === 0) {
          return okOffers([
            queryOffer("deep-501", "Ноутбук ASUS Vivobook 16", 250_000),
            queryOffer("deep-502", "Ноутбук Lenovo IdeaPad 3", 200_000)
          ]);
        }
        if (offset === 0) {
          return okOffers([
            queryOffer("head-601", "Ноутбук HP Pavilion 15", 190_000),
            queryOffer("head-602", "Ноутбук Dell Inspiron 15", 180_000)
          ]);
        }
        if (offset === 2) {
          return okOffers([queryOffer("deep-501", "Ноутбук ASUS Vivobook 16", 220_000)]);
        }
        return okOffers([]);
      }, 2);

      const initial = await checkQueryWatchlist(db, adapter, target, { now: NOW, queue: false });
      expect(initial).toMatchObject({ status: "ok", inserted: 2, matched: 2 });
      const listingId = (
        db.prepare("SELECT id FROM listings WHERE external_id = 'deep-501'").get() as { id: string }
      ).id;

      phase = 1;
      const deep = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 1000,
        queue: true,
        deepOffset: 2,
        maxDeepPages: 1
      });
      expect(deep).toMatchObject({ status: "ok", inserted: 2, matched: 2, complete: true });
      const detail = getListingDetail(db, listingId)!;
      expect(detail.price).toBe(220_000);
      expect(detail.priceHistory.map((p) => p.kind)).toEqual(["drop", "initial"]);
      expect(detail.priceHistory[0]).toMatchObject({ price: 220_000, oldPrice: 250_000, observedAt: NOW + 1000 });
      // Новые лоты с первой страницы уведомляют, а снижение цены на глубокой странице — только история.
      expect(count(db, "alerts")).toBe(4);
      const kinds = (
        db
          .prepare(
            "SELECT n.kind AS kind FROM notifications n JOIN listings l ON l.id = n.listing_id WHERE l.external_id LIKE 'head-%' ORDER BY l.external_id"
          )
          .all() as { kind: string }[]
      ).map((r) => r.kind);
      expect(kinds).toEqual(["alert", "alert"]);
      expect(count(db, "notifications")).toBe(2);
      const notifIds = (
        db
          .prepare("SELECT l.external_id AS id FROM notifications n JOIN listings l ON l.id = n.listing_id ORDER BY l.external_id")
          .all() as { id: string }[]
      ).map((r) => r.id);
      expect(notifIds).toEqual(["head-601", "head-602"]);
    } finally {
      db.close();
    }
  });

  it("снижение цены на странице overflow добора ставит price_drop в очередь", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const target = getActiveQueryWatchlists(db)[0];
      const at = (id: string, title: string, refreshMs: number, price: number) =>
        queryOffer(id, title, price, { last_refresh_time: new Date(refreshMs).toISOString() });
      let phase = 0;
      const { adapter } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (phase === 0) {
          return okOffers([
            at("ov-1", "Ноутбук ASUS Vivobook 16", NOW - 60_000, 250_000),
            at("ov-2", "Ноутбук Lenovo IdeaPad 3", NOW - 120_000, 200_000)
          ]);
        }
        if (offset === 0) {
          return okOffers([
            at("ov-new-1", "Ноутбук HP Pavilion 15", NOW - 10_000, 220_000),
            at("ov-new-2", "Ноутбук Dell Inspiron 15", NOW - 20_000, 210_000)
          ]);
        }
        if (offset === 2) {
          return okOffers([
            at("ov-1", "Ноутбук ASUS Vivobook 16", NOW - 60_000, 230_000),
            at("ov-2", "Ноутбук Lenovo IdeaPad 3", NOW - 120_000, 200_000)
          ]);
        }
        return okOffers([]);
      }, 2);

      const first = await checkQueryWatchlist(db, adapter, target, { now: NOW, queue: false });
      expect(first).toMatchObject({ status: "ok", inserted: 2, frontier: NOW - 60_000 });
      const listingId = (db.prepare("SELECT id FROM listings WHERE external_id = 'ov-1'").get() as { id: string }).id;

      phase = 1;
      const second = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 1000,
        queue: true,
        frontier: first.frontier,
        overflowPages: 3
      });
      expect(second).toMatchObject({ status: "ok", inserted: 2, frontier: NOW - 10_000 });
      expect(getListingDetail(db, listingId)!.priceHistory.map((p) => p.kind)).toEqual(["drop", "initial"]);
      const rows = db
        .prepare("SELECT kind, listing_id FROM notifications ORDER BY id")
        .all() as { kind: string; listing_id: string }[];
      expect(rows.filter((r) => r.kind === "price_drop")).toHaveLength(1);
      expect(rows.filter((r) => r.kind === "price_drop")[0].listing_id).toBe(listingId);
      expect(rows.filter((r) => r.kind === "alert")).toHaveLength(2);
      expect(count(db, "notifications")).toBe(3);
    } finally {
      db.close();
    }
  });

  it("проверяет только активные поиски без модели и последовательно", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук");
    addWatchlist(db, "телевизор", { active: false });
    addWatchlist(db, "iphone 13 pro 256");
    addWatchlist(db, "монитор");

    const seenQueries: string[] = [];
    let active = 0;
    let maxConcurrent = 0;
    const adapter = {
      fetchQueryListings: async (query: string): Promise<OlxFeedBatch> => {
        seenQueries.push(query);
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        await sleep(5);
        active--;
        return {
          offers: [],
          organicCount: 0,
          promotedCount: 0,
          skipped: { stale: 0, noPrice: 0, invalid: 0, inactive: 0, currency: 0 }
        };
      }
    } as unknown as OlxKzAdapter;

    const res = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(res).toMatchObject({ status: "ok", checked: 2, fetched: 0, inserted: 0, matched: 0 });
    expect(seenQueries).toEqual(["ноутбук", "монитор"]);
    expect(maxConcurrent).toBe(1);
    expect(getActiveQueryWatchlists(db).map((t) => t.query)).toEqual(["ноутбук", "монитор"]);
    db.close();
  });

  it("блокировка OLX возвращает status blocked и retryAfterMs без исключения", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук");
    const adapter = new OlxKzAdapter({
      apiUrl: API,
      fetchImpl: async () => new Response("blocked", { status: 429, headers: { "retry-after": "30" } })
    });
    const res = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(res).toMatchObject({ status: "blocked", retryAfterMs: 30000, inserted: 0, matched: 0 });
    expect(count(db, "listings")).toBe(0);
    db.close();
  });

  it("ретеншн: история виденных OLX-лотов не даёт повторно вставить и уведомить старый лот", async () => {
    const db = paidDb();
    const wl = addWatchlist(db, "ноутбук");
    const oldOffer = queryOffer("601", "Ноутбук ASUS Vivobook 16", 200000);
    const newOffer = queryOffer("602", "Ноутбук Lenovo IdeaPad 3", 150000);
    let offers = [oldOffer];
    const { adapter } = adapterWith(() => offers);
    const first = await checkQueryWatchlists(db, adapter, { now: NOW, queue: true });
    expect(first).toMatchObject({ status: "ok", inserted: 1, matched: 1 });
    expect(count(db, "notifications")).toBe(1);

    // Имитируем удаление по ретеншну: лот, алерты и очередь удалены, история виденных остаётся.
    db.exec("DELETE FROM alerts; DELETE FROM notifications; DELETE FROM listings;");

    const second = await checkQueryWatchlists(db, adapter, { now: NOW + 30 * 24 * 3600 * 1000, queue: true });
    expect(second).toMatchObject({ status: "ok", inserted: 0, matched: 0 });
    expect(count(db, "listings")).toBe(0);
    expect(count(db, "alerts")).toBe(0);
    expect(count(db, "notifications")).toBe(0);

    offers = [oldOffer, newOffer];
    const third = await checkQueryWatchlists(db, adapter, { now: NOW + 30 * 24 * 3600 * 1000 + 1000, queue: true });
    expect(third).toMatchObject({ status: "ok", inserted: 1, matched: 1 });
    expect(count(db, "listings")).toBe(1);
    expect(count(db, "alerts")).toBe(1);
    expect(count(db, "notifications")).toBe(1);
    const n = db
      .prepare("SELECT l.external_id AS external_id, n.watchlist_ids AS watchlist_ids FROM notifications n JOIN listings l ON l.id = n.listing_id")
      .get() as { external_id: string; watchlist_ids: string };
    expect(n.external_id).toBe("602");
    expect(JSON.parse(n.watchlist_ids)).toEqual([wl]);
    db.close();
  });

  it("URL произвольного поиска сохраняет значимые числа, а матчер отсекает неверные варианты", async () => {
    const db = paidDb();
    addWatchlist(db, "playstation 5");
    addWatchlist(db, "ноутбук ASUS Vivobook 16 до 250к");
    const psOffers = [
      queryOffer("701", "Sony PlayStation 5 Slim", 50000),
      queryOffer("702", "Sony PlayStation 4", 30000)
    ];
    const laptopOffers = [
      queryOffer("703", "Ноутбук ASUS Vivobook 16 512GB", 220000),
      queryOffer("704", "Ноутбук ASUS Vivobook 15 512GB", 200000),
      queryOffer("705", "Ноутбук ASUS Vivobook 16 512GB", 280000)
    ];
    const { adapter, calls } = adapterWith((url) =>
      url.searchParams.get("query") === "playstation 5" ? psOffers : laptopOffers
    );
    const res = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(res).toMatchObject({ status: "ok", checked: 2, inserted: 2, matched: 2 });
    const queries = calls.map((c) => c.searchParams.get("query"));
    expect(queries).toContain("playstation 5");
    expect(queries).toContain("ноутбук asus vivobook 16");
    const rows = db.prepare("SELECT external_id FROM listings ORDER BY external_id").all() as unknown as {
      external_id: string;
    }[];
    expect(rows.map((r) => r.external_id)).toEqual(["701", "703"]);
    const valuation = db.prepare(
      "SELECT model_name, comps, market_estimate, range_low, range_high FROM listings WHERE external_id = '703'"
    ).get();
    expect(valuation).toMatchObject({
      model_name: "ASUS VivoBook 16",
      comps: 1,
      market_estimate: 224000,
      range_low: 168000,
      range_high: 280000
    });
    expect(db.prepare("SELECT market_estimate FROM listings WHERE external_id = '701'").get())
      .toMatchObject({ market_estimate: null });
    db.close();
  });

  it("ошибка одного независимого поиска не останавливает остальные, но проход получает status error", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук");
    addWatchlist(db, "монитор");
    const monitor = queryOffer("951", "Монитор Dell 24", 50000);
    const { adapter, calls } = responseAdapter((url) => {
      if (url.searchParams.get("query") === "ноутбук") throw new Error("boom");
      return okOffers([monitor]);
    });
    const res = await checkQueryWatchlists(db, adapter, { now: NOW, queue: false });
    expect(res).toMatchObject({ status: "error", checked: 2, inserted: 1, matched: 1 });
    expect(res.results.map((r) => r.status)).toEqual(["error", "ok"]);
    expect(res.note).toContain("ошибки в 1 из 2");
    expect(res.note).toContain("boom");
    expect(calls.map((c) => c.searchParams.get("query"))).toEqual(["ноутбук", "монитор"]);
    expect(count(db, "listings")).toBe(1);
    db.close();
  });

  it("цикл: частичный сбой стартового добора не блокирует другие поиски и переводит завершённый добор в плановый режим", async () => {
    vi.useFakeTimers();
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const monitorId = addWatchlist(db, "монитор");
      const laptopId = 1;
      const monitor1 = queryOffer("951", "Монитор Dell 24", 50000);
      const monitor2 = queryOffer("952", "Монитор LG 27", 70000);
      const laptop1 = queryOffer("953", "Ноутбук ASUS Vivobook 16", 200000);
      const laptop2 = queryOffer("954", "Ноутбук Lenovo IdeaPad 3", 150000);
      let recover = false;
      const laptopCalls = { n: 0 };
      const { adapter, calls } = responseAdapter((url) => {
        const query = url.searchParams.get("query");
        if (query === "ноутбук") {
          laptopCalls.n++;
          if (!recover) throw new Error("olx down");
          return okOffers(laptopCalls.n === 3 ? [laptop1] : [laptop1, laptop2]);
        }
        // Монитор: во втором проходе появляется свежий лот
        return okOffers(calls.length <= 2 ? [monitor1] : [monitor1, monitor2]);
      });
      const logs: string[] = [];
      const loop = createQueryWatchLoop(db, adapter, 1000, (m) => logs.push(m));
      loop.start();

      // Проход 1: ноутбук упал, монитор всё равно проверен и сохранён тихо (добор)
      await vi.advanceTimersByTimeAsync(0);
      expect(laptopCalls.n).toBe(1);
      expect(count(db, "listings")).toBe(1);
      expect(count(db, "notifications")).toBe(0);
      expect(logs.some((l) => l.includes("(error)") && l.includes("через 2 с"))).toBe(true);

      // Проход 2 через локальный backoff 2 с: монитор уже догружен → новый лот идёт в очередь
      await vi.advanceTimersByTimeAsync(1999);
      expect(laptopCalls.n).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(laptopCalls.n).toBe(2);
      expect(count(db, "listings")).toBe(2);
      expect(count(db, "notifications")).toBe(1);
      const n1 = db
        .prepare("SELECT l.external_id AS external_id, n.watchlist_ids AS watchlist_ids FROM notifications n JOIN listings l ON l.id = n.listing_id")
        .get() as { external_id: string; watchlist_ids: string };
      expect(n1.external_id).toBe("952");
      expect(JSON.parse(n1.watchlist_ids)).toEqual([monitorId]);
      expect(logs.some((l) => l.includes("через 4 с"))).toBe(true);

      // Проход 3 через 4 с: ноутбук восстановился; его добор завершается тихо
      recover = true;
      await vi.advanceTimersByTimeAsync(3999);
      expect(laptopCalls.n).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(laptopCalls.n).toBe(3);
      expect(count(db, "listings")).toBe(3);
      expect(count(db, "notifications")).toBe(1);
      expect(logs.some((l) => l.includes("добор без уведомлений завершён"))).toBe(true);

      // Проход 4 через плановый интервал 1 с: новый лот ноутбука получает Telegram
      await vi.advanceTimersByTimeAsync(1000);
      expect(laptopCalls.n).toBe(4);
      expect(count(db, "listings")).toBe(4);
      expect(count(db, "notifications")).toBe(2);
      const n2 = db
        .prepare("SELECT l.external_id AS external_id, n.watchlist_ids AS watchlist_ids FROM notifications n JOIN listings l ON l.id = n.listing_id WHERE l.external_id = '954'")
        .get() as { external_id: string; watchlist_ids: string };
      expect(n2.external_id).toBe("954");
      expect(JSON.parse(n2.watchlist_ids)).toEqual([laptopId]);
      expect(logs.some((l) => l.includes("плановая проверка"))).toBe(true);

      loop.stop();
      await loop.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("цикл уважает длинный Retry-After (3600 с) как минимальную паузу после блокировки", async () => {
    vi.useFakeTimers();
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const { adapter, calls } = responseAdapter((_url, call) =>
        call === 1
          ? new Response("blocked", { status: 429, headers: { "retry-after": "3600" } })
          : okOffers([])
      );
      const logs: string[] = [];
      const loop = createQueryWatchLoop(db, adapter, 1000, (m) => logs.push(m));
      loop.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);
      expect(logs.some((l) => l.includes("(blocked)") && l.includes("через 3600 с"))).toBe(true);

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3600_000 - 15 * 60_000 - 1);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(2);

      loop.stop();
      await loop.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("цикл: добор queue:false, затем плановая проверка queue:true только для нового лота", async () => {
    const db = paidDb();
    addWatchlist(db, "ноутбук");
    const offer1 = queryOffer("501", "Ноутбук ASUS Vivobook 16", 250000);
    const offer2 = queryOffer("502", "Ноутбук Lenovo IdeaPad 3", 180000);
    const { adapter, calls } = adapterWith((_url, call) => (call === 1 ? [offer1] : [offer1, offer2]));
    const logs: string[] = [];
    const loop = createQueryWatchLoop(db, adapter, 100, (m) => logs.push(m));
    loop.start();

    const deadline = Date.now() + 2500;
    while (count(db, "listings") < 2 && Date.now() < deadline) await sleep(20);
    loop.stop();
    await loop.whenIdle();

    expect(count(db, "listings")).toBe(2);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(count(db, "alerts")).toBe(2);
    expect(count(db, "notifications")).toBe(1);
    const n = db
      .prepare(
        "SELECT l.external_id AS external_id FROM notifications n JOIN listings l ON l.id = n.listing_id"
      )
      .get() as { external_id: string };
    expect(n.external_id).toBe("502");

    const callsAfterStop = calls.length;
    await sleep(180);
    expect(calls.length).toBe(callsAfterStop);
    db.close();
  });

  it("fast-цикл: стартовый глубокий проход, затем лёгкие только по первой странице и полный обход по расписанию", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = paidDb();
    try {
      const wl = addWatchlist(db, "ноутбук");
      const calls: number[] = [];
      let phase = 0;
      const pageOffers = (offset: number): Record<string, unknown>[] => {
        if (offset === 0) {
          if (phase === 0) {
            return [
              queryOffer("f-0", "Ноутбук ASUS Vivobook 16", 250000),
              queryOffer("f-1", "Ноутбук Lenovo IdeaPad 3", 180000)
            ];
          }
          if (phase === 1) {
            return [
              queryOffer("f-new", "Ноутбук HP Pavilion 15", 210000),
              queryOffer("f-0", "Ноутбук ASUS Vivobook 16", 250000)
            ];
          }
          return [
            queryOffer("f-deep-new", "Ноутбук MSI Modern 14", 195000),
            queryOffer("f-0", "Ноутбук ASUS Vivobook 16", 250000)
          ];
        }
        if (offset <= 8) {
          return [
            queryOffer(`f-${offset}-a`, `Ноутбук Dell Inspiron ${offset} A`, 190000),
            queryOffer(`f-${offset}-b`, `Ноутбук Acer Aspire ${offset} B`, 170000)
          ];
        }
        return [];
      };
      const adapter = new OlxKzAdapter({
        apiUrl: API,
        limit: 2,
        fetchImpl: async (input) => {
          const url = new URL(input);
          const offset = Number(url.searchParams.get("offset"));
          calls.push(offset);
          return Response.json(payload(pageOffers(offset)));
        }
      });
      const logs: string[] = [];
      const loop = createQueryWatchLoop(db, adapter, 60_000, (m) => logs.push(m), {
        isFastMode: () => true,
        fastIntervalMs: 1000,
        fastFullScanMs: 3500
      });
      loop.start();

      // Первый проход в fast-режиме — полный: 1 + 4 дополнительные страницы, тихий добор.
      await vi.advanceTimersByTimeAsync(750);
      expect(calls).toEqual([0, 2, 4, 6, 8]);
      expect(count(db, "notifications")).toBe(0);
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);
      expect(logs.some((l) => l.includes("добор без уведомлений завершён"))).toBe(true);

      // Лёгкий проход через fastIntervalMs(1000): только первая страница, новый лот в очереди,
      // курсор глубокого обхода не сбрасывается.
      phase = 1;
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toEqual([0]);
      expect(count(db, "notifications")).toBe(1);
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);
      expect(logs.some((l) => l.includes("быстрый проход (fast)"))).toBe(true);

      // Следующие лёгкие проходы снова читают только первую страницу.
      for (let i = 0; i < 2; i++) {
        calls.length = 0;
        await vi.advanceTimersByTimeAsync(1000);
        expect(calls).toEqual([0]);
        expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);
      }

      // Прошёл fastFullScanMs(3500) — снова полный проход с сохранённого курсора.
      calls.length = 0;
      phase = 2;
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toEqual([0, 10]);
      expect(loadQueryDeepOffsets(db).size).toBe(0);
      expect(logs.some((l) => l.includes("полный обход (fast)"))).toBe(true);

      loop.stop();
      await loop.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("fast-цикл: wake сразу запускает проход и переключает интервал на лету", async () => {
    vi.useFakeTimers();
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      let fast = false;
      const { adapter, calls } = responseAdapter(() => okOffers([]));
      const loop = createQueryWatchLoop(db, adapter, 60_000, () => undefined, {
        isFastMode: () => fast,
        fastIntervalMs: 1000,
        fastFullScanMs: 60_000
      });
      loop.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);

      // В обычном режиме следующий проход через минуту — wake будит сразу.
      fast = true;
      loop.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(3);

      loop.stop();
      await loop.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("frontier: переполнение первой страницы дочитывает страницы до границы и ставит новые лоты в очередь", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const target = getActiveQueryWatchlists(db)[0];
      const at = (id: string, title: string, refreshMs: number, price: number) =>
        queryOffer(id, title, price, { last_refresh_time: new Date(refreshMs).toISOString() });
      let phase = 0;
      const { adapter, calls } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (phase === 0) {
          return okOffers([
            at("old-1", "Ноутбук ASUS старый 1", NOW - 60_000, 250000),
            at("old-2", "Ноутбук Lenovo старый 2", NOW - 120_000, 180000)
          ]);
        }
        if (offset === 0) {
          return okOffers([
            at("new-1", "Ноутбук HP новый 1", NOW - 10_000, 220000),
            at("new-2", "Ноутбук Dell новый 2", NOW - 20_000, 210000)
          ]);
        }
        if (offset === 2) {
          return okOffers([
            at("mid-3", "Ноутбук Acer средний 3", NOW - 30_000, 200000),
            at("reached-4", "Ноутбук MSI старый 4", NOW - 70_000, 190000)
          ]);
        }
        return okOffers([]);
      }, 2);

      const first = await checkQueryWatchlist(db, adapter, target, { now: NOW, queue: false });
      expect(first).toMatchObject({ status: "ok", inserted: 2, frontier: NOW - 60_000 });
      expect(count(db, "notifications")).toBe(0);

      phase = 1;
      calls.length = 0;
      const second = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 1000,
        queue: true,
        frontier: first.frontier,
        overflowPages: 3
      });
      expect(calls.map((u) => u.searchParams.get("offset"))).toEqual(["0", "2"]);
      expect(second).toMatchObject({
        status: "ok",
        fetched: 4,
        inserted: 4,
        matched: 4,
        frontier: NOW - 10_000
      });
      expect(count(db, "listings")).toBe(6);
      expect(count(db, "notifications")).toBe(4);
      const notified = (
        db
          .prepare(
            "SELECT l.external_id AS id FROM notifications n JOIN listings l ON l.id = n.listing_id ORDER BY l.external_id"
          )
          .all() as { id: string }[]
      ).map((r) => r.id);
      expect(notified).toEqual(["mid-3", "new-1", "new-2", "reached-4"]);
    } finally {
      db.close();
    }
  });

  it("frontier: без overflowPages граница не сдвигается, а дошедшая до границы страница не вызывает добор", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const target = getActiveQueryWatchlists(db)[0];
      const at = (id: string, title: string, refreshMs: number, price: number) =>
        queryOffer(id, title, price, { last_refresh_time: new Date(refreshMs).toISOString() });
      let phase = 0;
      const { adapter, calls } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (phase === 0) {
          return okOffers([
            at("base-1", "Ноутбук ASUS базовый 1", NOW - 10_000, 250000),
            at("base-2", "Ноутбук Lenovo базовый 2", NOW - 20_000, 180000)
          ]);
        }
        if (phase === 1) {
          return okOffers([
            at("hi-1", "Ноутбук HP верх 1", NOW - 5_000, 220000),
            at("hi-2", "Ноутбук Dell верх 2", NOW - 6_000, 210000)
          ]);
        }
        if (phase === 2) {
          if (offset === 0) {
            return okOffers([
              at("hi-1", "Ноутбук HP верх 1", NOW - 5_000, 220000),
              at("hi-2", "Ноутбук Dell верх 2", NOW - 6_000, 210000)
            ]);
          }
          if (offset === 2) {
            return okOffers([
              at("mid-new", "Ноутбук Acer средний", NOW - 8_000, 200000),
              at("low-old", "Ноутбук MSI старый", NOW - 12_000, 190000)
            ]);
          }
        }
        if (phase === 3 && offset === 0) {
          return okOffers([
            at("fresh-1", "Ноутбук Huawei свежий", NOW - 1_000, 230000),
            at("low-old-2", "Ноутбук Honor старый", NOW - 12_000, 170000)
          ]);
        }
        return okOffers([]);
      }, 2);

      const first = await checkQueryWatchlist(db, adapter, target, { now: NOW, queue: false });
      expect(first).toMatchObject({ status: "ok", inserted: 2, frontier: NOW - 10_000 });

      // Первая страница переполнена, но добор не разрешён (например, глубокий проход):
      // читается только первая страница, граница остаётся прежней.
      phase = 1;
      calls.length = 0;
      const noOverflow = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 1000,
        queue: true,
        frontier: first.frontier
      });
      expect(calls.map((u) => u.searchParams.get("offset"))).toEqual(["0"]);
      expect(noOverflow).toMatchObject({ status: "ok", inserted: 2, frontier: NOW - 10_000 });

      // Следующий проход с добором закрывает тот же разрыв и ставит в очередь вытесненный лот.
      phase = 2;
      calls.length = 0;
      const closed = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 2000,
        queue: true,
        frontier: noOverflow.frontier,
        overflowPages: 3
      });
      expect(calls.map((u) => u.searchParams.get("offset"))).toEqual(["0", "2"]);
      expect(closed).toMatchObject({ status: "ok", inserted: 2, matched: 2, frontier: NOW - 5_000 });
      expect(count(db, "notifications")).toBe(4);

      // Первая страница уже доходит до новой границы (oldest <= frontier) — вторая не нужна.
      phase = 3;
      calls.length = 0;
      const reached = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 3000,
        queue: true,
        frontier: closed.frontier,
        overflowPages: 3
      });
      expect(calls.map((u) => u.searchParams.get("offset"))).toEqual(["0"]);
      expect(reached).toMatchObject({ status: "ok", inserted: 2, matched: 2, frontier: NOW - 1_000 });
      expect(count(db, "notifications")).toBe(6);
    } finally {
      db.close();
    }
  });

  it("frontier: ошибка страницы добора оставляет границу прежней и статус ok, следующий проход повторяет добор", async () => {
    const db = paidDb();
    try {
      addWatchlist(db, "ноутбук");
      const target = getActiveQueryWatchlists(db)[0];
      const at = (id: string, title: string, refreshMs: number, price: number) =>
        queryOffer(id, title, price, { last_refresh_time: new Date(refreshMs).toISOString() });
      let failOverflow = false;
      let secondPageReady = false;
      const { adapter, calls } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (offset === 0) {
          if (!secondPageReady) {
            return okOffers([
              at("base-1", "Ноутбук ASUS базовый 1", NOW - 60_000, 250000),
              at("base-2", "Ноутбук Lenovo базовый 2", NOW - 120_000, 180000)
            ]);
          }
          return okOffers([
            at("new-1", "Ноутбук HP новый 1", NOW - 10_000, 220000),
            at("new-2", "Ноутбук Dell новый 2", NOW - 20_000, 210000)
          ]);
        }
        if (offset === 2) {
          if (failOverflow) return new Response("fail", { status: 500 });
          return okOffers([
            at("mid-3", "Ноутбук Acer средний 3", NOW - 30_000, 200000),
            at("reached-4", "Ноутбук MSI старый 4", NOW - 70_000, 190000)
          ]);
        }
        return okOffers([]);
      }, 2);

      const first = await checkQueryWatchlist(db, adapter, target, { now: NOW, queue: false });
      expect(first).toMatchObject({ status: "ok", inserted: 2, frontier: NOW - 60_000 });

      secondPageReady = true;
      failOverflow = true;
      calls.length = 0;
      const failed = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 1000,
        queue: true,
        frontier: first.frontier,
        overflowPages: 3
      });
      expect(calls.map((u) => u.searchParams.get("offset"))).toEqual(["0", "2"]);
      expect(failed).toMatchObject({ status: "ok", inserted: 2, matched: 2, frontier: NOW - 60_000 });
      expect(failed.note).toContain("добор после переполнения не удался");
      expect(count(db, "notifications")).toBe(2);

      failOverflow = false;
      calls.length = 0;
      const retried = await checkQueryWatchlist(db, adapter, target, {
        now: NOW + 2000,
        queue: true,
        frontier: failed.frontier,
        overflowPages: 3
      });
      expect(calls.map((u) => u.searchParams.get("offset"))).toEqual(["0", "2"]);
      expect(retried).toMatchObject({ status: "ok", inserted: 2, matched: 2, frontier: NOW - 10_000 });
      expect(count(db, "notifications")).toBe(4);
    } finally {
      db.close();
    }
  });

  it("fast-цикл: лёгкий проход добирает переполненную первую страницу до границы и уведомляет о вытесненных лотах", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = paidDb();
    try {
      const wl = addWatchlist(db, "ноутбук");
      const at = (id: string, title: string, refreshMs: number, price: number) =>
        queryOffer(id, title, price, { last_refresh_time: new Date(refreshMs).toISOString() });
      let phase = 0;
      const { adapter, calls } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (offset === 0) {
          if (phase === 0) {
            return okOffers([
              at("head-1", "Ноутбук ASUS начальный 1", NOW - 60_000, 250000),
              at("head-2", "Ноутбук Lenovo начальный 2", NOW - 120_000, 180000)
            ]);
          }
          return okOffers([
            at("fresh-1", "Ноутбук HP свежий 1", NOW - 5_000, 220000),
            at("fresh-2", "Ноутбук Dell свежий 2", NOW - 6_000, 210000)
          ]);
        }
        if (phase === 0 && offset <= 8) {
          return okOffers([
            at(`deep-${offset}-a`, `Ноутбук Acer глубокий ${offset} A`, NOW - 120_000, 190000),
            at(`deep-${offset}-b`, `Ноутбук MSI глубокий ${offset} B`, NOW - 120_000, 170000)
          ]);
        }
        if (phase === 1 && offset === 2) {
          return okOffers([
            at("overflow-new", "Ноутбук Xiaomi вытесненный", NOW - 30_000, 200000),
            at("head-2", "Ноутбук Lenovo начальный 2", NOW - 120_000, 180000)
          ]);
        }
        return okOffers([]);
      }, 2);
      const logs: string[] = [];
      const loop = createQueryWatchLoop(db, adapter, 60_000, (m) => logs.push(m), {
        isFastMode: () => true,
        fastIntervalMs: 1000,
        fastFullScanMs: 60_000
      });
      const offsets = () => calls.map((u) => Number(u.searchParams.get("offset")));
      loop.start();

      // Стартовый глубокий проход: 1 + 4 страницы, тихо, граница — самое новое в первой странице.
      await vi.advanceTimersByTimeAsync(750);
      expect(offsets()).toEqual([0, 2, 4, 6, 8]);
      expect(count(db, "notifications")).toBe(0);
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);

      // Лёгкий проход: первая страница переполнена (все записи новее границы) —
      // дочитывается вторая страница, вытесненный лот попадает в очередь.
      phase = 1;
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(1000);
      expect(offsets()).toEqual([0, 2]);
      expect(count(db, "listings")).toBe(13);
      expect(count(db, "notifications")).toBe(3);
      expect(
        (db.prepare("SELECT external_id AS id FROM listings WHERE external_id = 'overflow-new'").get() as { id: string }).id
      ).toBe("overflow-new");
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);
      expect(logs.some((l) => l.includes("быстрый проход (fast)"))).toBe(true);

      // Следующий лёгкий проход: новая граница уже достигнута первой страницей — только offset=0.
      phase = 2;
      calls.length = 0;
      const notificationsBefore = count(db, "notifications");
      await vi.advanceTimersByTimeAsync(1000);
      expect(offsets()).toEqual([0]);
      expect(count(db, "notifications")).toBe(notificationsBefore);
      expect([...loadQueryDeepOffsets(db).entries()]).toEqual([[wl, 10]]);

      loop.stop();
      await loop.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("fast-цикл: граница frontier сохраняется в БД и используется после перезапуска", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = paidDb();
    try {
      const wl = addWatchlist(db, "ноутбук");
      const at = (id: string, title: string, refreshMs: number, price: number) =>
        queryOffer(id, title, price, { last_refresh_time: new Date(refreshMs).toISOString() });
      let phase = 0;
      const { adapter, calls } = responseAdapter((url) => {
        const offset = Number(url.searchParams.get("offset"));
        if (phase === 0) {
          return okOffers([
            at("base-1", "Ноутбук ASUS базовый 1", NOW - 60_000, 250_000),
            at("base-2", "Ноутбук Lenovo базовый 2", NOW - 120_000, 180_000)
          ]);
        }
        if (offset === 0) {
          return okOffers([
            at("fresh-1", "Ноутбук HP свежий 1", NOW - 5_000, 220_000),
            at("fresh-2", "Ноутбук Dell свежий 2", NOW - 6_000, 210_000)
          ]);
        }
        if (offset === 4) {
          return okOffers([
            at("mid-3", "Ноутбук Acer средний 3", NOW - 30_000, 200_000),
            at("old-4", "Ноутбук MSI старый 4", NOW - 70_000, 190_000)
          ]);
        }
        return okOffers([]);
      }, 4);

      const loop1 = createQueryWatchLoop(db, adapter, 60_000, () => undefined, {
        isFastMode: () => true,
        fastIntervalMs: 60_000,
        fastFullScanMs: 600_000
      });
      loop1.start();
      await vi.advanceTimersByTimeAsync(50);
      loop1.stop();
      await loop1.whenIdle();
      expect([...loadQueryFrontiers(db).entries()]).toEqual([[wl, NOW - 60_000]]);

      phase = 1;
      calls.length = 0;
      const loop2 = createQueryWatchLoop(db, adapter, 60_000, () => undefined, {
        isFastMode: () => true,
        fastIntervalMs: 1000,
        fastFullScanMs: 600_000
      });
      loop2.start();
      await vi.advanceTimersByTimeAsync(50);
      // Стартовый добор после перезапуска: первая страница переполнена относительно
      // сохранённой границы, но добор в глубоком проходе не выполняется.
      expect(calls.map((u) => Number(u.searchParams.get("offset")))).toEqual([0]);
      expect([...loadQueryFrontiers(db).entries()]).toEqual([[wl, NOW - 60_000]]);

      calls.length = 0;
      await vi.advanceTimersByTimeAsync(1000);
      // Лёгкий проход использует загруженную из БД границу и дочитывает overflow-страницу.
      expect(calls.map((u) => Number(u.searchParams.get("offset")))).toEqual([0, 4]);
      expect([...loadQueryFrontiers(db).entries()]).toEqual([[wl, NOW - 5_000]]);
      expect(count(db, "listings")).toBe(6);
      expect(count(db, "notifications")).toBe(2);
      loop2.stop();
      await loop2.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });
});
