import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app";
import { getMeta, openDb, setMeta, type Db } from "./db";
import { seededRnd } from "./domain/demo";
import { DB_MODE_META_KEY, DemoWriteBlockedError, inspectDatabase, seedDemo } from "./domain/seed";
import { tickOnce } from "./ingest/simulator";
import { activateSubscription } from "./services/subscriptions";
import type { AlertDTO, ListingDTO, ListingDetailDTO, ListingsResponse, StatsDTO } from "../shared/types";

interface DemoCtx {
  app: FastifyInstance;
  db: Db;
}

/** Свежее демо-ядро в памяти: реальный OLX.kz в тестах не опрашивается. */
async function createDemoApp(): Promise<DemoCtx> {
  const db = openDb(":memory:");
  seedDemo(db, Date.now(), seededRnd(24));
  // Платный тариф владельца: сценарии создают несколько поисков и проверяют прежнее поведение.
  activateSubscription(db, undefined, 365, { now: Date.now() - 1000 });
  const app = buildApp({ db, mode: "demo" });
  await app.ready();
  return { app, db };
}

describe("API SWEEP (24): демо-режим", () => {
  let ctx: DemoCtx;

  beforeAll(async () => {
    ctx = await createDemoApp();
  });

  afterAll(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  it("GET /api/health отвечает и отдаёт защитные заголовки", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; mode: string; now: number };
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("demo");
    expect(typeof body.now).toBe("number");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["content-security-policy"]).toBeUndefined();
  });

  it("GET /api/meta отдаёт справочник городов, моделей и вердиктов", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/meta" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      mode: string;
      cities: { name: string; slug: string; factor: number }[];
      models: { key: string; name: string; brand: string; releaseYear: number; storages: number[] }[];
      verdictLabels: Record<string, string>;
      confidenceLabels: Record<string, string>;
    };
    expect(body.mode).toBe("demo");
    expect(body.cities).toHaveLength(20);
    expect(body.cities.some((c) => c.name === "Алматы")).toBe(true);
    expect(body.models).toHaveLength(40);
    expect(new Set(body.models.map((m) => m.brand)).size).toBe(10);
    const pixel = body.models.find((m) => m.key === "pixel-8a");
    expect(pixel).toBeTruthy();
    expect(pixel?.storages).toEqual([...pixel!.storages].sort((a, b) => a - b));
    expect(body.verdictLabels.deal).toBeTruthy();
    expect(body.verdictLabels.suspicious).toBeTruthy();
    expect(Object.keys(body.confidenceLabels).length).toBeGreaterThan(0);
  });

  it("GET /api/stats возвращает агрегаты демо-стенда", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/stats" });
    expect(res.statusCode).toBe(200);
    const s = res.json() as StatsDTO;
    expect(s.ingestMode).toBe("demo");
    expect(s.listingsTotal).toBeGreaterThanOrEqual(180);
    expect(s.listings24h).toBeGreaterThan(0);
    expect(s.deals24h).toBeGreaterThan(0);
    expect(s.alerts24h).toBeGreaterThan(0);
    expect(s.watchlistsActive).toBe(8);
    expect(s.hourly).toHaveLength(24);
    const hourlySum = s.hourly.reduce((sum, h) => sum + h.count, 0);
    expect(hourlySum).toBeGreaterThan(0);
    // 24 скользящих часовых корзины покрывают всё окно 24 ч целиком, включая его начало
    expect(hourlySum).toBe(s.listings24h);
    expect(s.bestDeal).not.toBeNull();
    expect(s.bestDeal!.discountPct).toBeGreaterThan(0);
    // Демо-лоты несут валидный замер перехвата после обновления OLX
    expect(s.latencySampleCount).toBeGreaterThan(0);
    expect(typeof s.avgLatencySec).toBe("number");
    expect(typeof s.p95LatencySec).toBe("number");
    expect(Object.keys(s.verdicts24h)).toEqual(expect.arrayContaining(["deal", "fair", "overpriced", "suspicious", "unknown"]));
  });

  it("GET /api/listings отдаёт страницу ленты с корректной пагинацией", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/listings" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ListingsResponse;
    expect(body.limit).toBe(30);
    expect(body.offset).toBe(0);
    expect(body.items).toHaveLength(30);
    expect(body.total).toBeGreaterThanOrEqual(180);
    for (let i = 1; i < body.items.length; i++) {
      expect(body.items[i - 1].caughtAt).toBeGreaterThanOrEqual(body.items[i].caughtAt);
    }
    const first = body.items[0] as unknown as Record<string, unknown>;
    expect(typeof first.id).toBe("string");
    expect(first.valuation_json).toBeUndefined();
  });

  it("GET /api/listings поддерживает фильтры, сортировку и поиск", async () => {
    const deals = await ctx.app.inject({ method: "GET", url: "/api/listings?verdict=deal&limit=100" });
    expect(deals.statusCode).toBe(200);
    const dealBody = deals.json() as ListingsResponse;
    expect(dealBody.items.length).toBeGreaterThan(0);
    expect(dealBody.items.every((l) => l.verdict === "deal")).toBe(true);

    const city = await ctx.app.inject({ method: "GET", url: `/api/listings?city=${encodeURIComponent("Алматы")}&limit=100` });
    const cityBody = city.json() as ListingsResponse;
    expect(cityBody.items.every((l) => l.city === "Алматы")).toBe(true);

    const discounted = await ctx.app.inject({ method: "GET", url: "/api/listings?minDiscount=20&sort=discount&limit=100" });
    const discountedBody = discounted.json() as ListingsResponse;
    expect(discountedBody.items.length).toBeGreaterThan(0);
    for (let i = 0; i < discountedBody.items.length; i++) {
      const item = discountedBody.items[i];
      expect(item.discountPct ?? 0).toBeGreaterThanOrEqual(20);
      if (i > 0) {
        expect(discountedBody.items[i - 1].discountPct ?? 0).toBeGreaterThanOrEqual(item.discountPct ?? 0);
      }
    }

    const cheap = await ctx.app.inject({ method: "GET", url: "/api/listings?maxPrice=150000&sort=price_asc&limit=100" });
    const cheapBody = cheap.json() as ListingsResponse;
    expect(cheapBody.items.length).toBeGreaterThan(0);
    expect(cheapBody.items.every((l) => l.price <= 150000)).toBe(true);
    for (let i = 1; i < cheapBody.items.length; i++) {
      expect(cheapBody.items[i - 1].price).toBeLessThanOrEqual(cheapBody.items[i].price);
    }

    const range = await ctx.app.inject({
      method: "GET",
      url: "/api/listings?minPrice=150000&maxPrice=250000&sort=price_asc&limit=100"
    });
    expect(range.statusCode).toBe(200);
    const rangeBody = range.json() as ListingsResponse;
    expect(rangeBody.items.length).toBeGreaterThan(0);
    expect(rangeBody.items.every((l) => l.price >= 150000 && l.price <= 250000)).toBe(true);
    const zeroMin = await ctx.app.inject({ method: "GET", url: "/api/listings?minPrice=0&limit=5" });
    expect(zeroMin.statusCode).toBe(200);
    const nowhere = await ctx.app.inject({ method: "GET", url: "/api/listings?minPrice=999999999&limit=100" });
    expect(nowhere.statusCode).toBe(200);
    expect((nowhere.json() as ListingsResponse).total).toBe(0);

    const search = await ctx.app.inject({ method: "GET", url: "/api/listings?q=iphone&limit=100" });
    const searchBody = search.json() as ListingsResponse;
    expect(searchBody.items.length).toBeGreaterThan(0);
    expect(searchBody.total).toBeLessThanOrEqual(180);

    const bogusLimit = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=500" });
    expect(bogusLimit.statusCode).toBe(400);
    const bogusOffset = await ctx.app.inject({ method: "GET", url: "/api/listings?offset=-10" });
    expect(bogusOffset.statusCode).toBe(400);
    const bogusVerdict = await ctx.app.inject({ method: "GET", url: "/api/listings?verdict=bogus" });
    expect(bogusVerdict.statusCode).toBe(400);
  });

  it("GET /api/listings отклоняет некорректные и повторённые query-параметры с 400", async () => {
    const cases = [
      "/api/listings?q=a&q=b",
      "/api/listings?city=%D0%90%D0%BB%D0%BC%D0%B0%D1%82%D1%8B&city=%D0%90%D1%81%D1%82%D0%B0%D0%BD%D0%B0",
      "/api/listings?limit=1.5",
      "/api/listings?limit=0",
      "/api/listings?limit=101",
      "/api/listings?offset=1.5",
      "/api/listings?offset=999999999999999999999",
      "/api/listings?sort=bogus",
      "/api/listings?status=bogus",
      "/api/listings?favorite=yes",
      "/api/listings?alerted=2",
      "/api/listings?minDiscount=abc",
      "/api/listings?minDiscount=1e999",
      "/api/listings?maxPrice=-1",
      "/api/listings?minPrice=-1",
      "/api/listings?minPrice=abc",
      "/api/listings?minPrice=1e999",
      "/api/listings?minPrice=1000000000000001",
      "/api/listings?minPrice=150000&minPrice=200000",
      `/api/listings?q=${"x".repeat(241)}`,
      `/api/listings?city=${"x".repeat(121)}`,
      `/api/listings?model=${"x".repeat(121)}`
    ];
    for (const url of cases) {
      const res = await ctx.app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(400);
      expect((res.json() as { error: string }).error, url).toBeTruthy();
    }

    // offset за пределами данных — валидный пустой ответ, а не ошибка
    const far = await ctx.app.inject({ method: "GET", url: "/api/listings?offset=100000&limit=10" });
    expect(far.statusCode).toBe(200);
    const farBody = far.json() as ListingsResponse;
    expect(farBody.items).toEqual([]);
    expect(farBody.offset).toBe(100000);
    expect(farBody.limit).toBe(10);
    expect(farBody.total).toBeGreaterThan(0);
  });

  it("GET /api/listings корректно отдаёт вторую страницу через offset и limit", async () => {
    const first = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=30&offset=0" });
    const second = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=30&offset=30" });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const a = first.json() as ListingsResponse;
    const b = second.json() as ListingsResponse;
    expect(a.items).toHaveLength(30);
    expect(b.items).toHaveLength(30);
    const idsA = new Set(a.items.map((l) => l.id));
    expect(b.items.some((l) => idsA.has(l.id))).toBe(false);
    expect(b.total).toBe(a.total);
    expect(b.offset).toBe(30);

    const fourth = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=30&offset=180" });
    expect(fourth.statusCode).toBe(200);
    const d = fourth.json() as ListingsResponse;
    expect(d.items).toEqual([]);
    expect(d.total).toBe(a.total);
  });

  it("GET /api/listings?alerted=1 оставляет только лоты с алертами", async () => {
    const all = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=100" });
    const allBody = all.json() as ListingsResponse;
    const alerted = await ctx.app.inject({ method: "GET", url: "/api/listings?alerted=1&limit=100" });
    expect(alerted.statusCode).toBe(200);
    const alertedBody = alerted.json() as ListingsResponse;
    expect(alertedBody.total).toBeGreaterThan(0);
    expect(alertedBody.total).toBeLessThan(allBody.total);

    const alertsRes = await ctx.app.inject({ method: "GET", url: "/api/alerts?limit=100" });
    const alertIds = new Set((alertsRes.json() as { items: AlertDTO[] }).items.map((a) => a.listingId));
    expect(alertedBody.items.every((l) => alertIds.has(l.id))).toBe(true);
    expect(alertedBody.total).toBe(alertIds.size);
  });

  it("GET /api/listings/:id отдаёт карточку лота и 404 для неизвестного id", async () => {
    const list = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=1" });
    const id = (list.json() as ListingsResponse).items[0].id;

    const res = await ctx.app.inject({ method: "GET", url: `/api/listings/${id}` });
    expect(res.statusCode).toBe(200);
    const detail = res.json() as ListingDetailDTO;
    expect(detail.id).toBe(id);
    expect(detail.valuation).not.toBeNull();
    expect(Array.isArray(detail.valuation!.reasons)).toBe(true);
    expect(Array.isArray(detail.matchedWatchlists)).toBe(true);

    // У лота с алертами список совпадений содержит id, query и отображаемое имя поиска
    const alertedList = await ctx.app.inject({ method: "GET", url: "/api/listings?alerted=1&limit=1" });
    const alertedId = (alertedList.json() as ListingsResponse).items[0].id;
    const alertedRes = await ctx.app.inject({ method: "GET", url: `/api/listings/${alertedId}` });
    const alertedDetail = alertedRes.json() as ListingDetailDTO;
    expect(alertedDetail.matchedWatchlists.length).toBeGreaterThan(0);
    expect(alertedDetail.matchedWatchlists.every((w) => typeof w.name === "string" && w.name.length > 0)).toBe(true);
    expect(alertedDetail.matchedWatchlists.every((w) => w.name === w.query)).toBe(true);

    const missing = await ctx.app.inject({ method: "GET", url: "/api/listings/no-such-lot" });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: string }).error).toBeTruthy();
  });

  it("PATCH /api/listings/:id обновляет избранное и статус и отклоняет некорректные поля", async () => {
    const list = await ctx.app.inject({ method: "GET", url: "/api/listings?limit=1" });
    const id = (list.json() as ListingsResponse).items[0].id;

    const patched = await ctx.app.inject({
      method: "PATCH",
      url: `/api/listings/${id}`,
      payload: { favorite: true, status: "contacted" }
    });
    expect(patched.statusCode).toBe(200);
    const detail = patched.json() as ListingDetailDTO;
    expect(detail.favorite).toBe(true);
    expect(detail.status).toBe("contacted");

    const favorites = await ctx.app.inject({ method: "GET", url: "/api/listings?favorite=1&limit=100" });
    const favBody = favorites.json() as ListingsResponse;
    expect(favBody.items.some((l) => l.id === id)).toBe(true);
    expect(favBody.items.every((l) => l.favorite)).toBe(true);

    const invalidPayloads: unknown[] = [
      { favorite: "yes", status: "lost" },
      { favorite: "yes" },
      { status: "lost" },
      { status: 1 },
      { favorite: null },
      {},
      { unknown: true },
      { favorite: true, unknown: true }
    ];
    for (const payload of invalidPayloads) {
      const bogus = await ctx.app.inject({ method: "PATCH", url: `/api/listings/${id}`, payload: payload as object });
      expect(bogus.statusCode, JSON.stringify(payload)).toBe(400);
      expect((bogus.json() as { error: string }).error).toBeTruthy();
    }
    const nonObject = await ctx.app.inject({ method: "PATCH", url: `/api/listings/${id}`, payload: [true] });
    expect(nonObject.statusCode).toBe(400);

    // После отклонённых запросов объявление не изменилось
    const unchanged = await ctx.app.inject({ method: "GET", url: `/api/listings/${id}` });
    const still = unchanged.json() as ListingDetailDTO;
    expect(still.favorite).toBe(true);
    expect(still.status).toBe("contacted");

    const bought = await ctx.app.inject({
      method: "PATCH",
      url: `/api/listings/${id}`,
      payload: { status: "bought" }
    });
    expect((bought.json() as ListingDetailDTO).status).toBe("bought");

    const missing = await ctx.app.inject({ method: "PATCH", url: "/api/listings/no-such-lot", payload: { favorite: true } });
    expect(missing.statusCode).toBe(404);
  });

  it("POST /api/parse разбирает естественный запрос и валидирует тело", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/parse",
      payload: { query: "айфон 13 pro до 270к Алматы не битый" }
    });
    expect(res.statusCode).toBe(200);
    const { parsed } = res.json() as { parsed: { models: string[]; priceMax: number | null; city: string | null; excludeDamaged: boolean; meaningful: boolean } };
    expect(parsed.models).toContain("iphone-13-pro");
    expect(parsed.priceMax).toBe(270000);
    expect(parsed.city).toBe("Алматы");
    expect(parsed.excludeDamaged).toBe(true);
    expect(parsed.meaningful).toBe(true);

    const empty = await ctx.app.inject({ method: "POST", url: "/api/parse", payload: {} });
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as { parsed: { meaningful: boolean } }).parsed.meaningful).toBe(false);

    const badBodies: unknown[] = [
      { query: { toString: "x" } },
      { query: ["iphone"] },
      { query: 42 },
      { query: null },
      { query: "x".repeat(241) },
      ["iphone"]
    ];
    for (const payload of badBodies) {
      const bad = await ctx.app.inject({ method: "POST", url: "/api/parse", payload: payload as object });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
      expect((bad.json() as { error: string }).error).toBeTruthy();
    }
    // JSON-строка и null — валидный JSON, но не объект
    for (const raw of ['"iphone"', "null", "42"]) {
      const bad = await ctx.app.inject({
        method: "POST",
        url: "/api/parse",
        headers: { "content-type": "application/json" },
        payload: raw
      });
      expect(bad.statusCode, raw).toBe(400);
    }

    const maxLen = await ctx.app.inject({ method: "POST", url: "/api/parse", payload: { query: "а".repeat(240) } });
    expect(maxLen.statusCode).toBe(200);
  });

  it("GET /api/watchlists отдаёт стартовые поиски", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/watchlists" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: { id: number; query: string; name: string; active: boolean; parsed: { meaningful: boolean } }[] };
    expect(body.items).toHaveLength(8);
    expect(body.items.every((w) => w.active && w.parsed.meaningful)).toBe(true);
    // У стартовых поисков имя не задано — отображается сам запрос
    expect(body.items.every((w) => typeof w.name === "string" && w.name === w.query)).toBe(true);
  });

  it("POST/PATCH/DELETE /api/watchlists валидируют ввод и управляют поиском", async () => {
    const short = await ctx.app.inject({ method: "POST", url: "/api/watchlists", payload: { query: "ab" } });
    expect(short.statusCode).toBe(400);
    expect((short.json() as { error: string }).error).toBeTruthy();

    const nonsense = await ctx.app.inject({ method: "POST", url: "/api/watchlists", payload: { query: "!!!" } });
    expect(nonsense.statusCode).toBe(400);

    const badWatchlistBodies: unknown[] = [
      {},
      { query: {} },
      { query: { toString: "iphone 13" } },
      { query: ["iphone 13"] },
      { query: 123 },
      { query: null },
      { query: "[object Object]" },
      { query: "x".repeat(241) },
      { query: "pixel 8a до 150к", name: 42 },
      { query: "pixel 8a до 150к", name: ["x"] },
      { query: "pixel 8a до 150к", name: { toString: "x" } },
      { query: "pixel 8a до 150к", name: "x".repeat(81) },
      { query: "pixel 8a до 150к", name: "[object Object]" },
      ["iphone 13"]
    ];
    for (const payload of badWatchlistBodies) {
      const bad = await ctx.app.inject({ method: "POST", url: "/api/watchlists", payload: payload as object });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
      expect((bad.json() as { error: string }).error).toBeTruthy();
    }

    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/watchlists",
      payload: { query: "pixel 8a до 150к Алматы", name: "  Мой   Pixel  " }
    });
    expect(created.statusCode).toBe(201);
    const createBody = created.json() as {
      watchlist: { id: number; query: string; name: string; active: boolean; parsed: { models: string[]; priceMax: number | null; city: string | null } };
      retroMatched: number;
      checked: number;
    };
    expect(createBody.watchlist.query).toBe("pixel 8a до 150к Алматы");
    expect(createBody.watchlist.name).toBe("Мой Pixel");
    expect(createBody.watchlist.active).toBe(true);
    expect(createBody.watchlist.parsed.models).toContain("pixel-8a");
    expect(createBody.watchlist.parsed.priceMax).toBe(150000);
    expect(createBody.watchlist.parsed.city).toBe("Алматы");
    expect(createBody.retroMatched).toBeGreaterThanOrEqual(0);
    expect(createBody.checked).toBeGreaterThanOrEqual(0);
    const id = createBody.watchlist.id;

    const toggled = await ctx.app.inject({ method: "PATCH", url: `/api/watchlists/${id}`, payload: { active: false } });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json()).toEqual({ ok: true });

    const listAfterToggle = await ctx.app.inject({ method: "GET", url: "/api/watchlists" });
    const itemsAfterToggle = (listAfterToggle.json() as { items: { id: number; active: boolean; name: string; query: string }[] }).items;
    expect(itemsAfterToggle.find((w) => w.id === id)?.active).toBe(false);
    expect(itemsAfterToggle.find((w) => w.id === id)?.name).toBe("Мой Pixel");

    // Переименование поиска: пробелы схлопываются, пустое имя откатывается к query
    const renamed = await ctx.app.inject({
      method: "PATCH",
      url: `/api/watchlists/${id}`,
      payload: { name: "  Новое   имя " }
    });
    expect(renamed.statusCode).toBe(200);
    const listAfterRename = await ctx.app.inject({ method: "GET", url: "/api/watchlists" });
    const renamedItem = (listAfterRename.json() as { items: { id: number; name: string }[] }).items.find((w) => w.id === id);
    expect(renamedItem?.name).toBe("Новое имя");

    const badNames: unknown[] = [{ name: 42 }, { name: ["x"] }, { name: "x".repeat(81) }, { name: "[object Object]" }];
    for (const payload of badNames) {
      const bad = await ctx.app.inject({ method: "PATCH", url: `/api/watchlists/${id}`, payload: payload as object });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const clearedName = await ctx.app.inject({ method: "PATCH", url: `/api/watchlists/${id}`, payload: { name: "   " } });
    expect(clearedName.statusCode).toBe(200);
    const listAfterClear = await ctx.app.inject({ method: "GET", url: "/api/watchlists" });
    const clearedItem = (listAfterClear.json() as { items: { id: number; name: string; query: string }[] }).items.find((w) => w.id === id);
    expect(clearedItem?.name).toBe(clearedItem?.query);
    expect(clearedItem?.name).toBe("pixel 8a до 150к Алматы");

    const badId = await ctx.app.inject({ method: "PATCH", url: "/api/watchlists/abc", payload: { active: true } });
    expect(badId.statusCode).toBe(400);
    const badBody = await ctx.app.inject({ method: "PATCH", url: `/api/watchlists/${id}`, payload: {} });
    expect(badBody.statusCode).toBe(400);
    const missingPatch = await ctx.app.inject({ method: "PATCH", url: "/api/watchlists/999999", payload: { active: true } });
    expect(missingPatch.statusCode).toBe(404);

    const badDelete = await ctx.app.inject({ method: "DELETE", url: "/api/watchlists/abc" });
    expect(badDelete.statusCode).toBe(400);
    const missingDelete = await ctx.app.inject({ method: "DELETE", url: "/api/watchlists/999999" });
    expect(missingDelete.statusCode).toBe(404);

    const deleted = await ctx.app.inject({ method: "DELETE", url: `/api/watchlists/${id}` });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ ok: true });
    const listAfterDelete = await ctx.app.inject({ method: "GET", url: "/api/watchlists" });
    expect((listAfterDelete.json() as { items: { id: number }[] }).items.some((w) => w.id === id)).toBe(false);
  });

  it("GET /api/alerts отдаёт алерты с вложенным лотом и соблюдает limit", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/alerts?limit=5" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: AlertDTO[] };
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThanOrEqual(5);
    const first = body.items[0];
    expect(first.id).toBeGreaterThan(0);
    expect(first.watchlistQuery).toBeTruthy();
    expect(first.watchlistName).toBe(first.watchlistQuery);
    expect(first.listing.id).toBe(first.listingId);

    const badLimits = ["/api/alerts?limit=not-a-number", "/api/alerts?limit=1.5", "/api/alerts?limit=0", "/api/alerts?limit=101"];
    for (const url of badLimits) {
      const bad = await ctx.app.inject({ method: "GET", url });
      expect(bad.statusCode, url).toBe(400);
      expect((bad.json() as { error: string }).error).toBeTruthy();
    }
    const repeated = await ctx.app.inject({ method: "GET", url: "/api/alerts?limit=1&limit=2" });
    expect(repeated.statusCode).toBe(400);

    const max = await ctx.app.inject({ method: "GET", url: "/api/alerts?limit=100" });
    expect(max.statusCode).toBe(200);
    expect((max.json() as { items: AlertDTO[] }).items.length).toBeLessThanOrEqual(100);
  });

  it("GET /api/coverage возвращает города и журнал обхода", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/coverage" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      mode: string;
      cities: { name: string; listings24h: number; deals24h: number; avgLatencySec: number | null }[];
      runs: unknown[];
      totals: { runs24h: number; blocked24h: number; okRatePct: number | null; fetched24h: number; inserted24h: number };
      deals24h: number;
      hourly: { hourStart: number; count: number; deals: number }[];
      avgLatencySec: number | null;
      lastSweepAt: number | null;
    };
    expect(body.mode).toBe("demo");
    expect(body.cities).toHaveLength(20);
    expect(Array.isArray(body.runs)).toBe(true);
    expect(body.totals.okRatePct).not.toBeNull();
    expect(body.totals.okRatePct!).toBeGreaterThanOrEqual(0);
    expect(body.totals.okRatePct!).toBeLessThanOrEqual(100);
    expect(typeof body.lastSweepAt === "number" || body.lastSweepAt === null).toBe(true);
    expect(typeof body.deals24h).toBe("number");
    expect(body.hourly).toHaveLength(24);
    // Корзины скользящие от now - 24 ч: каждый лот 24-часового окна попадает ровно в одну корзину
    const hourlyTotal = body.hourly.reduce((s, h) => s + h.count, 0);
    const cityTotal = body.cities.reduce((s, c) => s + c.listings24h, 0);
    expect(hourlyTotal).toBeGreaterThan(0);
    expect(hourlyTotal).toBe(cityTotal);
    expect(body.hourly.every((h) => h.count >= 0 && h.deals >= 0 && h.deals <= h.count)).toBe(true);
    expect(body.avgLatencySec === null || typeof body.avgLatencySec === "number").toBe(true);
  });

  it("POST /api/demo/tick создаёт лоты и ограничивает count диапазоном 1..3", async () => {
    const before = await ctx.app.inject({ method: "GET", url: "/api/stats" });
    const beforeTotal = (before.json() as StatsDTO).listingsTotal;

    const res = await ctx.app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 2 } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { created: ListingDTO[]; alerts: number };
    expect(body.created).toHaveLength(2);
    expect(typeof body.alerts).toBe("number");
    expect(body.alerts).toBeGreaterThanOrEqual(0);
    for (const item of body.created) {
      expect(item.source).toBe("demo");
      expect(typeof item.id).toBe("string");
      const detail = await ctx.app.inject({ method: "GET", url: `/api/listings/${item.id}` });
      expect(detail.statusCode).toBe(200);
    }

    const clamped = await ctx.app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 99 } });
    expect(clamped.statusCode).toBe(200);
    expect((clamped.json() as { created: ListingDTO[] }).created).toHaveLength(3);

    for (const payload of [{ count: "2" }, { count: null }, [1]]) {
      const bad = await ctx.app.inject({ method: "POST", url: "/api/demo/tick", payload: payload as object });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const after = await ctx.app.inject({ method: "GET", url: "/api/stats" });
    expect((after.json() as StatsDTO).listingsTotal).toBe(beforeTotal + 5);
  });
});

describe("API SWEEP (24): защита демо-генератора и базы", () => {
  it("неклассифицированная база с поиском: /api/demo/tick, tickOnce и seedDemo не срабатывают без --force", async () => {
    const db = openDb(":memory:");
    db.prepare(
      "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('мой единственный поиск', '{}', 1, ?, 0)"
    ).run(Date.now());
    expect(inspectDatabase(db).kind).toBe("unclassified");

    // Даже если рантайм не выставил demoIngestAllowed=false, запись отклоняется внутри транзакции
    const app = buildApp({ db, mode: "demo" });
    await app.ready();
    const res = await app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 2 } });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toContain("Демо-генератор недоступен");
    expect(inspectDatabase(db)).toMatchObject({ kind: "unclassified", marker: null, listings: 0, watchlists: 1, alerts: 0 });
    expect(getMeta(db, DB_MODE_META_KEY)).toBeNull();

    // Прямой вызов тика тоже отклоняется и не оставляет отметку demo
    expect(() => tickOnce(db, { count: 1 })).toThrow(DemoWriteBlockedError);
    expect(inspectDatabase(db)).toMatchObject({ kind: "unclassified", marker: null, listings: 0, watchlists: 1, alerts: 0 });

    // seedDemo без --force по-прежнему видит неклассифицированную базу и не удаляет поиск
    expect(() => seedDemo(db, Date.now(), seededRnd(24))).toThrow(/--force/);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE query = 'мой единственный поиск'").get() as { n: number }).n
    ).toBe(1);
    expect(inspectDatabase(db).kind).toBe("unclassified");

    await app.close();
    db.close();
  });

  it("явный demoIngestAllowed=false отклоняет /api/demo/tick кодом 409 даже на пустой базе", async () => {
    const db = openDb(":memory:");
    const app = buildApp({ db, mode: "demo", demoIngestAllowed: false });
    await app.ready();
    const res = await app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 1 } });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toContain("отключён");
    expect(inspectDatabase(db).kind).toBe("empty");
    await app.close();
    db.close();
  });

  it("боевая база (отметка olx или боевые лоты) в демо-режиме не получает синтетику через /api/demo/tick", async () => {
    for (const variant of ["marker", "live-listing"]) {
      const db = openDb(":memory:");
      if (variant === "marker") {
        setMeta(db, DB_MODE_META_KEY, "olx");
      } else {
        db.prepare(
          `INSERT INTO listings (id, source, external_id, url, title, description, price, city, condition, seller_name,
             posted_at, caught_at, latency_ms, valuation_json, created_at)
           VALUES ('o-1', 'olx', 'ext-1', 'https://example.test/o', 'iPhone 13', 'ok', 150000, 'Алматы', 'good', 'Продавец', 1, 2, 1000, '{}', 2)`
        ).run();
      }
      const app = buildApp({ db, mode: "demo" });
      await app.ready();
      const res = await app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 1 } });
      expect(res.statusCode, variant).toBe(409);
      const info = inspectDatabase(db);
      expect(info.kind, variant).toBe("live");
      expect(info.demoListings, variant).toBe(0);
      expect(info.liveListings, variant).toBe(variant === "marker" ? 0 : 1);
      await app.close();
      db.close();
    }
  });

  it("пустая база в демо-режиме: ручной тик закрепляет отметку demo и создаёт только demo-лоты", async () => {
    const db = openDb(":memory:");
    const app = buildApp({ db, mode: "demo" });
    await app.ready();
    const res = await app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 1 } });
    expect(res.statusCode).toBe(200);
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("demo");
    expect(inspectDatabase(db)).toMatchObject({ kind: "demo", demoListings: 1, liveListings: 0 });
    await app.close();
    db.close();
  });
});

describe("API SWEEP (24): боевой режим olx", () => {
  let ctx: DemoCtx;

  beforeAll(async () => {
    const db = openDb(":memory:");
    const app = buildApp({ db, mode: "olx" });
    await app.ready();
    ctx = { app, db };
  });

  afterAll(async () => {
    await ctx.app.close();
    ctx.db.close();
  });

  it("health и stats отражают режим olx на пустой базе", async () => {
    const health = await ctx.app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect((health.json() as { mode: string }).mode).toBe("olx");

    const stats = await ctx.app.inject({ method: "GET", url: "/api/stats" });
    expect(stats.statusCode).toBe(200);
    const s = stats.json() as StatsDTO;
    expect(s.ingestMode).toBe("olx");
    expect(s.listingsTotal).toBe(0);
    expect(s.listings24h).toBe(0);
    expect(s.bestDeal).toBeNull();

    const listings = await ctx.app.inject({ method: "GET", url: "/api/listings" });
    const body = listings.json() as ListingsResponse;
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);

    const coverage = await ctx.app.inject({ method: "GET", url: "/api/coverage" });
    expect(coverage.statusCode).toBe(200);
    expect((coverage.json() as { mode: string }).mode).toBe("olx");
  });

  it("POST /api/demo/tick в боевом режиме отвечает 409", async () => {
    const res = await ctx.app.inject({ method: "POST", url: "/api/demo/tick", payload: { count: 1 } });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toBeTruthy();
  });
});
