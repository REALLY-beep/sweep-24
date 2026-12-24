import { describe, expect, it, vi } from "vitest";
import { buildApp } from "./app";
import { insertListing, openDb, type Db } from "./db";
import { buildValuation } from "./domain/valuation";
import type { CreateWatchlistResponse, ListingDTO, ListingsResponse, WatchlistDTO } from "../shared/types";

const NOW = 1_800_000_000_000;

function insertLot(db: Db, id: string, category: string): void {
  const valuation = buildValuation(
    {
      modelKey: null,
      storageGb: null,
      price: 100000,
      city: "Алматы",
      condition: "good",
      title: `Ноутбук ${id}`,
      description: "Состояние хорошее",
      hasPhoto: true,
      sellerNew: false,
      sellerRating: null,
      sellerListings: 0,
      latencyMs: 1000
    },
    []
  );
  insertListing(db, {
    id,
    source: "olx",
    externalId: id,
    url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
    title: `Ноутбук ${id}`,
    description: "Состояние хорошее",
    price: 100000,
    city: "Алматы",
    category,
    modelKey: null,
    modelName: null,
    brand: null,
    storageGb: null,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: null,
    sellerListings: 0,
    sellerNew: false,
    hasPhoto: true,
    postedAt: NOW,
    caughtAt: NOW,
    latencyMs: 1000,
    valuation
  });
}

describe("API: фильтр watchlistId и немедленная проверка query-поиска", () => {
  it("GET /api/listings фильтрует по watchlistId, отдаёт category и валидирует параметр", async () => {
    const db = openDb(":memory:");
    db.prepare(
      "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('ноутбук', '{}', 1, 1, 0), ('монитор', '{}', 1, 1, 0)"
    ).run();
    insertLot(db, "a", "electronics");
    insertLot(db, "b", "phones");
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES (?, 1, ?, 'in_app')").run("a", NOW);
    const app = buildApp({ db, mode: "olx" });

    const one = await app.inject({ method: "GET", url: "/api/listings?watchlistId=1" });
    expect(one.statusCode).toBe(200);
    const bodyOne = one.json() as ListingsResponse;
    expect(bodyOne.total).toBe(1);
    expect(bodyOne.items.map((x: ListingDTO) => x.id)).toEqual(["a"]);
    expect(bodyOne.items[0].category).toBe("electronics");

    const none = await app.inject({ method: "GET", url: "/api/listings?watchlistId=2" });
    expect(none.statusCode).toBe(200);
    expect((none.json() as ListingsResponse).total).toBe(0);

    const all = await app.inject({ method: "GET", url: "/api/listings" });
    expect(all.statusCode).toBe(200);
    const bodyAll = all.json() as ListingsResponse;
    expect(bodyAll.total).toBe(2);
    expect(bodyAll.items.map((x) => x.category).sort()).toEqual(["electronics", "phones"]);

    for (const bad of ["watchlistId=abc", "watchlistId=0", "watchlistId=-1", "watchlistId=1.5", "watchlistId=", "watchlistId=%20"]) {
      const res = await app.inject({ method: "GET", url: `/api/listings?${bad}` });
      expect(res.statusCode, bad).toBe(400);
    }
    await app.close();
    db.close();
  });

  it("PATCH /api/watchlists/:id с паузой скрывает алерты из API и возвращает после возобновления", async () => {
    const db = openDb(":memory:");
    db.prepare(
      "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('ноутбук', '{}', 1, 1, 1)"
    ).run();
    insertLot(db, "a", "electronics");
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES (?, 1, ?, 'in_app')").run("a", NOW);
    const app = buildApp({ db, mode: "olx" });

    const pause = await app.inject({ method: "PATCH", url: "/api/watchlists/1", payload: { active: false } });
    expect(pause.statusCode).toBe(200);
    const alerted = await app.inject({ method: "GET", url: "/api/listings?alerted=true" });
    expect((alerted.json() as ListingsResponse).total).toBe(0);
    const byWatchlist = await app.inject({ method: "GET", url: "/api/listings?watchlistId=1" });
    expect((byWatchlist.json() as ListingsResponse).total).toBe(0);
    const alerts = await app.inject({ method: "GET", url: "/api/alerts" });
    expect((alerts.json() as { items: unknown[] }).items).toHaveLength(0);
    const list = await app.inject({ method: "GET", url: "/api/watchlists" });
    expect((list.json() as { items: WatchlistDTO[] }).items[0]).toMatchObject({ currentMatches: 0, matchesTotal: 1 });

    const resume = await app.inject({ method: "PATCH", url: "/api/watchlists/1", payload: { active: true } });
    expect(resume.statusCode).toBe(200);
    const restored = await app.inject({ method: "GET", url: "/api/listings?alerted=true" });
    expect((restored.json() as ListingsResponse).total).toBe(1);
    const restoredAlerts = await app.inject({ method: "GET", url: "/api/alerts" });
    expect((restoredAlerts.json() as { items: unknown[] }).items).toHaveLength(1);
    await app.close();
    db.close();
  });

  it("POST /api/watchlists для query-поиска вызывает хук с watchlistId и queue:false и возвращает matched", async () => {
    const db = openDb(":memory:");
    const hook = vi.fn(async () => ({ matched: 2 }));
    const app = buildApp({ db, mode: "olx", checkQueryWatchlists: hook });

    const res = await app.inject({
      method: "POST",
      url: "/api/watchlists",
      payload: { query: "ноутбук", name: "  Ноутбуки  " }
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as CreateWatchlistResponse;
    expect(body.matched).toBe(2);
    expect(body.watchlist.query).toBe("ноутбук");
    expect(body.watchlist.name).toBe("Ноутбуки");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith({ watchlistId: body.watchlist.id, queue: false });

    const list = await app.inject({ method: "GET", url: "/api/watchlists" });
    const listed = (list.json() as { items: WatchlistDTO[] }).items.find((w) => w.id === body.watchlist.id);
    expect(listed).toMatchObject({ query: "ноутбук", name: "Ноутбуки" });
    await app.close();
    db.close();
  });

  it("ошибка хука не ломает создание: 201, matched:0 и обновлённый currentMatches", async () => {
    const db = openDb(":memory:");
    insertLot(db, "retro", "electronics");
    const hook = vi.fn(async () => {
      throw new Error("network down");
    });
    const app = buildApp({ db, mode: "olx", checkQueryWatchlists: hook });
    const res = await app.inject({ method: "POST", url: "/api/watchlists", payload: { query: "ноутбук" } });
    expect(res.statusCode).toBe(201);
    const body = res.json() as CreateWatchlistResponse;
    expect(body.matched).toBe(0);
    expect(body.retroMatched).toBe(1);
    expect(body.watchlist.query).toBe("ноутбук");
    expect(body.watchlist.currentMatches).toBe(1);
    expect(body.watchlist.matchesTotal).toBe(1);
    const list = await app.inject({ method: "GET", url: "/api/watchlists" });
    const items = (list.json() as { items: WatchlistDTO[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ currentMatches: 1, matchesTotal: 1 });
    await app.close();
    db.close();
  });

  it("GET /api/watchlists: currentMatches считает актуальные алерты, matchesTotal остаётся пожизненным", async () => {
    const db = openDb(":memory:");
    db.prepare(
      "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('ноутбук', '{}', 1, 1, 5)"
    ).run();
    insertLot(db, "a", "electronics");
    insertLot(db, "b", "electronics");
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES ('a', 1, ?, 'in_app')").run(NOW);
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES ('b', 1, ?, 'in_app')").run(NOW);
    const app = buildApp({ db, mode: "olx" });

    const before = await app.inject({ method: "GET", url: "/api/watchlists" });
    expect((before.json() as { items: WatchlistDTO[] }).items[0]).toMatchObject({
      currentMatches: 2,
      matchesTotal: 5
    });
    db.prepare("DELETE FROM alerts WHERE listing_id = 'a'").run();
    const after = await app.inject({ method: "GET", url: "/api/watchlists" });
    expect((after.json() as { items: WatchlistDTO[] }).items[0]).toMatchObject({
      currentMatches: 1,
      matchesTotal: 5
    });
    await app.close();
    db.close();
  });

  it("POST /api/watchlists: возвращает обновлённый currentMatches после ретро- и немедленной проверки", async () => {
    const db = openDb(":memory:");
    insertLot(db, "retro-query", "electronics");
    const hook = vi.fn(async () => ({ matched: 0 }));
    const app = buildApp({ db, mode: "olx", checkQueryWatchlists: hook });
    const res = await app.inject({ method: "POST", url: "/api/watchlists", payload: { query: "ноутбук" } });
    expect(res.statusCode).toBe(201);
    const body = res.json() as CreateWatchlistResponse;
    expect(body.matched).toBe(0);
    expect(body.retroMatched).toBe(1);
    expect(body.watchlist.currentMatches).toBe(1);
    expect(body.watchlist.matchesTotal).toBe(1);
    expect(hook).toHaveBeenCalledWith({ watchlistId: body.watchlist.id, queue: false });
    await app.close();
    db.close();
  });

  it("сразу проверяет телефонный поиск с одной моделью без уведомлений", async () => {
    const db = openDb(":memory:");
    const hook = vi.fn(async () => ({ matched: 5 }));
    const app = buildApp({ db, mode: "olx", checkQueryWatchlists: hook });
    const res = await app.inject({ method: "POST", url: "/api/watchlists", payload: { query: "iphone 13 pro 256" } });
    expect(res.statusCode).toBe(201);
    const body = res.json() as CreateWatchlistResponse;
    expect(body.matched).toBe(5);
    expect(body.watchlist.parsed.models).toEqual(["iphone-13-pro"]);
    expect(hook).toHaveBeenCalledWith({ watchlistId: body.watchlist.id, queue: false });
    await app.close();
    db.close();
  });
});
