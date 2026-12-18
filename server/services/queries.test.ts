import { describe, expect, it, beforeEach } from "vitest";
import { insertListing, openDb, type Db } from "../db";
import { seedDemo } from "../domain/seed";
import { buildValuation, type Valuation } from "../domain/valuation";
import { recordSweep } from "../ingest/simulator";
import {
  createWatchlist,
  getAlerts,
  getCoverage,
  getListingDetail,
  getStats,
  searchListings,
  setWatchlistActive
} from "./queries";

const NOW = 1_800_000_000_000;

function insertCustomListing(
  db: Db,
  opts: {
    id: string;
    externalId?: string;
    source?: "olx" | "demo";
    caughtAt: number;
    price: number;
    modelKey: string | null;
    modelName?: string | null;
    storageGb?: number | null;
    title?: string;
    city?: string;
    description?: string;
  }
): Valuation {
  const valuation = buildValuation(
    {
      modelKey: opts.modelKey,
      storageGb: opts.storageGb ?? null,
      price: opts.price,
      city: opts.city ?? "Алматы",
      condition: "good",
      title: opts.title ?? "iPhone 13 128GB",
      description: opts.description ?? "Состояние хорошее, без дефектов",
      hasPhoto: true,
      sellerNew: false,
      sellerRating: 4.8,
      sellerListings: 4,
      latencyMs: 8000
    },
    []
  );
  insertListing(db, {
    id: opts.id,
    source: opts.source ?? "olx",
    externalId: opts.externalId ?? opts.id,
    url: `https://www.olx.kz/d/obyavlenie/${opts.externalId ?? opts.id}.html`,
    title: opts.title ?? "iPhone 13 128GB",
    description: opts.description ?? "Состояние хорошее, без дефектов",
    price: opts.price,
    city: opts.city ?? "Алматы",
    modelKey: opts.modelKey,
    modelName: opts.modelName ?? (opts.modelKey === "iphone-13" ? "iPhone 13" : null),
    brand: opts.modelKey === "iphone-13" ? "Apple" : null,
    storageGb: opts.storageGb ?? null,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: 4.8,
    sellerListings: 4,
    sellerNew: false,
    hasPhoto: true,
    postedAt: opts.caughtAt - 5000,
    caughtAt: opts.caughtAt,
    latencyMs: 8000,
    valuation
  });
  return valuation;
}

describe("поиск по ленте", () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(":memory:");
    seedDemo(db, NOW);
  });

  it("находит iPhone по русскому слову «айфон» и не зависит от регистра", () => {
    const lower = searchListings(db, { q: "айфон", limit: 100, now: NOW });
    const upper = searchListings(db, { q: "АЙФОН", limit: 100, now: NOW });
    expect(lower.total).toBeGreaterThan(0);
    expect(upper.total).toBe(lower.total);
    expect(lower.items.some((l) => l.modelKey === "iphone-13-pro")).toBe(true);
    expect(
      lower.items.every((l) => /iphone|айфон|apple|эпл/i.test(`${l.title} ${l.description} ${l.modelName ?? ""} ${l.sellerName}`))
    ).toBe(true);
  });

  it("понимает опечатки города, транслит модели и слитное написание", () => {
    const shym = searchListings(db, { q: "чимкент", limit: 100, now: NOW });
    expect(shym.total).toBeGreaterThan(0);
    expect(shym.items.every((l) => l.city === "Шымкент")).toBe(true);

    const s23 = searchListings(db, { q: "с23", limit: 100, now: NOW });
    expect(s23.total).toBeGreaterThan(0);
    expect(s23.items.every((l) => l.modelKey?.startsWith("galaxy-s23"))).toBe(true);

    const glued = searchListings(db, { q: "iphone13", limit: 100, now: NOW });
    expect(glued.total).toBeGreaterThan(0);
    expect(glued.items.every((l) => /iphone\s*13/i.test(`${l.title} ${l.description} ${l.modelName ?? ""}`))).toBe(true);

    const note = searchListings(db, { q: "редми ноут 13", limit: 100, now: NOW });
    expect(note.total).toBeGreaterThan(0);
    expect(note.items.every((l) => l.modelKey?.startsWith("redmi-note-13"))).toBe(true);
  });

  it("экранирует спецсимволы LIKE", () => {
    expect(searchListings(db, { q: "%", limit: 100, now: NOW }).total).toBe(0);
    expect(searchListings(db, { q: "_", limit: 100, now: NOW }).total).toBe(0);
  });

  it("устойчив к некорректным limit и offset", () => {
    const res = searchListings(db, { limit: Number.NaN, offset: Number.NaN, now: NOW });
    expect(res.items.length).toBe(30);
    expect(res.limit).toBe(30);
    expect(res.offset).toBe(0);
    expect(searchListings(db, { limit: 1000, now: NOW }).limit).toBe(100);
    expect(searchListings(db, { limit: 5, offset: -10, now: NOW }).items.length).toBe(5);
  });

  it("пагинация через offset и limit отдаёт непересекающиеся страницы и сохраняет total", () => {
    const first = searchListings(db, { limit: 30, offset: 0, now: NOW });
    const second = searchListings(db, { limit: 30, offset: 30, now: NOW });
    expect(first.total).toBe(180);
    expect(second.total).toBe(180);
    expect(first.items).toHaveLength(30);
    expect(second.items).toHaveLength(30);
    const firstIds = new Set(first.items.map((l) => l.id));
    expect(second.items.some((l) => firstIds.has(l.id))).toBe(false);

    const last = searchListings(db, { limit: 30, offset: 170, now: NOW });
    expect(last.items).toHaveLength(10);
    expect(last.offset).toBe(170);

    const beyond = searchListings(db, { limit: 30, offset: 180, now: NOW });
    expect(beyond.items).toEqual([]);
    expect(beyond.total).toBe(180);
  });

  it("каждая строка ленты содержит фактическое число алертов", () => {
    const res = searchListings(db, { limit: 100, now: NOW });
    const dbCount = db.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number };
    const sum = res.items.reduce((s, l) => s + (l.alertCount ?? 0), 0);
    expect(dbCount.n).toBeGreaterThan(0);
    const withAlerts = res.items.filter((l) => (l.alertCount ?? 0) > 0);
    expect(withAlerts.length).toBeGreaterThan(0);
    // Сумма по первой странице не может превышать общее число алертов, но совпадает с числом уникальных пар
    const expected = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM alerts a JOIN (SELECT id FROM listings ORDER BY caught_at DESC, id DESC LIMIT 100) l ON l.id = a.listing_id`
          )
          .get() as { n: number }
      ).n
    );
    expect(sum).toBe(expected);

    // Алерты сверх лимита 80 в /api/alerts всё равно учитываются в alertCount
    for (let i = 0; i < 85; i++) {
      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, '{}', 1, ?, 0)").run(
        `w${i}`,
        NOW
      );
    }
    const listingId = res.items[0].id;
    const watchlistIds = db.prepare("SELECT id FROM watchlists LIMIT 85").all() as unknown as { id: number }[];
    for (const w of watchlistIds) {
      db.prepare("INSERT OR IGNORE INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES (?, ?, ?, 'in_app')").run(
        listingId,
        w.id,
        NOW
      );
    }
    const detail = getListingDetail(db, listingId);
    expect(detail?.alertCount).toBeGreaterThanOrEqual(85);
    const refreshed = searchListings(db, { limit: 1, now: NOW });
    expect(refreshed.items[0].id).toBe(listingId);
    expect(refreshed.items[0].alertCount).toBe(detail?.alertCount);
    expect(getAlerts(db, 80).length).toBeLessThanOrEqual(80);
  });

  it("неизвестная модель не попадает в числовые скидки и медиану", () => {
    const fresh = openDb(":memory:");
    const known = insertCustomListing(fresh, {
      id: "k-1",
      caughtAt: NOW - 2000,
      price: 150000,
      modelKey: "iphone-13",
      storageGb: 128
    });
    expect(known.discountPct).not.toBeNull();
    insertCustomListing(fresh, {
      id: "u-1",
      caughtAt: NOW - 1000,
      price: 100000,
      modelKey: null,
      title: "Телефон без модели",
      description: "Просто рабочий телефон"
    });

    const stats = getStats(fresh, "olx", NOW);
    expect(stats.listings24h).toBe(2);
    expect(stats.verdicts24h.unknown).toBe(1);
    expect(stats.verdicts24h.deal).toBe(1);
    expect(stats.medianDiscountPct).not.toBeNull();
    expect(stats.medianDiscountPct).toBeCloseTo(Math.round((known.discountPct as number) * 10) / 10, 5);

    const minDiscount = searchListings(fresh, { minDiscount: 0, now: NOW });
    expect(minDiscount.items.map((l) => l.id)).toEqual(["k-1"]);

    const unknownDetails = getListingDetail(fresh, "u-1");
    expect(unknownDetails?.valuation?.marketEstimate).toBeNull();
    expect(unknownDetails?.valuation?.method).toBe("none");
    expect(unknownDetails?.discountPct).toBeNull();
    expect(unknownDetails?.discountAbs).toBeNull();
    expect(unknownDetails?.marketEstimate).toBeNull();
    fresh.close();
  });

  it("getCoverage возвращает null вместо 100% при отсутствии обходов и учитывает только успешные", () => {
    const fresh = openDb(":memory:");
    const empty = getCoverage(fresh, "olx", NOW);
    expect(empty.totals.runs24h).toBe(0);
    expect(empty.totals.okRatePct).toBeNull();
    expect(empty.lastSweepAt).toBeNull();
    expect(empty.deals24h).toBe(0);
    expect(empty.avgLatencySec).toBeNull();
    expect(empty.hourly).toHaveLength(24);
    expect(empty.hourly.every((h) => h.count === 0 && h.deals === 0)).toBe(true);

    recordSweep(fresh, { source: "olx", city: null, startedAt: NOW - 5000, durationMs: 100, fetched: 50, inserted: 1, status: "ok" });
    recordSweep(fresh, { source: "olx", city: null, startedAt: NOW - 500, durationMs: 100, fetched: 0, inserted: 0, status: "blocked" });
    recordSweep(fresh, {
      source: "olx",
      city: null,
      startedAt: NOW - 2 * 24 * 3600 * 1000,
      durationMs: 100,
      fetched: 50,
      inserted: 1,
      status: "ok"
    });
    const cov = getCoverage(fresh, "olx", NOW);
    expect(cov.totals.runs24h).toBe(2);
    expect(cov.totals.blocked24h).toBe(1);
    expect(cov.totals.okRatePct).toBe(50);
    // Последний успешный обход игнорирует более свежую запись blocked и старый ok за пределами суток
    expect(cov.lastSweepAt).toBe(NOW - 5000);
    expect(cov.cities.every((c) => c.lastSweepAt === NOW - 5000)).toBe(true);

    // Демо-журнал ведётся в отдельной демо-базе: синтетические обходы не пишутся
    // в базу с боевыми записями, а покрытие учитывает только записи своего режима.
    const demoDb = openDb(":memory:");
    const emptyDemo = getCoverage(demoDb, "demo", NOW);
    expect(emptyDemo.totals.runs24h).toBe(0);
    expect(emptyDemo.totals.okRatePct).toBeNull();
    expect(emptyDemo.lastSweepAt).toBeNull();
    recordSweep(demoDb, { source: "demo", city: "Алматы", startedAt: NOW - 50_000, durationMs: 100, fetched: 10, inserted: 0, status: "ok" });
    recordSweep(demoDb, { source: "demo", city: "Алматы", startedAt: NOW - 10_000, durationMs: 100, fetched: 0, inserted: 0, status: "blocked" });
    // blocked-запись не считается последним успешным обходом; olx-сводка пуста
    const demo = getCoverage(demoDb, "demo", NOW);
    expect(demo.cities.find((c) => c.name === "Алматы")?.lastSweepAt).toBe(NOW - 50_000);
    expect(demo.lastSweepAt).toBe(NOW - 50_000);
    expect(demo.totals.runs24h).toBe(2);
    expect(demo.totals.okRatePct).toBe(50);
    expect(demo.runs.map((r) => r.source)).toEqual(["demo", "demo"]);
    expect(getCoverage(demoDb, "olx", NOW).totals.runs24h).toBe(0);
    demoDb.close();

    const covAgain = getCoverage(fresh, "olx", NOW);
    expect(covAgain.lastSweepAt).toBe(NOW - 5000);
    expect(covAgain.runs.map((r) => r.source)).toEqual(["olx", "olx", "olx"]);
    fresh.close();
  });

  it("getCoverage считает выгодные, почасовую активность и перехват только по своему источнику", () => {
    const fresh = openDb(":memory:");
    // 24 скользящих часовых корзины от NOW - 24 ч: NOW - 10 мин попадает в последнюю (23),
    // NOW - 3 ч — в корзину 21 с началом NOW - 3 ч.
    insertCustomListing(fresh, { id: "demo-deal", source: "demo", caughtAt: NOW - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Алматы" });
    insertCustomListing(fresh, { id: "demo-fair", source: "demo", caughtAt: NOW - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Алматы" });
    insertCustomListing(fresh, { id: "olx-deal", source: "olx", caughtAt: NOW - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Алматы" });
    insertCustomListing(fresh, { id: "olx-fair", source: "olx", caughtAt: NOW - 3 * 3600_000, price: 200000, modelKey: "iphone-13", city: "Шымкент" });
    insertCustomListing(fresh, { id: "olx-old", source: "olx", caughtAt: NOW - 25 * 3600_000, price: 200000, modelKey: "iphone-13", city: "Алматы" });
    fresh.prepare("UPDATE listings SET verdict = 'deal', latency_ms = 4000 WHERE id = 'demo-deal'").run();
    fresh.prepare("UPDATE listings SET verdict = 'fair', latency_ms = 12000 WHERE id = 'demo-fair'").run();
    fresh.prepare("UPDATE listings SET verdict = 'deal', latency_ms = 2000 WHERE id = 'olx-deal'").run();
    fresh.prepare("UPDATE listings SET verdict = 'fair', latency_ms = 6000 WHERE id = 'olx-fair'").run();
    fresh.prepare("UPDATE listings SET verdict = 'deal', latency_ms = 1000 WHERE id = 'olx-old'").run();

    const demo = getCoverage(fresh, "demo", NOW);
    expect(demo.deals24h).toBe(1);
    expect(demo.avgLatencySec).toBe(8);
    expect(demo.hourly).toHaveLength(24);
    expect(demo.hourly[23]).toMatchObject({ hourStart: NOW - 3600_000, count: 2, deals: 1 });
    expect(demo.hourly.reduce((s, h) => s + h.count, 0)).toBe(2);
    expect(demo.hourly.reduce((s, h) => s + h.deals, 0)).toBe(1);
    expect(demo.cities.find((c) => c.name === "Алматы")).toMatchObject({ listings24h: 2, deals24h: 1, avgLatencySec: 8 });

    const olx = getCoverage(fresh, "olx", NOW);
    expect(olx.deals24h).toBe(1);
    expect(olx.avgLatencySec).toBe(4);
    expect(olx.hourly[23]).toMatchObject({ hourStart: NOW - 3600_000, count: 1, deals: 1 });
    expect(olx.hourly[21]).toMatchObject({ hourStart: NOW - 3 * 3600_000, count: 1, deals: 0 });
    expect(olx.hourly.reduce((s, h) => s + h.count, 0)).toBe(2);
    expect(olx.cities.find((c) => c.name === "Алматы")).toMatchObject({ listings24h: 1, deals24h: 1, avgLatencySec: 2 });
    expect(olx.cities.find((c) => c.name === "Шымкент")).toMatchObject({ listings24h: 1, deals24h: 0, avgLatencySec: 6 });

    // Глобальный getStats не меняет поведение и по-прежнему видит оба источника
    const stats = getStats(fresh, "demo", NOW);
    expect(stats.listings24h).toBe(4);
    expect(stats.deals24h).toBe(2);
    expect(stats.hourly[23]).toMatchObject({ hourStart: NOW - 3600_000, count: 3, deals: 2 });
    expect(stats.hourly[21]).toMatchObject({ hourStart: NOW - 3 * 3600_000, count: 1, deals: 0 });
    fresh.close();
  });

  it("getCoverage и getStats не теряют лоты начала окна при невыровненном на час now", () => {
    const HOUR = 3600_000;
    const fresh = openDb(":memory:");
    const now = NOW + 45 * 60_000; // 14:45: SQL-окно начинается вчера в 14:45, а не в 15:00
    insertCustomListing(fresh, { id: "edge", source: "olx", caughtAt: now - 23.75 * HOUR, price: 200000, modelKey: "iphone-13", city: "Алматы" });
    insertCustomListing(fresh, { id: "recent", source: "olx", caughtAt: now - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Шымкент" });
    insertCustomListing(fresh, { id: "outside", source: "olx", caughtAt: now - 24 * HOUR - 1, price: 200000, modelKey: "iphone-13", city: "Алматы" });
    fresh.prepare("UPDATE listings SET verdict = 'deal' WHERE id = 'edge'").run();
    fresh.prepare("UPDATE listings SET verdict = 'fair' WHERE id IN ('recent', 'outside')").run();

    const cov = getCoverage(fresh, "olx", now);
    expect(cov.hourly).toHaveLength(24);
    // Лот из первых 15 минут окна (вчера 14:50) не выпадает из гистограммы
    expect(cov.hourly[0]).toMatchObject({ hourStart: now - 24 * HOUR, count: 1, deals: 1 });
    expect(cov.hourly[23]).toMatchObject({ hourStart: now - HOUR, count: 1, deals: 0 });
    const hourlyTotal = cov.hourly.reduce((s, h) => s + h.count, 0);
    const cityTotal = cov.cities.reduce((s, c) => s + c.listings24h, 0);
    expect(hourlyTotal).toBe(2);
    expect(hourlyTotal).toBe(cityTotal);
    expect(cov.cities.find((c) => c.name === "Алматы")).toMatchObject({ listings24h: 1, deals24h: 1 });
    expect(cov.cities.find((c) => c.name === "Шымкент")).toMatchObject({ listings24h: 1, deals24h: 0 });

    const stats = getStats(fresh, "olx", now);
    expect(stats.listings24h).toBe(2);
    expect(stats.hourly.reduce((s, h) => s + h.count, 0)).toBe(2);
    expect(stats.hourly[0]).toMatchObject({ hourStart: now - 24 * HOUR, count: 1, deals: 1 });
    fresh.close();
  });

  it("создание поиска делает ретро-проверку только по новому поиску и откатывается при сбое", () => {
    const fresh = openDb(":memory:");
    insertCustomListing(fresh, {
      id: "r-1",
      caughtAt: NOW - 60_000,
      price: 90000,
      modelKey: "redmi-note-13-pro",
      modelName: "Xiaomi Redmi Note 13 Pro",
      storageGb: 256,
      title: "Redmi Note 13 Pro 8/256GB",
      city: "Шымкент",
      description: "Состояние отличное, есть чек и коробка"
    });

    // Поиск A создан и сразу поставлен на паузу
    const aRes = createWatchlist(fresh, "redmi note 13 pro 256 до 100к чек", NOW);
    expect(aRes.ok).toBe(true);
    if (!aRes.ok) throw new Error("unreachable");
    const aId = aRes.data.watchlist.id;
    expect(aRes.data.retroMatched).toBe(1);
    setWatchlistActive(fresh, aId, false);

    // Пока A на паузе, появилось подходящее объявление (без матчинга)
    insertCustomListing(fresh, {
      id: "r-2",
      caughtAt: NOW - 30_000,
      price: 89000,
      modelKey: "redmi-note-13-pro",
      modelName: "Xiaomi Redmi Note 13 Pro",
      storageGb: 256,
      title: "Redmi Note 13 Pro 8/256GB",
      city: "Шымкент",
      description: "Состояние отличное, есть чек и коробка"
    });
    setWatchlistActive(fresh, aId, true);

    // Создаём посторонний поиск B: он не должен ретро-матчить объявления по A
    const bRes = createWatchlist(fresh, "pixel 8a до 150к Алматы", NOW);
    expect(bRes.ok).toBe(true);
    if (!bRes.ok) throw new Error("unreachable");
    expect(bRes.data.checked).toBe(2);
    expect(bRes.data.retroMatched).toBe(0);
    const alertsA = fresh.prepare("SELECT listing_id FROM alerts WHERE watchlist_id = ?").all(aId) as unknown as {
      listing_id: string;
    }[];
    expect(alertsA.map((x) => x.listing_id)).toEqual(["r-1"]);

    // Поиск C, подходящий под оба свежих объявления, получает свои ретро-алерты
    const cRes = createWatchlist(fresh, "redmi note 13 pro 256 до 100к чек", NOW);
    expect(cRes.ok).toBe(true);
    if (!cRes.ok) throw new Error("unreachable");
    expect(cRes.data.retroMatched).toBe(2);
    const alertsC = fresh.prepare("SELECT listing_id FROM alerts WHERE watchlist_id = ? ORDER BY listing_id").all(cRes.data.watchlist.id) as unknown as {
      listing_id: string;
    }[];
    expect(alertsC.map((x) => x.listing_id)).toEqual(["r-1", "r-2"]);
    // A по-прежнему без нового ретро-алерта
    const alertsA2 = fresh.prepare("SELECT COUNT(*) AS n FROM alerts WHERE watchlist_id = ?").get(aId) as { n: number };
    expect(alertsA2.n).toBe(1);

    // Сбой внутри транзакции откатывает и создание поиска, и алерты
    fresh.exec("CREATE TRIGGER fail_alert BEFORE INSERT ON alerts BEGIN SELECT RAISE(ABORT, 'boom'); END;");
    const before = Number((fresh.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n);
    expect(() => createWatchlist(fresh, "redmi note 13 pro 256 до 100к чек", NOW)).toThrow(/boom/);
    const after = Number((fresh.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n);
    expect(after).toBe(before);
    fresh.close();
  });
});
