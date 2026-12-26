import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getComps, insertListing, openDb, type Db } from "../db";
import { buildValuation } from "./valuation";
import type { Valuation } from "./valuation";
import {
  DB_MODE_META_KEY,
  DemoWriteBlockedError,
  SEED_WATCHLISTS,
  STARTER_WATCHLISTS_META_KEY,
  inspectDatabase,
  seedDemo,
  seedStarterWatchlists
} from "./seed";
import { CRAWL_RUN_RETENTION_MS, pruneListings, recordSweep, startSimulator, tickOnce } from "../ingest/simulator";
import { seededRnd } from "./demo";
import { getMeta, setMeta, withTransaction } from "../db";
import { activateSubscription } from "../services/subscriptions";

const NOW = 1_800_000_000_000;

function demoValuation(): Valuation {
  return buildValuation(
    {
      modelKey: "iphone-13",
      storageGb: 128,
      price: 150000,
      city: "Алматы",
      condition: "good",
      title: "iPhone 13 128GB",
      description: "Состояние хорошее",
      hasPhoto: true,
      sellerNew: false,
      sellerRating: 4.8,
      sellerListings: 4,
      latencyMs: 9000
    },
    []
  );
}

function insertListingWith(db: Db, source: "olx" | "demo", externalId: string, id: string, caughtAt: number = NOW - 30_000): void {
  insertListing(db, {
    id,
    source,
    externalId,
    url: `https://www.olx.kz/d/obyavlenie/${externalId}.html`,
    title: "iPhone 13 128GB",
    description: "Состояние хорошее",
    price: 150000,
    city: "Алматы",
    modelKey: "iphone-13",
    modelName: "iPhone 13",
    brand: "Apple",
    storageGb: 128,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: null,
    sellerListings: 0,
    sellerNew: false,
    hasPhoto: true,
    postedAt: caughtAt - 30_000,
    caughtAt,
    latencyMs: 9000,
    valuation: demoValuation()
  });
}

function insertWatchlist(db: Db, query: string, createdAt: number = NOW): number {
  const res = db
    .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, '{}', 1, ?, 0)")
    .run(query, createdAt);
  return Number(res.lastInsertRowid);
}

describe("seedDemo и стартовые поиски", () => {
  it("создаёт 180 объявлений, 8 поисков и алерты, помечает стартовые поиски флагом", () => {
    const db = openDb(":memory:");
    const res = seedDemo(db, NOW, seededRnd(24));
    expect(res.listings).toBe(180);
    expect(res.watchlists).toBe(SEED_WATCHLISTS.length);
    expect(res.alerts).toBeGreaterThan(0);
    expect(getMeta(db, STARTER_WATCHLISTS_META_KEY)).toBe("1");
    db.close();
  });

  it("отказывается пересобирать базу с боевыми объявлениями без явного разрешения", () => {
    const db = openDb(":memory:");
    insertListingWith(db, "olx", "live-1", "x-1");
    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/боевые объявления/);
    const still = db.prepare("SELECT source FROM listings").all() as unknown as { source: string }[];
    expect(still).toHaveLength(1);
    expect(still[0].source).toBe("olx");
    expect(() => seedDemo(db, NOW, seededRnd(24), { allowDestroyLive: false })).toThrow(/боевые объявления/);

    const reset = seedDemo(db, NOW, seededRnd(24), { allowDestroyLive: true });
    expect(reset.listings).toBe(180);
    const rows = db.prepare("SELECT DISTINCT source FROM listings").all() as unknown as { source: string }[];
    expect(rows.map((r) => r.source)).toEqual(["demo"]);
    db.close();
  });

  it("стартовые поиски добавляются один раз и не возвращаются после удаления", () => {
    const db = openDb(":memory:");
    expect(seedStarterWatchlists(db, NOW)).toBe(SEED_WATCHLISTS.length);
    expect(getMeta(db, STARTER_WATCHLISTS_META_KEY)).toBe("1");
    expect(seedStarterWatchlists(db, NOW)).toBe(0);

    db.prepare("DELETE FROM watchlists").run();
    expect(seedStarterWatchlists(db, NOW)).toBe(0);
    const count = Number((db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n);
    expect(count).toBe(0);

    // Если поиски уже были (пользовательские), стартовые не добавляются, но флаг ставится
    const other = openDb(":memory:");
    other.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('свой поиск', '{}', 1, ?, 0)").run(NOW);
    expect(seedStarterWatchlists(other, NOW)).toBe(0);
    expect(getMeta(other, STARTER_WATCHLISTS_META_KEY)).toBe("1");
    other.close();
    db.close();
  });
});

describe("журнал обходов: хранение и индексы", () => {
  it("recordSweep удаляет записи старше 7 суток и хранит более свежие", () => {
    expect(CRAWL_RUN_RETENTION_MS).toBe(7 * 24 * 3600 * 1000);
    const db = openDb(":memory:");
    const DAY = 24 * 3600 * 1000;
    recordSweep(db, { city: "Алматы", startedAt: NOW - 8 * DAY, durationMs: 100, fetched: 1, inserted: 0 });
    recordSweep(db, { city: "Алматы", startedAt: NOW - 6 * DAY, durationMs: 100, fetched: 1, inserted: 0 });
    recordSweep(db, { city: "Алматы", startedAt: NOW, durationMs: 100, fetched: 1, inserted: 0 });
    const rows = db.prepare("SELECT started_at FROM crawl_runs ORDER BY started_at ASC").all() as unknown as {
      started_at: number;
    }[];
    expect(rows.map((r) => r.started_at)).toEqual([NOW - 6 * DAY, NOW]);
    db.close();
  });

  it("схема содержит уникальный индекс (source, external_id) и индексы журнала", () => {
    const db = openDb(":memory:");
    const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all() as unknown as {
      name: string;
      sql: string | null;
    }[];
    const names = new Set(indexes.map((i) => i.name));
    expect(names.has("idx_listings_source_external")).toBe(true);
    expect(names.has("idx_crawl_runs_started")).toBe(true);
    expect(names.has("idx_crawl_runs_source_status")).toBe(true);
    expect(names.has("idx_crawl_runs_city_started")).toBe(true);
    const unique = indexes.find((i) => i.name === "idx_listings_source_external");
    expect(unique?.sql ?? "").toMatch(/UNIQUE/i);

    insertListingWith(db, "olx", "dup-1", "u-1");
    expect(() => insertListingWith(db, "olx", "dup-1", "u-2")).toThrow(/UNIQUE/i);
    // Тот же external_id у другого источника допустим
    insertListingWith(db, "demo", "dup-1", "d-1");
    db.close();
  });
});

describe("демо-тики и Telegram", () => {
  const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = {};
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.unstubAllGlobals();
  });

  function runUntilAlert(db: Db, rnd: ReturnType<typeof seededRnd>, maxTicks = 80): number {
    let alerts = 0;
    for (let i = 0; i < maxTicks && alerts === 0; i++) {
      alerts = tickOnce(db, { now: NOW, count: 3, rnd }).alerts;
    }
    return alerts;
  }

  it("в демо-режиме синтетические алерты не уходят в Telegram без явного разрешения", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "demo-token";
    process.env.TELEGRAM_CHAT_ID = "chat";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = openDb(":memory:");
    seedDemo(db, NOW, seededRnd(24));
    const alerts = runUntilAlert(db, seededRnd(5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alerts).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
    db.close();
  });

  it("при TELEGRAM_ALLOW_DEMO=1 демо-алерт попадает в очередь с префиксом DEMO и без ссылки", () => {
    process.env.TELEGRAM_BOT_TOKEN = "demo-token";
    process.env.TELEGRAM_CHAT_ID = "chat";
    process.env.TELEGRAM_ALLOW_DEMO = "1";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const db = openDb(":memory:");
    seedDemo(db, NOW, seededRnd(24));
    // Демо-алерты попадают в очередь уведомлений только на платном тарифе.
    activateSubscription(db, undefined, 30, { now: NOW - 1000 });
    const alerts = runUntilAlert(db, seededRnd(9));
    expect(alerts).toBeGreaterThan(0);
    // Сам тик больше не отправляет: сначала запись в очередь, отправкой занимается диспетчер.
    expect(fetchMock).not.toHaveBeenCalled();
    const rows = db.prepare("SELECT text FROM notifications WHERE status = 'pending'").all() as unknown as {
      text: string;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.text).toContain("<b>DEMO</b>");
      expect(row.text).not.toContain("<a href=");
    }
    db.close();
  });
});

describe("защита базы при пересборке демо-данных", () => {
  it("помечает пустую базу как демо и разрешает повторную пересборку без --force", () => {
    const db = openDb(":memory:");
    expect(inspectDatabase(db).kind).toBe("empty");
    expect(getMeta(db, DB_MODE_META_KEY)).toBeNull();
    seedDemo(db, NOW, seededRnd(24));
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("demo");
    expect(inspectDatabase(db)).toMatchObject({ kind: "demo", marker: "demo", demoListings: 180, liveListings: 0 });
    const again = seedDemo(db, NOW, seededRnd(25));
    expect(again.listings).toBe(180);
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("demo");
    db.close();
  });

  it("не сбрасывает боевую базу без объявлений: поиски и журнал сохраняются до --force", () => {
    const db = openDb(":memory:");
    setMeta(db, DB_MODE_META_KEY, "olx");
    insertWatchlist(db, "мой поиск");
    db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES ('olx', 'Алматы', ?, 100, 10, 0, 'blocked', 'HTTP 403')"
    ).run(NOW);
    const info = inspectDatabase(db);
    expect(info.kind).toBe("live");
    expect(info.liveListings).toBe(0);
    expect(info.liveCrawlRuns).toBe(1);

    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/--force/);
    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/боевые данные/);
    expect((db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM crawl_runs").get() as { n: number }).n).toBe(1);
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("olx");

    const reset = seedDemo(db, NOW, seededRnd(24), { allowDestroyLive: true });
    expect(reset.listings).toBe(180);
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("demo");
    expect((db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n).toBe(SEED_WATCHLISTS.length);
    expect((db.prepare("SELECT COUNT(*) AS n FROM crawl_runs WHERE source = 'olx'").get() as { n: number }).n).toBe(0);
    db.close();
  });

  it("не сбрасывает неклассифицированную базу без отметки (только поиск) и сохраняет её до --force", () => {
    const db = openDb(":memory:");
    insertWatchlist(db, "мой единственный поиск");
    const info = inspectDatabase(db);
    expect(info.kind).toBe("unclassified");
    expect(info.marker).toBeNull();
    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/без отметки демо-режима/);
    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/--force/);
    expect((db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE query = 'мой единственный поиск'").get() as { n: number }).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n).toBe(0);
    db.close();
  });

  it("отмечает демо-базу прежней версии без отметки как demo и пересобирает без --force", () => {
    const db = openDb(":memory:");
    insertListingWith(db, "demo", "legacy-demo-1", "ld-1");
    db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES ('demo', 'Алматы', ?, 100, 10, 1, 'ok', 'демо')"
    ).run(NOW - 1000);
    const info = inspectDatabase(db);
    expect(info.kind).toBe("demo");
    expect(info.marker).toBeNull();
    const res = seedDemo(db, NOW, seededRnd(24));
    expect(res.listings).toBe(180);
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("demo");
    db.close();
  });

  it("не классифицирует как демо базу с демо-объявлениями и боевым журналом обходов", () => {
    const db = openDb(":memory:");
    insertListingWith(db, "demo", "demo-1", "d-1");
    db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES ('olx', 'Алматы', ?, 100, 0, 0, 'blocked', 'HTTP 403')"
    ).run(NOW - 1000);
    expect(inspectDatabase(db).kind).toBe("unclassified");
    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/--force/);
    db.close();
  });

  it("отказ при сбросе не оставляет частичных изменений в демо-базе с боевым лотом", () => {
    const db = openDb(":memory:");
    seedDemo(db, NOW, seededRnd(24));
    insertListingWith(db, "olx", "live-mixed", "lx-1");
    const before = Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n);
    expect(() => seedDemo(db, NOW, seededRnd(25))).toThrow(/--force/);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n)).toBe(before);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'olx'").get() as { n: number }).n)).toBe(1);
    expect(getMeta(db, "seeded_at")).toBe(String(NOW));
    expect(getMeta(db, DB_MODE_META_KEY)).toBe("demo");
    db.close();
  });
});

describe("изоляция источников в симуляторе и чистке", () => {
  const DAY = 24 * 3600 * 1000;

  function insertRun(db: Db, source: string, startedAt: number, note: string): void {
    db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES (?, 'Алматы', ?, 100, 1, 0, 'ok', ?)"
    ).run(source, startedAt, note);
  }

  function insertRawListing(
    db: Db,
    opts: { id: string; source: "olx" | "demo"; caughtAt: number; status?: string; favorite?: number }
  ): void {
    db.prepare(
      `INSERT INTO listings (id, source, external_id, url, title, description, price, city, condition, seller_name,
         posted_at, caught_at, latency_ms, valuation_json, favorite, status, created_at)
       VALUES (?, ?, ?, 'https://example.test/offer', 'iPhone 13', 'Состояние хорошее', 150000, 'Алматы', 'good', 'Продавец',
         ?, ?, 1000, '{}', ?, ?, ?)`
    ).run(
      opts.id,
      opts.source,
      `ext-${opts.id}`,
      opts.caughtAt - 10_000,
      opts.caughtAt,
      opts.favorite ?? 0,
      opts.status ?? "new",
      opts.caughtAt
    );
  }

  function insertAlert(db: Db, listingId: string, watchlistId: number, createdAt: number): void {
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at) VALUES (?, ?, ?)").run(listingId, watchlistId, createdAt);
  }

  it("recordSweep применяет срок хранения только к записям своего источника", () => {
    const old = NOW - 8 * DAY;

    // Демо-база: старые demo-записи удаляются, свежая остаётся, отметка demo сохраняется
    const demoDb = openDb(":memory:");
    setMeta(demoDb, DB_MODE_META_KEY, "demo");
    insertRun(demoDb, "demo", old, "старый демо");
    recordSweep(demoDb, { city: "Алматы", startedAt: NOW, durationMs: 100, fetched: 1, inserted: 0, source: "demo" });
    const afterDemo = demoDb.prepare("SELECT source, note FROM crawl_runs ORDER BY id ASC").all() as unknown as {
      source: string;
      note: string;
    }[];
    expect(afterDemo.map((r) => `${r.source}:${r.note}`)).toEqual(["demo:инкрементальный обход по новым"]);
    expect(getMeta(demoDb, DB_MODE_META_KEY)).toBe("demo");
    demoDb.close();

    // Боевая база: olx-обход удаляет только старые olx-записи и сохраняет демо-журнал
    const olxDb = openDb(":memory:");
    setMeta(olxDb, DB_MODE_META_KEY, "olx");
    insertRun(olxDb, "olx", old, "старый боевой");
    insertRun(olxDb, "demo", old, "старый демо");
    insertRun(olxDb, "demo", NOW - 1000, "свежий демо");
    recordSweep(olxDb, { city: "Алматы", startedAt: NOW, durationMs: 100, fetched: 1, inserted: 0, source: "olx" });
    const afterOlx = olxDb.prepare("SELECT source, note FROM crawl_runs ORDER BY id ASC").all() as unknown as {
      source: string;
      note: string;
    }[];
    expect(afterOlx.some((r) => r.note === "старый боевой")).toBe(false);
    expect(afterOlx.some((r) => r.note === "старый демо")).toBe(true);
    expect(afterOlx.some((r) => r.note === "свежий демо")).toBe(true);
    expect(afterOlx.some((r) => r.source === "olx" && r.note === "инкрементальный обход по новым")).toBe(true);
    olxDb.close();
  });

  it("демо-тик, демо-обход и pruneListings отклоняются в неклассифицированной базе с поиском", () => {
    const db = openDb(":memory:");
    insertWatchlist(db, "мой поиск");
    expect(() => tickOnce(db, { now: NOW, rnd: seededRnd(1) })).toThrow(DemoWriteBlockedError);
    expect(() => recordSweep(db, { city: "Алматы", startedAt: NOW, durationMs: 100, fetched: 1, inserted: 0, source: "demo" })).toThrow(
      DemoWriteBlockedError
    );
    expect(() => pruneListings(db, NOW)).toThrow(DemoWriteBlockedError);
    expect(inspectDatabase(db)).toMatchObject({
      kind: "unclassified",
      marker: null,
      listings: 0,
      alerts: 0,
      crawlRuns: 0,
      watchlists: 1
    });
    expect(() => seedDemo(db, NOW, seededRnd(24))).toThrow(/--force/);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE query = 'мой поиск'").get() as { n: number }).n
    ).toBe(1);
    db.close();
  });

  it("pruneListings удаляет старые демо-лоты с алертами в демо-базе, но не трогает защищённые", () => {
    const db = openDb(":memory:");
    setMeta(db, DB_MODE_META_KEY, "demo");
    const old = NOW - 72 * 3600 * 1000;
    const wl = insertWatchlist(db, "поиск");
    insertRawListing(db, { id: "demo-old", source: "demo", caughtAt: old });
    insertRawListing(db, { id: "demo-fav", source: "demo", caughtAt: old, favorite: 1 });
    insertRawListing(db, { id: "demo-declined", source: "demo", caughtAt: old, status: "declined" });
    insertAlert(db, "demo-old", wl, old);

    const removed = pruneListings(db, NOW);
    expect(removed).toBe(1);
    const ids = (db.prepare("SELECT id FROM listings ORDER BY id").all() as unknown as { id: string }[]).map((r) => r.id);
    expect(ids).toEqual(["demo-declined", "demo-fav"]);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number }).n)).toBe(0);
    db.close();
  });

  it("pruneListings отклоняется в базе с боевым лотом (даже с отметкой demo) и не трогает данные", () => {
    const db = openDb(":memory:");
    setMeta(db, DB_MODE_META_KEY, "demo");
    const old = NOW - 72 * 3600 * 1000;
    const wl = insertWatchlist(db, "поиск");
    insertRawListing(db, { id: "demo-old", source: "demo", caughtAt: old });
    insertRawListing(db, { id: "olx-old", source: "olx", caughtAt: old });
    insertAlert(db, "demo-old", wl, old);
    insertAlert(db, "olx-old", wl, old);

    expect(inspectDatabase(db).kind).toBe("live");
    expect(() => pruneListings(db, NOW)).toThrow(DemoWriteBlockedError);
    const ids = (db.prepare("SELECT id FROM listings ORDER BY id").all() as unknown as { id: string }[]).map((r) => r.id);
    expect(ids).toEqual(["demo-old", "olx-old"]);
    const alertIds = (db.prepare("SELECT listing_id FROM alerts ORDER BY listing_id").all() as unknown as { listing_id: string }[]).map(
      (r) => r.listing_id
    );
    expect(alertIds).toEqual(["demo-old", "olx-old"]);
    db.close();
  });

  it("лимит в 4000 строк применяется к демо-объявлениям и не удаляет защищённые", () => {
    const db = openDb(":memory:");
    setMeta(db, DB_MODE_META_KEY, "demo");
    const wl = insertWatchlist(db, "поиск");
    withTransaction(db, () => {
      for (let i = 0; i < 4002; i++) {
        insertRawListing(db, { id: `demo-${i}`, source: "demo", caughtAt: NOW - i * 1000 });
      }
    });
    insertAlert(db, "demo-4001", wl, NOW);
    insertAlert(db, "demo-1", wl, NOW);

    const removed = pruneListings(db, NOW);
    expect(removed).toBe(502);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n)).toBe(3500);
    // самые старые демо-лоты и их алерты удалены, более свежие — на месте
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE id = 'demo-4001'").get() as { n: number }).n)).toBe(0);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE listing_id = 'demo-4001'").get() as { n: number }).n)).toBe(0);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE id = 'demo-1'").get() as { n: number }).n)).toBe(1);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE listing_id = 'demo-1'").get() as { n: number }).n)).toBe(1);
    db.close();
  });

  it("getComps учитывает только объявления своего источника", () => {
    const db = openDb(":memory:");
    insertRawListing(db, { id: "demo-1", source: "demo", caughtAt: NOW - 1000 });
    insertRawListing(db, { id: "olx-1", source: "olx", caughtAt: NOW - 1000 });
    insertRawListing(db, { id: "olx-2", source: "olx", caughtAt: NOW - 1000 });
    db.prepare("UPDATE listings SET model_key = 'iphone-13'").run();

    const olx = getComps(db, "iphone-13", "", NOW - 3600_000, "olx");
    expect(olx).toHaveLength(2);
    expect(getComps(db, "iphone-13", "olx-1", NOW - 3600_000, "olx")).toHaveLength(1);
    expect(getComps(db, "iphone-13", "", NOW - 3600_000, "demo")).toHaveLength(1);
    db.close();
  });

  it("вложенные транзакции откатывают только внутренний savepoint", () => {
    const db = openDb(":memory:");
    setMeta(db, DB_MODE_META_KEY, "demo");
    expect(() =>
      withTransaction(db, () => {
        recordSweep(db, { city: "Алматы", startedAt: NOW + 10_000, durationMs: 100, fetched: 1, inserted: 0, source: "demo" });
        expect(() =>
          withTransaction(db, () => {
            recordSweep(db, { city: "Павлодар", startedAt: NOW + 20_000, durationMs: 100, fetched: 1, inserted: 0, source: "demo" });
            throw new Error("inner-fail");
          })
        ).toThrow("inner-fail");
      })
    ).not.toThrow();
    const rows = db.prepare("SELECT city, started_at FROM crawl_runs ORDER BY id ASC").all() as unknown as {
      city: string;
      started_at: number;
    }[];
    expect(rows).toEqual([{ city: "Алматы", started_at: NOW + 10_000 }]);
    expect(getMeta(db, "last_sweep_at")).toBe(String(NOW + 10_000));
    db.close();
  });

  it("startSimulator навсегда останавливается, когда база переходит боевому режиму", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = openDb(":memory:");
    try {
      seedDemo(db, NOW, seededRnd(24));
      const seeded = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
      expect(seeded).toBe(180);

      const handle = startSimulator(db, 1000, seededRnd(11));
      vi.advanceTimersByTime(1000);
      const before = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
      // Первый тик отработал на демо-базе: появился синтетический лот и отметка времени тика
      expect(before).toBeGreaterThan(seeded);
      expect(getMeta(db, "last_tick_at")).not.toBeNull();

      // Другой рантайм забирает файл под боевой режим OLX
      setMeta(db, DB_MODE_META_KEY, "olx");
      vi.advanceTimersByTime(1000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("демо-поток остановлен");
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(before);

      // Следующие тики не выполняются: счётчики и журнал не меняются
      vi.advanceTimersByTime(8000);
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(before);
      expect(getMeta(db, "last_sweep_at")).toBe(String(NOW));
      expect(getMeta(db, DB_MODE_META_KEY)).toBe("olx");
      expect(warn).toHaveBeenCalledTimes(1);
      handle.stop();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
      db.close();
    }
  });

  it("startSimulator отказывается запускаться на базе с боевыми объявлениями", () => {
    const db = openDb(":memory:");
    insertListingWith(db, "olx", "live-sim", "sim-1");
    expect(() => startSimulator(db, 60_000)).toThrow(/боевые объявления/);
    expect(() => startSimulator(db, 60_000)).toThrow(/data\/sweep-demo\.db/);
    db.close();
  });

  it("startSimulator запускается на демо-базе и останавливается", () => {
    const db = openDb(":memory:");
    seedDemo(db, NOW, seededRnd(24));
    const handle = startSimulator(db, 60_000);
    expect(() => handle.stop()).not.toThrow();
    db.close();
  });
});
