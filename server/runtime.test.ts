import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AccessStateDTO, DiagnosticsDTO } from "../shared/types";
import { getMeta, insertListing, openDb, type Db } from "./db";
import { seededRnd } from "./domain/demo";
import { parseQuery } from "./domain/normalize";
import { DB_MODE_META_KEY, inspectDatabase, seedDemo } from "./domain/seed";
import { buildValuation } from "./domain/valuation";
import { OlxKzAdapter, type OlxFeedBatch, type RawOlxListing } from "./ingest/olx";
import { startSimulator } from "./ingest/simulator";
import {
  createOlxLoop,
  formatUrlHost,
  initializeOlxDatabase,
  isLoopbackHost,
  loadDotEnv,
  startRadar,
  stripHostBrackets,
  type RadarInstance
} from "./runtime";

const FIXED = 1_800_000_000_000;

function makeLiveDb(file: string, externalId = "live-keep"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDb(file);
  const valuation = buildValuation(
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
  insertListing(db, {
    id: "o-live-1",
    source: "olx",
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
    sellerRating: 4.8,
    sellerListings: 4,
    sellerNew: false,
    hasPhoto: true,
    postedAt: FIXED - 60_000,
    caughtAt: FIXED - 30_000,
    latencyMs: 9000,
    valuation
  });
  db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
    "мой поиск iphone 13 pro 256",
    JSON.stringify(parseQuery("iphone 13 pro 256")),
    FIXED
  );
  db.close();
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("waitFor: timeout"));
      }
    }, 10);
  });
}

describe("runtime SWEEP (24)", () => {
  it("isLoopbackHost пропускает только локальные адреса", () => {
    for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "0:0:0:0:0:0:0:1"]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com", ""]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  it("formatUrlHost заключает IPv6 в скобки и заменяет any-адреса на loopback", () => {
    expect(stripHostBrackets("[::1]")).toBe("::1");
    expect(stripHostBrackets("127.0.0.1")).toBe("127.0.0.1");
    expect(formatUrlHost("::1")).toBe("[::1]");
    expect(formatUrlHost("[::1]")).toBe("[::1]");
    expect(formatUrlHost("0:0:0:0:0:0:0:1")).toBe("[::1]");
    expect(formatUrlHost("0.0.0.0")).toBe("127.0.0.1");
    expect(formatUrlHost("::")).toBe("127.0.0.1");
    expect(formatUrlHost("0:0:0:0:0:0:0:0")).toBe("127.0.0.1");
    expect(formatUrlHost("127.0.0.1")).toBe("127.0.0.1");
    expect(formatUrlHost("LOCALHOST")).toBe("localhost");
    expect(formatUrlHost("192.168.1.5")).toBe("192.168.1.5");
  });

  it("loadDotEnv читает файл, снимает кавычки и не перетирает уже заданные переменные", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-env-"));
    const file = path.join(dir, ".env");
    delete process.env.SWEEP_TEST_DOTENV_A;
    process.env.SWEEP_TEST_DOTENV_B = "keep";
    fs.writeFileSync(
      file,
      '# комментарий\r\nSWEEP_TEST_DOTENV_A="hello world"\r\nSWEEP_TEST_DOTENV_B=overwrite\r\nSWEEP_TEST_DOTENV_C=\'single\'\r\n',
      "utf8"
    );
    try {
      loadDotEnv(file);
      expect(process.env.SWEEP_TEST_DOTENV_A).toBe("hello world");
      expect(process.env.SWEEP_TEST_DOTENV_B).toBe("keep");
      expect(process.env.SWEEP_TEST_DOTENV_C).toBe("single");
      expect(() => loadDotEnv(path.join(dir, "missing.env"))).not.toThrow();
    } finally {
      delete process.env.SWEEP_TEST_DOTENV_A;
      delete process.env.SWEEP_TEST_DOTENV_B;
      delete process.env.SWEEP_TEST_DOTENV_C;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runtime SWEEP (24): миграция демо-базы в OLX и защита от параллельных рантаймов", () => {
  function insertRawListing(db: Db, id: string, source: "demo" | "olx"): void {
    db.prepare(
      `INSERT INTO listings (id, source, external_id, url, title, description, price, city, condition, seller_name,
         posted_at, caught_at, latency_ms, valuation_json, created_at)
       VALUES (?, ?, ?, 'https://example.test/offer', 'iPhone 13', 'ok', 150000, 'Алматы', 'good', 'Продавец', ?, ?, 1000, '{}', ?)`
    ).run(id, source, `ext-${id}`, FIXED - 2000, FIXED - 1000, FIXED - 1000);
  }

  function counts(db: Db): { listings: number; alerts: number; runs: number } {
    const one = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
    return {
      listings: one("SELECT COUNT(*) AS n FROM listings"),
      alerts: one("SELECT COUNT(*) AS n FROM alerts"),
      runs: one("SELECT COUNT(*) AS n FROM crawl_runs")
    };
  }

  it("initializeOlxDatabase очищает демо-данные и пересчитывает счётчики поисков по боевым алертам", () => {
    // 1. Чистая демо-база: все совпадения синтетические — счётчики обнуляются, поиски сохраняются
    const demoDb = openDb(":memory:");
    seedDemo(demoDb, FIXED, seededRnd(24));
    const beforeCounts = counts(demoDb);
    expect(beforeCounts.listings).toBe(180);
    const matchedBefore = Number(
      (demoDb.prepare("SELECT COALESCE(SUM(matches_total), 0) AS n FROM watchlists").get() as { n: number }).n
    );
    expect(matchedBefore).toBeGreaterThan(0);

    const migrated = initializeOlxDatabase(demoDb);
    expect(migrated.removed.listings).toBe(180);
    expect(getMeta(demoDb, DB_MODE_META_KEY)).toBe("olx");
    expect(inspectDatabase(demoDb)).toMatchObject({ kind: "live", listings: 0, crawlRuns: 0, watchlists: 8 });
    expect(
      Number((demoDb.prepare("SELECT COALESCE(SUM(matches_total), 0) AS n FROM watchlists").get() as { n: number }).n)
    ).toBe(0);
    expect(counts(demoDb)).toEqual({ listings: 0, alerts: 0, runs: 0 });
    demoDb.close();

    // 2. Смешанная база: остаются только боевые алерты; счётчик = числу оставшихся боевых алертов
    const mixed = openDb(":memory:");
    const wlId = Number(
      mixed
        .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('поиск', '{}', 1, ?, 3)")
        .run(FIXED).lastInsertRowid
    );
    insertRawListing(mixed, "demo-1", "demo");
    insertRawListing(mixed, "olx-1", "olx");
    mixed.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES ('demo-1', ?, ?, 'in_app')").run(wlId, FIXED);
    mixed.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES ('olx-1', ?, ?, 'in_app')").run(wlId, FIXED);
    // Очередь уведомлений: осиротевшая запись и запись исчезнувшего демо-лота удаляются, боевая остаётся.
    const insertNotif = (key: string, listingId: string) =>
      mixed
        .prepare(
          `INSERT INTO notifications(dedupe_key, listing_id, priority, status, attempts, next_attempt_at, created_at, text, digest_line, watchlist_ids, source)
           VALUES (?, ?, 1, 'pending', 0, ?, ?, 'x', 'x', '[]', 'olx')`
        )
        .run(key, listingId, FIXED, FIXED);
    insertNotif("gone-demo", "demo-1");
    insertNotif("orphan", "missing-lot");
    insertNotif("live", "olx-1");
    initializeOlxDatabase(mixed);
    expect(counts(mixed)).toEqual({ listings: 1, alerts: 1, runs: 0 });
    const notifKeys = (mixed.prepare("SELECT dedupe_key FROM notifications").all() as unknown as { dedupe_key: string }[]).map(
      (r) => r.dedupe_key
    );
    expect(notifKeys).toEqual(["live"]);
    expect(
      Number((mixed.prepare("SELECT matches_total FROM watchlists WHERE id = ?").get(wlId) as { matches_total: number }).matches_total)
    ).toBe(1);

    // 3. Повторный боевой запуск на чисто боевой базе не трогает пожизненный счётчик совпадений
    mixed.prepare("UPDATE watchlists SET matches_total = 5 WHERE id = ?").run(wlId);
    initializeOlxDatabase(mixed);
    expect(
      Number((mixed.prepare("SELECT matches_total FROM watchlists WHERE id = ?").get(wlId) as { matches_total: number }).matches_total)
    ).toBe(5);
    mixed.close();
  });

  it("initializeOlxDatabase откатывается целиком, если стартовые поиски не добавились", () => {
    const db = openDb(":memory:");
    insertRawListing(db, "demo-1", "demo");
    db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES ('demo', 'Алматы', ?, 100, 5, 1, 'ok', 'демо')"
    ).run(FIXED);
    db.exec("CREATE TRIGGER fail_starter BEFORE INSERT ON watchlists BEGIN SELECT RAISE(ABORT, 'boom'); END;");

    expect(() => initializeOlxDatabase(db)).toThrow(/boom/);
    expect(counts(db)).toEqual({ listings: 1, alerts: 0, runs: 1 });
    expect(getMeta(db, DB_MODE_META_KEY)).toBeNull();
    expect(inspectDatabase(db)).toMatchObject({ kind: "demo", watchlists: 0, listings: 1 });
    db.close();
  });

  it("симулятор на общем файле останавливается после боевой инициализации и не дописывает синтетику", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-h1-"));
    const file = path.join(dir, "shared.db");
    const demoDb = openDb(file);
    const olxDb = openDb(file);
    try {
      seedDemo(demoDb, FIXED, seededRnd(24));
      const handle = startSimulator(demoDb, 1000, seededRnd(11));
      vi.advanceTimersByTime(1000);
      expect(counts(olxDb).listings).toBeGreaterThan(180);

      // Второй рантайм на том же файле забирает базу под боевой режим OLX
      initializeOlxDatabase(olxDb);
      expect(getMeta(olxDb, DB_MODE_META_KEY)).toBe("olx");
      expect(counts(olxDb)).toEqual({ listings: 0, alerts: 0, runs: 0 });

      // Следующий тик старого симулятора видит смену владельца и останавливается навсегда
      vi.advanceTimersByTime(1000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("демо-поток остановлен");

      vi.advanceTimersByTime(8000);
      expect(counts(olxDb)).toEqual({ listings: 0, alerts: 0, runs: 0 });
      expect(getMeta(olxDb, DB_MODE_META_KEY)).toBe("olx");
      expect(getMeta(olxDb, "last_sweep_at")).toBeNull();
      expect(getMeta(olxDb, "last_tick_at")).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      handle.stop();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
      olxDb.close();
      demoDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("встроенный сервер: статика, CSP, API и остановка", () => {
  let tmpDir = "";
  let instance: RadarInstance | null = null;
  const logs: string[] = [];
  const indexHtml = '<!doctype html><html><head><meta charset="utf-8"><title>SWEEP (24)</title></head><body><div id="root"></div></body></html>';

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-runtime-"));
    const distDir = path.join(tmpDir, "dist");
    fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), indexHtml, "utf8");
    fs.writeFileSync(path.join(distDir, "assets", "app.js"), "console.log('sweep');", "utf8");
    instance = await startRadar({
      root: tmpDir,
      distDir,
      envFile: false,
      dbPath: path.join(tmpDir, "sweep.db"),
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (message) => logs.push(message)
    });
  });

  afterAll(async () => {
    if (instance) await instance.close();
    instance = null;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("стартует на loopback, создаёт демо-базу и не пишет предупреждение о сети", () => {
    expect(instance).not.toBeNull();
    expect(instance!.hasDist).toBe(true);
    expect(instance!.host).toBe("127.0.0.1");
    expect(instance!.port).toBeGreaterThan(0);
    expect(instance!.url).toBe(`http://127.0.0.1:${instance!.port}`);
    expect(instance!.channel).toBe("public");
    expect(instance!.access.level).toBe("beta");
    expect(instance!.access.label).toBe("РЕЛИЗ");
    expect(instance!.isIngestRunning()).toBe(true);
    expect(logs.some((l) => l.includes("демо-база создана"))).toBe(true);
    expect(logs.some((l) => l.includes("[sweep] ядро запущено"))).toBe(true);
    expect(logs.some((l) => l.includes("ВНИМАНИЕ"))).toBe(false);
  });

  it("отдаёт index.html с CSP и SPA-маршруты, а /api — JSON", async () => {
    const html = await fetch(`${instance!.url}/`);
    expect(html.status).toBe(200);
    const csp = html.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("x-frame-options")).toBe("DENY");
    expect(html.headers.get("referrer-policy")).toBe("no-referrer");
    // index.html и SPA-fallback ревалидируются, чтобы обновление подхватывалось сразу.
    expect(html.headers.get("cache-control")).toBe("no-cache");
    expect(await html.text()).toBe(indexHtml);

    const spa = await fetch(`${instance!.url}/console/manual`);
    expect(spa.status).toBe(200);
    expect(spa.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(spa.headers.get("cache-control")).toBe("no-cache");
    expect(await spa.text()).toBe(indexHtml);

    const js = await fetch(`${instance!.url}/assets/app.js`);
    expect(js.status).toBe(200);
    // Хэшированные ассеты Vite кэшируются браузером надолго.
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(js.headers.get("vary")).toContain("Accept-Encoding");
    expect(await js.text()).toContain("sweep");

    const health = await fetch(`${instance!.url}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, mode: "demo" });

    const stats = await fetch(`${instance!.url}/api/stats`);
    expect(stats.status).toBe(200);
    expect(await stats.json()).toMatchObject({ ingestMode: "demo", listingsTotal: 180 });

    const missingApi = await fetch(`${instance!.url}/api/nope`);
    expect(missingApi.status).toBe(404);
    expect(((await missingApi.json()) as { error: string }).error).toBeTruthy();

    const missingAsset = await fetch(`${instance!.url}/assets/nope.js`);
    expect(missingAsset.status).toBe(404);

    const postMissing = await fetch(`${instance!.url}/console`, { method: "POST" });
    expect(postMissing.status).toBe(405);
  });

  it("корректно закрывается и освобождает порт", async () => {
    const healthUrl = `${instance!.url}/api/health`;
    await instance!.close();
    instance = null;
    await expect(fetch(healthUrl)).rejects.toThrow();
  });
});

describe("раздельные базы demo и olx, предупреждения и сети", () => {
  const ENV_KEYS = ["SWEEP_DB", "SWEEP_DEMO_DB", "INGEST_MODE", "HOST", "PORT", "OLX_LIMIT", "OLX_POLL_MS", "OLX_API_URL"] as const;
  let saved: Record<string, string | undefined> = {};
  let tmpDir = "";
  const instances: RadarInstance[] = [];

  beforeEach(() => {
    saved = {};
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-modes-"));
  });

  afterEach(async () => {
    for (const inst of instances.splice(0)) {
      try {
        await inst.close();
      } catch {
        // уже закрыт
      }
    }
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("веб-демо по умолчанию использует отдельную базу и переключение live → demo → live не теряет данные", async () => {
    const liveFile = path.join(tmpDir, "data", "sweep.db");
    const demoFile = path.join(tmpDir, "data", "sweep-demo.db");
    makeLiveDb(liveFile, "live-keep");

    // 1. Демо-режим без явного пути к БД: создаётся/используется sweep-demo.db, боевая база не тронута
    const logs1: string[] = [];
    const demo1 = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs1.push(m)
    });
    instances.push(demo1);
    expect(demo1.dbPath).toBe(demoFile);
    expect(fs.existsSync(demoFile)).toBe(true);
    expect(logs1.some((l) => l.includes("демо-база создана"))).toBe(true);
    expect(Number((demo1.db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n)).toBe(180);
    expect(Number((demo1.db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'olx'").get() as { n: number }).n)).toBe(0);
    await demo1.close();
    instances.pop();

    // Боевая база сохранила объявление и пользовательский поиск
    const liveCheck1 = openDb(liveFile);
    expect((liveCheck1.prepare("SELECT COUNT(*) AS n FROM listings WHERE external_id = 'live-keep'").get() as { n: number }).n).toBe(1);
    expect((liveCheck1.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE query = 'мой поиск iphone 13 pro 256'").get() as { n: number }).n).toBe(1);
    liveCheck1.close();

    // 2. Боевой режим: используется sweep.db, боевые данные на месте, стартовые поиски не добавлены поверх своих
    const logs2: string[] = [];
    const live = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      port: 0,
      host: "127.0.0.1",
      mode: "olx",
      olxPollMs: 60_000,
      fetchImpl: async () => {
        throw new Error("offline-test");
      },
      log: (m) => logs2.push(m)
    });
    instances.push(live);
    expect(live.dbPath).toBe(liveFile);
    expect(logs2.some((l) => l.includes("боевой режим OLX"))).toBe(true);
    expect(Number((live.db.prepare("SELECT COUNT(*) AS n FROM listings WHERE external_id = 'live-keep'").get() as { n: number }).n)).toBe(1);
    expect(Number((live.db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(1);
    expect(Number((live.db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n)).toBe(1);
    await live.close();
    instances.pop();

    // 3. Возврат в демо-режим: снова sweep-demo.db, без пересоздания и без потери боевой базы
    const logs3: string[] = [];
    const demo2 = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs3.push(m)
    });
    instances.push(demo2);
    expect(demo2.dbPath).toBe(demoFile);
    expect(logs3.some((l) => l.includes("демо-база создана"))).toBe(false);
    expect(Number((demo2.db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(180);
    await demo2.close();
    instances.pop();

    const liveCheck2 = openDb(liveFile);
    expect((liveCheck2.prepare("SELECT COUNT(*) AS n FROM listings WHERE external_id = 'live-keep'").get() as { n: number }).n).toBe(1);
    expect((liveCheck2.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n).toBe(1);
    liveCheck2.close();
  });

  it("демо-база с боевыми объявлениями не пересоздаётся: предупреждение и сохранение данных", async () => {
    const demoFile = path.join(tmpDir, "data", "sweep-demo.db");
    makeLiveDb(demoFile, "olx-in-demo");
    const logs: string[] = [];
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs.push(m)
    });
    instances.push(inst);
    expect(inst.dbPath).toBe(demoFile);
    expect(logs.some((l) => l.includes("ВНИМАНИЕ: в демо-базе") && l.includes("боевые объявления"))).toBe(true);
    expect(logs.some((l) => l.includes("демо-база создана"))).toBe(false);
    expect(logs.some((l) => l.includes("режим DEMO"))).toBe(false);
    expect(inst.isIngestRunning()).toBe(false);
    inst.startIngest();
    expect(inst.isIngestRunning()).toBe(false);
    const rows = inst.db.prepare("SELECT source FROM listings").all() as unknown as { source: string }[];
    expect(rows.map((r) => r.source)).toEqual(["olx"]);
    expect((inst.db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE query = 'мой поиск iphone 13 pro 256'").get() as { n: number }).n).toBe(1);
    await inst.close();
    instances.pop();

    const check = openDb(demoFile);
    expect((check.prepare("SELECT COUNT(*) AS n FROM listings WHERE external_id = 'olx-in-demo'").get() as { n: number }).n).toBe(1);
    check.close();
  });

  it("помечает боевую базу отметкой olx и не пересоздаёт её при запуске демо-режима на том же пути", async () => {
    const sharedFile = path.join(tmpDir, "shared.db");
    const logsLive: string[] = [];
    const live = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: sharedFile,
      port: 0,
      host: "127.0.0.1",
      mode: "olx",
      olxPollMs: 60_000,
      fetchImpl: async () => {
        throw new Error("offline-test");
      },
      log: (m) => logsLive.push(m)
    });
    instances.push(live);
    expect(getMeta(live.db, DB_MODE_META_KEY)).toBe("olx");
    expect(Number((live.db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n)).toBe(8);
    live.db
      .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('свой боевой поиск', '{}', 1, ?, 0)")
      .run(FIXED);
    await live.close();
    instances.pop();

    const logsDemo: string[] = [];
    const demo = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: sharedFile,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logsDemo.push(m)
    });
    instances.push(demo);
    expect(demo.dbPath).toBe(sharedFile);
    expect(logsDemo.some((l) => l.includes("ВНИМАНИЕ: в демо-базе") && l.includes("боевые данные"))).toBe(true);
    expect(logsDemo.some((l) => l.includes("демо-база создана"))).toBe(false);
    expect(logsDemo.some((l) => l.includes("режим DEMO"))).toBe(false);
    expect(Number((demo.db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(0);
    expect(Number((demo.db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n)).toBe(9);
    await demo.close();
    instances.pop();
  });

  it("немедленная проверка при создании поиска дочитывает несколько страниц OLX и не оставляет курсор", async () => {
    process.env.OLX_LIMIT = "2";
    const file = path.join(tmpDir, "data", "sweep.db");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const setup = openDb(file);
    setup
      .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('архив', '{}', 0, ?, 0)")
      .run(FIXED);
    setup.close();

    const queryCalls: number[] = [];
    const postedIso = new Date(Date.now() - 3600_000).toISOString();
    const offer = (id: string, title: string, price: number) => ({
      id,
      url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
      title,
      description: "Состояние отличное, всё работает, без дефектов",
      created_time: postedIso,
      last_refresh_time: postedIso,
      status: "active",
      params: [{ key: "price", value: { value: price, currency: "KZT", label: `${price} тг.`, negotiable: false } }],
      location: { city: { name: "Алматы" }, region: { name: "Алматинская область" } },
      user: { name: "Продавец", created: postedIso },
      photos: [{ url: "https://example.invalid/photo.jpg" }],
      category: { id: 80, type: "electronics" },
      promotion: { top_ad: false }
    });
    const pages: Record<number, unknown[]> = {
      0: [
        offer("nb-1", "Ноутбук ASUS Vivobook 16", 220_000),
        offer("nb-2", "Ноутбук Lenovo IdeaPad 3", 180_000)
      ],
      2: [
        offer("nb-3", "Ноутбук HP Pavilion 15", 190_000),
        offer("nb-4", "Ноутбук ASUS Vivobook 15", 200_000)
      ],
      4: [offer("nb-5", "Ноутбук Lenovo IdeaPad 5", 210_000)]
    };
    const json = (data: unknown[]) =>
      new Response(JSON.stringify({ data, metadata: { source: { organic: data.map((_, i) => i), promoted: [] } } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });

    const live = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      port: 0,
      host: "127.0.0.1",
      mode: "olx",
      olxPollMs: 60_000,
      olxQueryMs: 60_000,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.searchParams.get("query") === "ноутбук") {
          const offset = Number(url.searchParams.get("offset") ?? "0");
          queryCalls.push(offset);
          return json(pages[offset] ?? []);
        }
        return json([]);
      }
    });
    instances.push(live);

    const res = await fetch(`${live.url}/api/watchlists`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "ноутбук" })
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { matched: number; watchlist: { currentMatches: number } };
    expect(body.matched).toBe(5);
    expect(body.watchlist.currentMatches).toBe(5);
    expect(queryCalls).toEqual([0, 2, 4]);
    const saved = Number(
      (live.db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'olx'").get() as { n: number }).n
    );
    expect(saved).toBe(5);
    const rawOffsets = getMeta(live.db, "query_watch_deep_offsets");
    expect(rawOffsets === null || rawOffsets === "{}").toBe(true);
  });

  it("неклассифицированная база с одним поиском не засевается и не получает симулятор в демо-режиме", async () => {
    const file = path.join(tmpDir, "unmarked.db");
    const setup = openDb(file);
    setup
      .prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES ('сохранённый поиск', '{}', 1, ?, 0)")
      .run(FIXED);
    setup.close();
    const logs: string[] = [];
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: file,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs.push(m)
    });
    instances.push(inst);
    expect(
      logs.some((l) => l.includes("ВНИМАНИЕ: в демо-базе") && l.includes("неклассифицированные") && l.includes("боевые объявления"))
    ).toBe(true);
    expect(logs.some((l) => l.includes("демо-база создана"))).toBe(false);
    expect(logs.some((l) => l.includes("режим DEMO"))).toBe(false);
    expect(inst.isIngestRunning()).toBe(false);
    inst.startIngest();
    expect(inst.isIngestRunning()).toBe(false);
    expect(Number((inst.db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(0);
    expect(
      Number((inst.db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE query = 'сохранённый поиск'").get() as { n: number }).n)
    ).toBe(1);
    expect(getMeta(inst.db, DB_MODE_META_KEY)).toBeNull();
    await inst.close();
    instances.pop();
  });

  it("демо-база прежней версии без отметки закрепляется как demo и не пересоздаётся", async () => {
    const file = path.join(tmpDir, "legacy-demo.db");
    const setup = openDb(file);
    setup
      .prepare(
        `INSERT INTO listings (id, source, external_id, url, title, description, price, city, condition, seller_name,
           posted_at, caught_at, latency_ms, valuation_json, created_at)
         VALUES ('d-old', 'demo', 'legacy-d', 'https://example.test/offer', 'iPhone 13', 'Состояние хорошее', 150000, 'Алматы',
           'good', 'Продавец', ?, ?, 1000, '{}', ?)`
      )
      .run(FIXED - 60_000, FIXED - 30_000, FIXED - 30_000);
    setup
      .prepare(
        "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES ('demo', 'Алматы', ?, 100, 5, 1, 'ok', 'демо')"
      )
      .run(FIXED);
    setup.close();
    const logs: string[] = [];
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: file,
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs.push(m)
    });
    instances.push(inst);
    expect(logs.some((l) => l.includes("ВНИМАНИЕ"))).toBe(false);
    expect(logs.some((l) => l.includes("демо-база создана"))).toBe(false);
    expect(logs.some((l) => l.includes("режим DEMO"))).toBe(true);
    expect(getMeta(inst.db, DB_MODE_META_KEY)).toBe("demo");
    expect(Number((inst.db.prepare("SELECT COUNT(*) AS n FROM listings WHERE id = 'd-old'").get() as { n: number }).n)).toBe(1);
    expect(Number((inst.db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(1);
    await inst.close();
    instances.pop();
  });

  it("HOST=0.0.0.0 логирует предупреждение, а URL показывает loopback", async () => {
    const logs: string[] = [];
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: path.join(tmpDir, "host-any.db"),
      port: 0,
      host: "0.0.0.0",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs.push(m)
    });
    instances.push(inst);
    expect(inst.host).toBe("0.0.0.0");
    expect(inst.port).toBeGreaterThan(0);
    expect(inst.url).toBe(`http://127.0.0.1:${inst.port}`);
    expect(logs.some((l) => l.includes("ВНИМАНИЕ: HOST=0.0.0.0"))).toBe(true);
    const health = await fetch(`${inst.url}/api/health`);
    expect(health.status).toBe(200);
    await inst.close();
    instances.pop();
  });

  it("HOST в виде IPv6-литерала (в скобках) слушает ::1 и отдаёт корректный URL", async () => {
    const logs: string[] = [];
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: path.join(tmpDir, "host-v6.db"),
      port: 0,
      host: "[::1]",
      mode: "demo",
      tickMs: 60_000,
      log: (m) => logs.push(m)
    });
    instances.push(inst);
    expect(inst.host).toBe("::1");
    expect(inst.url).toBe(`http://[::1]:${inst.port}`);
    expect(logs.some((l) => l.includes("ВНИМАНИЕ: HOST"))).toBe(false);
    const health = await fetch(`${inst.url}/api/health`);
    expect(health.status).toBe(200);
    await inst.close();
    instances.pop();
  });

  it("неполный первичный добор (2 страницы) повторяется на следующем опросе, затем остаётся одна страница", async () => {
    const db = openDb(":memory:");
    const raw = (id: string, postedAt: number): RawOlxListing => ({
      externalId: id,
      url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
      title: "iPhone 13 128GB",
      description: "Состояние хорошее, без дефектов",
      price: 150000,
      currency: "KZT",
      city: "Алматы",
      district: null,
      region: null,
      sellerName: "Продавец",
      sellerNew: false,
      hasPhoto: true,
      postedAt,
      refreshedAt: null,
      modelKey: "iphone-13",
      modelName: "iPhone 13",
      brand: "Apple",
      storageGb: 128,
      ramGb: null,
      condition: "good",
      isDamaged: false,
      priceNegotiable: false
    });
    const batch = (offers: RawOlxListing[]): OlxFeedBatch => ({
      offers,
      organicCount: offers.length,
      promotedCount: 0,
      skipped: { stale: 0, noPrice: 0, invalid: 0, inactive: 0, currency: 0 }
    });

    const calls: number[] = [];
    const now = Date.now();
    const adapter = new OlxKzAdapter({
      apiUrl: "https://www.olx.kz/api/v1/offers/",
      limit: 1,
      fetchImpl: async () => {
        throw new Error("unused");
      }
    });
    adapter.fetchListings = async (_now, opts) => {
      const offset = opts?.offset ?? 0;
      calls.push(offset);
      if (calls.length === 1) return batch([raw("p1", now - 120_000)]);
      if (calls.length === 2) {
        // Вторая страница первого опроса падает — частичный обход
        throw new Error("page 2 failed");
      }
      if (calls.length === 3) return batch([raw("p1", now - 120_000)]);
      if (calls.length === 4) return batch([raw("p2", now - 60_000)]);
      // Дальше опросы должны быть одностраничными (offset 0)
      return batch([raw("p1", now - 120_000)]);
    };

    const logs: string[] = [];
    let statuses: string[] = [];
    let notes: string[] = [];
    let listingCount = 0;
    const loop = createOlxLoop(db, adapter, 20, (m) => logs.push(m), 0);
    try {
      loop.start();
      await waitFor(() => calls.length >= 5);
      loop.stop();
      await loop.whenIdle();
      await new Promise((resolve) => setTimeout(resolve, 40));
      const runs = db.prepare("SELECT status, note FROM crawl_runs ORDER BY id ASC").all() as unknown as {
        status: string;
        note: string;
      }[];
      statuses = runs.map((r) => r.status);
      notes = runs.map((r) => r.note);
      listingCount = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
    } finally {
      db.close();
    }

    expect(calls.slice(0, 5)).toEqual([0, 1, 0, 1, 0]);
    expect(statuses.slice(0, 3)).toEqual(["error", "ok", "ok"]);
    expect(notes[0]).toContain("частичный обход");
    expect(logs.some((l) => l.includes("Следующая попытка"))).toBe(true);
    expect(listingCount).toBe(2);
  });

  it("fast-режим ускоряет опрос ленты, а wake сразу запускает проход и меняет интервал", async () => {
    vi.useFakeTimers();
    const db = openDb(":memory:");
    try {
      let fast = false;
      let calls = 0;
      const adapter = new OlxKzAdapter({
        apiUrl: "https://www.olx.kz/api/v1/offers/",
        limit: 1,
        fetchImpl: async () => {
          throw new Error("unused");
        }
      });
      adapter.fetchListings = async () => {
        calls++;
        return {
          offers: [],
          organicCount: 0,
          promotedCount: 0,
          skipped: { stale: 0, noPrice: 0, invalid: 0, inactive: 0, currency: 0 }
        } satisfies OlxFeedBatch;
      };

      const loop = createOlxLoop(db, adapter, 60_000, () => undefined, 0, {
        isFastMode: () => fast,
        fastPollMs: 5_000
      });
      loop.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);

      // Обычный интервал — 60 с.
      await vi.advanceTimersByTimeAsync(59_999);
      expect(calls).toBe(1);

      // Включили fast и разбудили цикл — проход сразу, дальше каждые 5 с.
      fast = true;
      loop.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(3);

      // Выключили fast и разбудили — следующий проход снова через 60 с.
      fast = false;
      loop.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(calls).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(5);

      loop.stop();
      await loop.whenIdle();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("демо-ядро: stopIngest останавливает поток, но API и база продолжают работать; startIngest возобновляет поток", async () => {
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: path.join(tmpDir, "lifecycle-demo.db"),
      port: 0,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      version: "0.6.0",
      channel: "personal",
      accessLevel: "free",
      log: () => undefined
    });
    instances.push(inst);
    expect(inst.channel).toBe("personal");
    expect(inst.access.level).toBe("free");
    expect(inst.access.version).toBe("0.6.0");
    expect(inst.isIngestRunning()).toBe(true);

    await inst.stopIngest();
    expect(inst.isIngestRunning()).toBe(false);
    await inst.stopIngest();
    expect(inst.isIngestRunning()).toBe(false);

    // HTTP-ядро и база живут отдельно от конвейера сбора.
    const health = await fetch(`${inst.url}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, mode: "demo" });

    const accessRes = await fetch(`${inst.url}/api/access`);
    expect(accessRes.status).toBe(200);
    const access = (await accessRes.json()) as AccessStateDTO;
    expect(access).toMatchObject({ level: "free", label: "FREE", channel: "personal", version: "0.6.0" });

    const diagRes = await fetch(`${inst.url}/api/diagnostics`);
    expect(diagRes.status).toBe(200);
    const diag = (await diagRes.json()) as DiagnosticsDTO;
    expect(diag).toMatchObject({ channel: "personal", version: "0.6.0" });
    expect(diag.access.level).toBe("free");
    expect(diag.checks.find((c) => c.id === "access")?.summary).toBe("FREE · ЛИЧНАЯ СБОРКА");
    expect(Number((inst.db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n)).toBeGreaterThan(0);

    inst.startIngest();
    expect(inst.isIngestRunning()).toBe(true);
    inst.startIngest();
    expect(inst.isIngestRunning()).toBe(true);
    await inst.stopIngest();
    expect(inst.isIngestRunning()).toBe(false);

    await inst.close();
    instances.pop();
    expect(inst.isIngestRunning()).toBe(false);
    await expect(fetch(`${inst.url}/api/health`)).rejects.toThrow();
    await inst.close();
  });

  it("OLX-ядро: stopIngest останавливает опрос без закрытия API, startIngest запускает его снова", async () => {
    let calls = 0;
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: path.join(tmpDir, "lifecycle-olx.db"),
      port: 0,
      host: "127.0.0.1",
      mode: "olx",
      olxPollMs: 60_000,
      fetchImpl: async () => {
        calls++;
        throw new Error("offline-test");
      },
      log: () => undefined
    });
    instances.push(inst);
    expect(inst.isIngestRunning()).toBe(true);
    await waitFor(() => calls >= 1);

    await inst.stopIngest();
    expect(inst.isIngestRunning()).toBe(false);
    const callsAfterStop = calls;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(callsAfterStop);

    const health = await fetch(`${inst.url}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, mode: "olx" });

    inst.startIngest();
    expect(inst.isIngestRunning()).toBe(true);
    await waitFor(() => calls > callsAfterStop);
    await inst.stopIngest();
    expect(inst.isIngestRunning()).toBe(false);

    inst.startIngest();
    expect(inst.isIngestRunning()).toBe(true);
    await inst.close();
    instances.pop();
    expect(inst.isIngestRunning()).toBe(false);
  });

  it("сбой запуска ingest закрывает ядро и освобождает порт", async () => {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        const chosen = typeof address === "object" && address ? address.port : 0;
        probe.close(() => resolve(chosen));
      });
    });
    const dbFile = path.join(tmpDir, "failed-ingest.db");
    await expect(
      startRadar({
        root: tmpDir,
        distDir: null,
        envFile: false,
        dbPath: dbFile,
        port,
        host: "127.0.0.1",
        mode: "demo",
        tickMs: 20,
        log: (message) => {
          if (message.includes("режим DEMO")) throw new Error("log-broken");
        }
      })
    ).rejects.toThrow("log-broken");

    // Порт и база освобождены: повторный запуск на том же порту и файле проходит.
    const inst = await startRadar({
      root: tmpDir,
      distDir: null,
      envFile: false,
      dbPath: dbFile,
      port,
      host: "127.0.0.1",
      mode: "demo",
      tickMs: 60_000,
      log: () => undefined
    });
    instances.push(inst);
    expect(inst.port).toBe(port);
    expect(inst.isIngestRunning()).toBe(true);
    const health = await fetch(`${inst.url}/api/health`);
    expect(health.status).toBe(200);
    await inst.close();
    instances.pop();
  });
});
