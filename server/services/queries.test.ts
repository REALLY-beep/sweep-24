import { describe, expect, it, beforeEach } from "vitest";
import { getListingRow, insertListing, openDb, type Db } from "../db";
import { seedDemo } from "../domain/seed";
import { buildValuation, type Valuation } from "../domain/valuation";
import { recordSweep } from "../ingest/simulator";
import {
  MAX_WATCHLIST_NAME_LENGTH,
  createWatchlist,
  getAlerts,
  getCoverage,
  getListingDetail,
  getStats,
  getWatchlists,
  normalizeWatchlistName,
  searchListings,
  setWatchlistActive,
  toListingDTO,
  updateListing,
  updateWatchlist,
  validateWatchlistName,
  watchlistDisplayName
} from "./queries";
import { applyListingPrice } from "./priceHistory";
import { activateSubscription } from "./subscriptions";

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
    latencyMs?: number;
    postedAt?: number;
    refreshedAt?: number | null;
    discoveryLatencyMs?: number | null;
    discoveryKind?: "category" | "query" | "backfill" | null;
  }
): Valuation {
  const latencyMs = opts.latencyMs ?? 8000;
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
      latencyMs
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
    postedAt: opts.postedAt ?? opts.caughtAt - 5000,
    caughtAt: opts.caughtAt,
    latencyMs,
    refreshedAt: opts.refreshedAt ?? null,
    discoveryLatencyMs: opts.discoveryLatencyMs ?? null,
    discoveryKind: opts.discoveryKind ?? null,
    valuation
  });
  return valuation;
}

describe("поиск по ленте", () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(":memory:");
    seedDemo(db, NOW);
    // Платный профиль владельца: сценарии создают несколько активных поисков.
    activateSubscription(db, undefined, 365, { now: NOW - 1000 });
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

  it("DTO обнуляет старую скидку внутри полосы и понижает deal/overpriced до fair", () => {
    const fresh = openDb(":memory:");
    const freshVal = insertCustomListing(fresh, {
      id: "band-1",
      caughtAt: NOW - 1000,
      price: 170000,
      modelKey: "iphone-13",
      storageGb: 128
    });
    expect(freshVal.rangeLow!).toBeLessThan(170000);
    expect(freshVal.rangeHigh!).toBeGreaterThan(170000);
    expect(freshVal.discountPct).toBe(0);
    expect(freshVal.verdict).toBe("fair");

    const legacyVal = {
      ...freshVal,
      discountPct: 12.5,
      discountAbs: freshVal.marketEstimate! - 170000,
      verdict: "deal",
      score: 88
    };
    const stale = (verdict: string, discountPct: number) => {
      fresh
        .prepare("UPDATE listings SET discount_pct = ?, score = ?, verdict = ?, valuation_json = ? WHERE id = ?")
        .run(discountPct, 88, verdict, JSON.stringify({ ...legacyVal, verdict, discountPct }), "band-1");
      const row = getListingRow(fresh, "band-1")!;
      const dto = toListingDTO(row);
      expect(dto.discountPct).toBe(0);
      expect(dto.discountAbs).toBe(0);
      return { dto, row };
    };

    const { dto: dealDto } = stale("deal", 12.5);
    expect(dealDto.verdict).toBe("fair");
    expect(stale("overpriced", -9.5).dto.verdict).toBe("fair");
    expect(stale("suspicious", 5).dto.verdict).toBe("suspicious");

    const { dto, row } = stale("deal", 12.5);
    expect(row.discount_pct).toBe(12.5);
    expect(dto.risk.map((r) => r.code)).not.toContain("too_cheap");
    const detail = getListingDetail(fresh, "band-1");
    expect(detail?.discountPct).toBe(0);
    expect(detail?.discountAbs).toBe(0);
    expect(detail?.verdict).toBe("fair");
    const feed = searchListings(fresh, { limit: 100, now: NOW }).items.find((l) => l.id === "band-1");
    expect(feed?.discountPct).toBe(0);
    expect(feed?.discountAbs).toBe(0);
    expect(feed?.verdict).toBe("fair");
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
    insertCustomListing(fresh, { id: "demo-deal", source: "demo", caughtAt: NOW - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Алматы", refreshedAt: NOW - 10 * 60_000 - 4000, discoveryLatencyMs: 4000, discoveryKind: "category" });
    insertCustomListing(fresh, { id: "demo-fair", source: "demo", caughtAt: NOW - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Алматы", refreshedAt: NOW - 10 * 60_000 - 12000, discoveryLatencyMs: 12000, discoveryKind: "category" });
    insertCustomListing(fresh, { id: "olx-deal", source: "olx", caughtAt: NOW - 10 * 60_000, price: 200000, modelKey: "iphone-13", city: "Алматы", refreshedAt: NOW - 10 * 60_000 - 2000, discoveryLatencyMs: 2000, discoveryKind: "category" });
    insertCustomListing(fresh, { id: "olx-fair", source: "olx", caughtAt: NOW - 3 * 3600_000, price: 200000, modelKey: "iphone-13", city: "Шымкент", refreshedAt: NOW - 3 * 3600_000 - 6000, discoveryLatencyMs: 6000, discoveryKind: "category" });
    insertCustomListing(fresh, { id: "olx-old", source: "olx", caughtAt: NOW - 25 * 3600_000, price: 200000, modelKey: "iphone-13", city: "Алматы", refreshedAt: NOW - 25 * 3600_000 - 1000, discoveryLatencyMs: 1000, discoveryKind: "category" });
    fresh.prepare("UPDATE listings SET verdict = 'deal' WHERE id = 'demo-deal'").run();
    fresh.prepare("UPDATE listings SET verdict = 'fair' WHERE id = 'demo-fair'").run();
    fresh.prepare("UPDATE listings SET verdict = 'deal' WHERE id = 'olx-deal'").run();
    fresh.prepare("UPDATE listings SET verdict = 'fair' WHERE id = 'olx-fair'").run();
    fresh.prepare("UPDATE listings SET verdict = 'deal' WHERE id = 'olx-old'").run();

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
    // В getStats попадают только пригодные замеры перехвата 24-часового окна: (4+12+2+6)/4 = 6 с, p95 = 12 с
    expect(stats.avgLatencySec).toBe(6);
    expect(stats.p95LatencySec).toBe(12);
    expect(stats.latencySampleCount).toBe(4);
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
    activateSubscription(fresh, undefined, 365, { now: NOW - 1000 });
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

  it("фильтр minPrice работает отдельно и вместе с maxPrice", () => {
    const fresh = openDb(":memory:");
    insertCustomListing(fresh, { id: "cheap", caughtAt: NOW - 3000, price: 90000, modelKey: "iphone-13" });
    insertCustomListing(fresh, { id: "mid", caughtAt: NOW - 2000, price: 120000, modelKey: "iphone-13" });
    insertCustomListing(fresh, { id: "top", caughtAt: NOW - 1000, price: 160000, modelKey: "iphone-13" });
    const ids = (res: { items: { id: string }[] }) => res.items.map((l) => l.id).sort();

    expect(ids(searchListings(fresh, { minPrice: 100000, now: NOW, limit: 10 }))).toEqual(["mid", "top"]);
    expect(ids(searchListings(fresh, { maxPrice: 120000, now: NOW, limit: 10 }))).toEqual(["cheap", "mid"]);
    expect(ids(searchListings(fresh, { minPrice: 100000, maxPrice: 150000, now: NOW, limit: 10 }))).toEqual(["mid"]);
    // Границы включительные
    expect(ids(searchListings(fresh, { minPrice: 120000, now: NOW, limit: 10 }))).toEqual(["mid", "top"]);
    expect(ids(searchListings(fresh, { minPrice: 0, maxPrice: 90000, now: NOW, limit: 10 }))).toEqual(["cheap"]);
    expect(ids(searchListings(fresh, { minPrice: 200000, now: NOW, limit: 10 }))).toEqual([]);
    // Перевёрнутый диапазон даёт пустую выдачу, а не ошибку
    expect(ids(searchListings(fresh, { minPrice: 150000, maxPrice: 100000, now: NOW, limit: 10 }))).toEqual([]);
    // NaN игнорируется и не отсекает выдачу
    expect(ids(searchListings(fresh, { minPrice: Number.NaN, now: NOW, limit: 10 }))).toEqual(["cheap", "mid", "top"]);
    fresh.close();
  });

  it("validateWatchlistName нормализует пробелы, допускает пустое имя и ограничивает длину", () => {
    expect(validateWatchlistName(undefined)).toEqual({ ok: true, clean: null });
    expect(validateWatchlistName(null)).toEqual({ ok: true, clean: null });
    expect(validateWatchlistName("")).toEqual({ ok: true, clean: null });
    expect(validateWatchlistName("   \t\n ")).toEqual({ ok: true, clean: null });
    expect(validateWatchlistName("  Мой   поиск  ")).toEqual({ ok: true, clean: "Мой поиск" });
    expect(validateWatchlistName("а".repeat(MAX_WATCHLIST_NAME_LENGTH))).toEqual({
      ok: true,
      clean: "а".repeat(MAX_WATCHLIST_NAME_LENGTH)
    });
    // Лимит считается после схлопывания пробелов: валидные 80 символов с запасом пробелов проходят
    expect(validateWatchlistName(`  ${"а".repeat(MAX_WATCHLIST_NAME_LENGTH)}  `)).toEqual({
      ok: true,
      clean: "а".repeat(MAX_WATCHLIST_NAME_LENGTH)
    });
    expect(validateWatchlistName("а".repeat(MAX_WATCHLIST_NAME_LENGTH + 1))).toMatchObject({ ok: false });
    expect(validateWatchlistName("а".repeat(MAX_WATCHLIST_NAME_LENGTH) + " б")).toMatchObject({ ok: false });
    expect(normalizeWatchlistName("  Мой   поиск ")).toBe("Мой поиск");
    expect(normalizeWatchlistName("   ")).toBeNull();
    for (const bad of [42, true, ["x"], { toString: "x" }, "[object Object]"]) {
      expect(validateWatchlistName(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it("createWatchlist сохраняет название, а без названия отдаёт query как имя", () => {
    const fresh = openDb(":memory:");
    const named = createWatchlist(fresh, "pixel 8a до 150к", NOW, { name: "  Pixel   до 150  " });
    expect(named.ok).toBe(true);
    if (!named.ok) throw new Error("unreachable");
    expect(named.data.watchlist).toMatchObject({
      query: "pixel 8a до 150к",
      name: "Pixel до 150",
      active: true
    });

    const unnamed = createWatchlist(fresh, "samsung s23 ultra", NOW);
    expect(unnamed.ok).toBe(true);
    if (!unnamed.ok) throw new Error("unreachable");
    expect(unnamed.data.watchlist.name).toBe("samsung s23 ultra");

    const blank = createWatchlist(fresh, "redmi note 13", NOW, { name: "   " });
    expect(blank.ok).toBe(true);
    if (!blank.ok) throw new Error("unreachable");
    expect(blank.data.watchlist.name).toBe("redmi note 13");
    const raw = fresh.prepare("SELECT name FROM watchlists WHERE id = ?").get(blank.data.watchlist.id) as {
      name: string | null;
    };
    expect(raw.name).toBeNull();

    const list = getWatchlists(fresh);
    expect(list.find((w) => w.id === named.data.watchlist.id)?.name).toBe("Pixel до 150");

    const tooLong = createWatchlist(fresh, "iphone 13 pro", NOW, { name: "x".repeat(MAX_WATCHLIST_NAME_LENGTH + 1) });
    expect(tooLong.ok).toBe(false);
    expect(Number((fresh.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n)).toBe(3);
    fresh.close();
  });

  it("название поиска попадает в алерты и карточку лота и обновляется через updateWatchlist", () => {
    const fresh = openDb(":memory:");
    activateSubscription(fresh, undefined, 365, { now: NOW - 1000 });
    insertCustomListing(fresh, { id: "named-lot", caughtAt: NOW - 1000, price: 150000, modelKey: "iphone-13", storageGb: 128 });
    const created = createWatchlist(fresh, "iphone 13 128", NOW, { name: "Мой iPhone" });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("unreachable");
    const id = created.data.watchlist.id;

    expect(getListingDetail(fresh, "named-lot")?.matchedWatchlists).toContainEqual({
      id,
      query: "iphone 13 128",
      name: "Мой iPhone"
    });
    expect(getAlerts(fresh, 10).find((a) => a.watchlistId === id)).toMatchObject({
      watchlistQuery: "iphone 13 128",
      watchlistName: "Мой iPhone"
    });

    expect(updateWatchlist(fresh, id, { name: "  Новое   имя " })).toBe(true);
    expect(getWatchlists(fresh).find((w) => w.id === id)?.name).toBe("Новое имя");
    expect(getListingDetail(fresh, "named-lot")?.matchedWatchlists[0].name).toBe("Новое имя");
    expect(getAlerts(fresh, 10).find((a) => a.watchlistId === id)?.watchlistName).toBe("Новое имя");

    expect(updateWatchlist(fresh, id, { name: "   " })).toBe(true);
    expect(getWatchlists(fresh).find((w) => w.id === id)?.name).toBe("iphone 13 128");
    expect(getListingDetail(fresh, "named-lot")?.matchedWatchlists[0].name).toBe("iphone 13 128");
    expect(getAlerts(fresh, 10).find((a) => a.watchlistId === id)?.watchlistName).toBe("iphone 13 128");

    expect(watchlistDisplayName(null, "query")).toBe("query");
    expect(watchlistDisplayName("  Имя ", "query")).toBe("Имя");

    // Поиск без названия тоже отдаёт в алертах query как имя
    insertCustomListing(fresh, { id: "plain-lot", caughtAt: NOW - 500, price: 150000, modelKey: "iphone-13", storageGb: 128 });
    const plain = createWatchlist(fresh, "iphone 13 128", NOW);
    expect(plain.ok).toBe(true);
    if (!plain.ok) throw new Error("unreachable");
    expect(getAlerts(fresh, 20).find((a) => a.watchlistId === plain.data.watchlist.id)).toMatchObject({
      watchlistQuery: "iphone 13 128",
      watchlistName: "iphone 13 128"
    });
    fresh.close();
  });

  it("getAlerts изолирует алерты пользователей и отдаёт персональные статусы друга", () => {
    const fresh = openDb(":memory:");
    insertCustomListing(fresh, { id: "f-1", caughtAt: NOW - 3000, price: 120000, modelKey: "iphone-13", storageGb: 128 });
    insertCustomListing(fresh, { id: "f-2", caughtAt: NOW - 2000, price: 130000, modelKey: "iphone-13", storageGb: 128 });
    // Legacy-статусы владельца не должны попадать в карточки друга.
    fresh.prepare("UPDATE listings SET favorite = 1, status = 'contacted' WHERE id = ?").run("f-1");

    const owner = createWatchlist(fresh, "iphone 13 128", NOW);
    expect(owner.ok).toBe(true);
    if (!owner.ok) throw new Error("unreachable");
    const ownerId = owner.data.watchlist.id;

    const friend = createWatchlist(fresh, "iphone 13 128", NOW, {}, "43");
    expect(friend.ok).toBe(true);
    if (!friend.ok) throw new Error("unreachable");
    expect(friend.data.retroMatched).toBe(2);
    expect(friend.data.watchlist.matchesTotal).toBe(2);
    const friendId = friend.data.watchlist.id;

    const ownerAlerts = getAlerts(fresh, 10);
    expect(ownerAlerts.every((a) => a.watchlistId === ownerId)).toBe(true);
    expect(ownerAlerts.map((a) => a.listingId).sort()).toEqual(["f-1", "f-2"]);

    const friendAlerts = getAlerts(fresh, 10, "43");
    expect(friendAlerts.every((a) => a.watchlistId === friendId)).toBe(true);
    expect(friendAlerts.map((a) => a.listingId).sort()).toEqual(["f-1", "f-2"]);
    expect(friendAlerts.find((a) => a.listingId === "f-1")?.listing).toMatchObject({
      favorite: false,
      status: "new"
    });
    expect(friendAlerts.find((a) => a.listingId === "f-2")?.listing).toMatchObject({
      favorite: false,
      status: "new"
    });

    // Личная отметка друга не меняет legacy-статус владельца.
    updateListing(fresh, "f-2", { favorite: true, status: "bought" }, "43");
    expect(getAlerts(fresh, 10, "43").find((a) => a.listingId === "f-2")?.listing).toMatchObject({
      favorite: true,
      status: "bought"
    });
    expect(getAlerts(fresh, 10).find((a) => a.listingId === "f-2")?.listing).toMatchObject({
      favorite: false,
      status: "new"
    });

    // И наоборот: отметка друга на f-1 подменяет legacy-статус только для него.
    updateListing(fresh, "f-1", { favorite: true, status: "contacted" }, "43");
    expect(getAlerts(fresh, 10, "43").find((a) => a.listingId === "f-1")?.listing).toMatchObject({
      favorite: true,
      status: "contacted"
    });
    expect(getAlerts(fresh, 10).find((a) => a.listingId === "f-1")?.listing).toMatchObject({
      favorite: true,
      status: "contacted"
    });
    fresh.close();
  });

  it("getAlerts применяет лимит до JOIN и пропускает удалённые лоты", () => {
    const fresh = openDb(":memory:");
    insertCustomListing(fresh, { id: "d-1", caughtAt: NOW - 3000, price: 120000, modelKey: "iphone-13", storageGb: 128 });
    insertCustomListing(fresh, { id: "d-2", caughtAt: NOW - 2000, price: 130000, modelKey: "iphone-13", storageGb: 128 });
    insertCustomListing(fresh, { id: "d-3", caughtAt: NOW - 1000, price: 140000, modelKey: "iphone-13", storageGb: 128 });
    const friend = createWatchlist(fresh, "iphone 13 128", NOW, {}, "43");
    expect(friend.ok).toBe(true);
    if (!friend.ok) throw new Error("unreachable");
    expect(friend.data.retroMatched).toBe(3);

    // Самый свежий алерт ссылается на удалённый лот: лимит 2 сначала выбирает d-3 и d-2,
    // после JOIN остаётся только d-2 — более старый d-1 за пределы лимита не подтягивается.
    fresh.prepare("DELETE FROM listings WHERE id = ?").run("d-3");
    const alerts = getAlerts(fresh, 2, "43");
    expect(alerts.map((a) => a.listingId)).toEqual(["d-2"]);
    expect(alerts[0].listing.alertCount).toBe(0);
    fresh.close();
  });

  it("пауза поиска скрывает его лоты из ленты, журнала и деталей до возобновления", () => {
    const fresh = openDb(":memory:");
    activateSubscription(fresh, undefined, 365, { now: NOW - 1000 });
    insertCustomListing(fresh, { id: "p-1", caughtAt: NOW - 3000, price: 150000, modelKey: "iphone-13", storageGb: 128 });
    insertCustomListing(fresh, { id: "p-2", caughtAt: NOW - 2000, price: 160000, modelKey: "iphone-13", storageGb: 128 });
    fresh
      .prepare(
        "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('iphone 13', '{}', 1, ?, 2), ('iphone 13 pro', '{}', 1, ?, 1)"
      )
      .run(NOW - 6000, NOW - 5000);
    fresh
      .prepare(
        "INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES ('p-1', 1, ?, 'in_app'), ('p-2', 2, ?, 'in_app')"
      )
      .run(NOW - 2000, NOW - 1000);

    expect(searchListings(fresh, { alerted: true, limit: 10, now: NOW }).items.map((l) => l.id).sort()).toEqual([
      "p-1",
      "p-2"
    ]);
    expect(searchListings(fresh, { watchlistId: 1, limit: 10, now: NOW }).items.map((l) => l.id)).toEqual(["p-1"]);
    expect(getAlerts(fresh, 10).map((a) => a.listingId).sort()).toEqual(["p-1", "p-2"]);
    expect(getListingDetail(fresh, "p-1")).toMatchObject({
      alertCount: 1,
      matchedWatchlists: [{ id: 1, query: "iphone 13", name: "iphone 13" }]
    });
    expect(getStats(fresh, "olx", NOW).alerts24h).toBe(2);

    setWatchlistActive(fresh, 1, false);
    expect(searchListings(fresh, { alerted: true, limit: 10, now: NOW }).items.map((l) => l.id)).toEqual(["p-2"]);
    expect(searchListings(fresh, { watchlistId: 1, limit: 10, now: NOW }).total).toBe(0);
    expect(getAlerts(fresh, 10).map((a) => a.listingId)).toEqual(["p-2"]);
    expect(getListingDetail(fresh, "p-1")).toMatchObject({ alertCount: 0, matchedWatchlists: [] });
    const paused = getWatchlists(fresh).find((w) => w.id === 1)!;
    expect(paused).toMatchObject({ active: false, currentMatches: 0, matchesTotal: 2 });
    expect(getWatchlists(fresh).find((w) => w.id === 2)).toMatchObject({ currentMatches: 1 });
    expect(getStats(fresh, "olx", NOW).alerts24h).toBe(1);

    setWatchlistActive(fresh, 1, true);
    expect(searchListings(fresh, { alerted: true, limit: 10, now: NOW }).items.map((l) => l.id).sort()).toEqual([
      "p-1",
      "p-2"
    ]);
    expect(searchListings(fresh, { watchlistId: 1, limit: 10, now: NOW }).items.map((l) => l.id)).toEqual(["p-1"]);
    expect(getAlerts(fresh, 10).map((a) => a.listingId).sort()).toEqual(["p-1", "p-2"]);
    expect(getListingDetail(fresh, "p-1")).toMatchObject({
      alertCount: 1,
      matchedWatchlists: [{ id: 1, query: "iphone 13", name: "iphone 13" }]
    });
    expect(getWatchlists(fresh).find((w) => w.id === 1)).toMatchObject({ active: true, currentMatches: 1, matchesTotal: 2 });
    expect(getStats(fresh, "olx", NOW).alerts24h).toBe(2);
    fresh.close();
  });
});

describe("перехват после обновления OLX: статистика и диагностика", () => {
  it("DTO отдаёт возраст лота, refreshedAt и перехват после обновления раздельно", () => {
    const db = openDb(":memory:");
    const caught = NOW - 60_000;
    insertCustomListing(db, {
      id: "old-refresh",
      caughtAt: caught,
      price: 60000,
      modelKey: "iphone-13",
      latencyMs: 801200,
      postedAt: caught - 801200,
      refreshedAt: caught - 8400,
      discoveryLatencyMs: 8400,
      discoveryKind: "category"
    });
    insertCustomListing(db, { id: "legacy-lot", caughtAt: caught, price: 120000, modelKey: "iphone-13" });

    const items = searchListings(db, { limit: 10, now: NOW }).items;
    const old = items.find((l) => l.id === "old-refresh")!;
    expect(old).toMatchObject({
      latencyMs: 801200,
      caughtAt: caught,
      refreshedAt: caught - 8400,
      discoveryLatencyMs: 8400,
      discoveryKind: "category"
    });
    const legacy = items.find((l) => l.id === "legacy-lot")!;
    expect(legacy).toMatchObject({ refreshedAt: null, discoveryLatencyMs: null, discoveryKind: null });
    expect(getListingDetail(db, "old-refresh")?.discoveryLatencyMs).toBe(8400);
    db.close();
  });

  it("getStats/getCoverage учитывают только пригодные замеры обычного опроса", () => {
    const db = openDb(":memory:");
    const caught = NOW - 10 * 60_000;
    const created = { caughtAt: caught, price: 200000, modelKey: "iphone-13" };
    // category с валидным замером: 4 с и 0 с
    insertCustomListing(db, { ...created, id: "cat-1", city: "Алматы", refreshedAt: caught - 4000, discoveryLatencyMs: 4000, discoveryKind: "category" });
    insertCustomListing(db, { ...created, id: "cat-2", city: "Алматы", refreshedAt: caught, discoveryLatencyMs: 0, discoveryKind: "category" });
    // query-лот: даже с числом в discovery_latency_ms не попадает в статистику перехвата
    insertCustomListing(db, { ...created, id: "query-lot", city: "Шымкент", refreshedAt: caught - 60_000, discoveryLatencyMs: 1000, discoveryKind: "query", latencyMs: 1000 });
    // backfill: даже с числом не попадает в статистику
    insertCustomListing(db, { ...created, id: "backfill-lot", city: "Астана", refreshedAt: caught - 2000, discoveryLatencyMs: 2000, discoveryKind: "backfill" });
    // legacy-запись: discovery-поля null, старый latency_ms не используется
    insertCustomListing(db, { ...created, id: "legacy-lot", city: "Алматы", latencyMs: 801200 });
    db.prepare("UPDATE listings SET verdict = 'deal' WHERE id = 'cat-1'").run();
    db.prepare("UPDATE listings SET verdict = 'fair' WHERE id IN ('cat-2', 'query-lot', 'backfill-lot', 'legacy-lot')").run();

    const stats = getStats(db, "olx", NOW);
    expect(stats.listings24h).toBe(5);
    expect(stats.deals24h).toBe(1);
    expect(stats.latencySampleCount).toBe(2);
    expect(stats.avgLatencySec).toBe(2);
    expect(stats.p95LatencySec).toBe(4);

    const cov = getCoverage(db, "olx", NOW);
    expect(cov.deals24h).toBe(1);
    expect(cov.avgLatencySec).toBe(2);
    expect(cov.cities.find((c) => c.name === "Алматы")).toMatchObject({ listings24h: 3, deals24h: 1, avgLatencySec: 2 });
    expect(cov.cities.find((c) => c.name === "Шымкент")).toMatchObject({ listings24h: 1, deals24h: 0, avgLatencySec: null });
    expect(cov.cities.find((c) => c.name === "Астана")).toMatchObject({ listings24h: 1, deals24h: 0, avgLatencySec: null });
    db.close();
  });

  it("без пригодных замеров avg/p95 равны null, а не нулю; отрицательный замер и null отбрасываются", () => {
    const db = openDb(":memory:");
    const empty = getStats(db, "olx", NOW);
    expect(empty.avgLatencySec).toBeNull();
    expect(empty.p95LatencySec).toBeNull();
    expect(empty.latencySampleCount).toBe(0);
    expect(getCoverage(db, "olx", NOW).avgLatencySec).toBeNull();

    insertCustomListing(db, {
      id: "edge",
      caughtAt: NOW - 1000,
      price: 200000,
      modelKey: "iphone-13",
      refreshedAt: NOW - 2000,
      discoveryLatencyMs: 1000,
      discoveryKind: "category"
    });
    // Отрицательный замер не пригоден
    db.prepare("UPDATE listings SET discovery_latency_ms = -1 WHERE id = 'edge'").run();
    let stats = getStats(db, "olx", NOW);
    expect(stats).toMatchObject({ avgLatencySec: null, p95LatencySec: null, latencySampleCount: 0 });
    expect(getCoverage(db, "olx", NOW).avgLatencySec).toBeNull();

    // Null — нет замера
    db.prepare("UPDATE listings SET discovery_latency_ms = NULL WHERE id = 'edge'").run();
    stats = getStats(db, "olx", NOW);
    expect(stats).toMatchObject({ avgLatencySec: null, p95LatencySec: null, latencySampleCount: 0 });

    // Ноль — валидный замер (обнаружено в момент обновления OLX)
    db.prepare("UPDATE listings SET discovery_latency_ms = 0 WHERE id = 'edge'").run();
    stats = getStats(db, "olx", NOW);
    expect(stats).toMatchObject({ avgLatencySec: 0, p95LatencySec: 0, latencySampleCount: 1 });
    expect(getCoverage(db, "olx", NOW).avgLatencySec).toBe(0);
    db.close();
  });
});

describe("история цены в DTO", () => {
  it("searchListings, getAlerts и getListingDetail отдают предыдущую цену, момент изменения и историю", () => {
    const db = openDb(":memory:");
    insertCustomListing(db, { id: "h-1", caughtAt: NOW - 10_000, price: 200_000, modelKey: "iphone-13", storageGb: 128 });
    insertCustomListing(db, { id: "h-2", caughtAt: NOW - 9000, price: 120_000, modelKey: "iphone-13", storageGb: 128 });

    // Без изменений: previousPrice/priceChangedAt = null, история — один начальный замер.
    let feedItem = searchListings(db, { limit: 10, now: NOW }).items.find((l) => l.id === "h-1")!;
    expect(feedItem).toMatchObject({ price: 200_000, previousPrice: null, priceChangedAt: null });
    let detail = getListingDetail(db, "h-1")!;
    expect(detail).toMatchObject({ previousPrice: null, priceChangedAt: null });
    expect(detail.priceHistory).toEqual([
      { id: expect.any(Number), price: 200_000, oldPrice: null, observedAt: NOW - 10_000, kind: "initial" }
    ]);

    expect(applyListingPrice(db, getListingRow(db, "h-1")!, 160_000, NOW - 5000, { queue: false })).toBe("drop");
    feedItem = searchListings(db, { limit: 10, now: NOW }).items.find((l) => l.id === "h-1")!;
    expect(feedItem).toMatchObject({ price: 160_000, previousPrice: 200_000, priceChangedAt: NOW - 5000 });
    detail = getListingDetail(db, "h-1")!;
    expect(detail).toMatchObject({ price: 160_000, previousPrice: 200_000, priceChangedAt: NOW - 5000 });
    expect(detail.priceHistory.map((p) => ({ kind: p.kind, price: p.price, oldPrice: p.oldPrice }))).toEqual([
      { kind: "drop", price: 160_000, oldPrice: 200_000 },
      { kind: "initial", price: 200_000, oldPrice: null }
    ]);

    expect(applyListingPrice(db, getListingRow(db, "h-1")!, 170_000, NOW - 1000, { queue: false })).toBe("rise");
    // previousPrice/priceChangedAt отражают последнее изменение (даже рост), история — новые первыми.
    feedItem = searchListings(db, { limit: 10, now: NOW }).items.find((l) => l.id === "h-1")!;
    expect(feedItem).toMatchObject({ price: 170_000, previousPrice: 160_000, priceChangedAt: NOW - 1000 });
    detail = getListingDetail(db, "h-1")!;
    expect(detail).toMatchObject({ price: 170_000, previousPrice: 160_000, priceChangedAt: NOW - 1000 });
    expect(detail.priceHistory.map((p) => p.kind)).toEqual(["rise", "drop", "initial"]);

    // В лентах поиска и алертов соседний лот без изменений остаётся без previousPrice.
    const wl = createWatchlist(db, "iphone 13 128", NOW - 20_000);
    expect(wl.ok).toBe(true);
    const alerts = getAlerts(db, 10);
    const alertDrop = alerts.find((a) => a.listingId === "h-1")!;
    const alertFlat = alerts.find((a) => a.listingId === "h-2")!;
    expect(alertDrop.listing).toMatchObject({ price: 170_000, previousPrice: 160_000, priceChangedAt: NOW - 1000 });
    expect(alertFlat.listing).toMatchObject({ price: 120_000, previousPrice: null, priceChangedAt: null });
    db.close();
  });
});
