import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getMeta, insertListing, openDb, setMeta, type Db } from "../db";
import { TELEGRAM_META } from "../../shared/telegram";
import { ensureUserProfile } from "./profiles";
import { createWatchlist, getWatchlists } from "./queries";
import { registerTelegramCipher } from "./telegramConnection";
import { matchAndAlert, notifyPriceDrop } from "../domain/alerts";
import { parseQuery } from "../domain/normalize";
import { buildValuation } from "../domain/valuation";
import { seededRnd } from "../domain/demo";
import { inspectDatabase, seedDemo } from "../domain/seed";
import { activateSubscription } from "./subscriptions";
import {
  NOTIFICATION_LAST_DIGEST_META_KEY,
  NOTIFICATION_LIMITS,
  NOTIFICATION_SETTINGS_META_KEY
} from "../../shared/notifications";
import {
  createNotificationDispatcher,
  enqueueListingNotification,
  getNotificationSettings,
  getNotificationState,
  getNotificationStatus,
  patchNotificationSettings,
  sendTestNotification
} from "./notifications";

const NOW = 1_800_000_000_000;
const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"] as const;
let savedEnv: Record<string, string | undefined> = {};

function activatePaid(db: Db, userId?: string): void {
  activateSubscription(db, userId, 30, { now: NOW - 1000 });
}

function setTelegramEnv(): void {
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_CHAT_ID = "test-chat";
  delete process.env.TELEGRAM_ALLOW_DEMO;
}

function insertWatchlist(
  db: Db,
  opts: { query?: string; active?: boolean; notify?: boolean; minDiscountPct?: number | null } = {}
): number {
  const query = opts.query ?? "iphone 13 pro до 250к Алматы";
  const res = db
    .prepare(
      `INSERT INTO watchlists(query, parsed_json, active, notify, min_discount_pct, created_at, matches_total)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    )
    .run(
      query,
      JSON.stringify(parseQuery(query)),
      opts.active === false ? 0 : 1,
      opts.notify === false ? 0 : 1,
      opts.minDiscountPct ?? null,
      NOW
    );
  return Number(res.lastInsertRowid);
}

function insertLot(
  db: Db,
  opts: {
    id?: string;
    source?: "olx" | "demo";
    price?: number;
    title?: string;
    description?: string;
    city?: string;
    modelKey?: string;
    caughtAt?: number;
  } = {}
): string {
  const id = opts.id ?? "lot-1";
  const source = opts.source ?? "olx";
  const price = opts.price ?? 150_000;
  const title = opts.title ?? "iPhone 13 Pro 128GB";
  const description = opts.description ?? "Состояние хорошее, без дефектов";
  const city = opts.city ?? "Алматы";
  const valuation = buildValuation(
    {
      modelKey: opts.modelKey ?? "iphone-13-pro",
      storageGb: 128,
      price,
      city,
      condition: "good",
      title,
      description,
      hasPhoto: true,
      sellerNew: false,
      sellerRating: 4.8,
      sellerListings: 4,
      latencyMs: 5000
    },
    []
  );
  insertListing(db, {
    id,
    source,
    externalId: id,
    url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
    title,
    description,
    price,
    city,
    modelKey: opts.modelKey ?? "iphone-13-pro",
    modelName: "iPhone 13 Pro",
    brand: "Apple",
    storageGb: 128,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: 4.8,
    sellerListings: 4,
    sellerNew: false,
    hasPhoto: true,
    postedAt: (opts.caughtAt ?? NOW) - 3000,
    caughtAt: opts.caughtAt ?? NOW,
    latencyMs: 5000,
    valuation
  });
  return id;
}

function snapshot(id: string, overrides: Partial<Parameters<typeof enqueueListingNotification>[1]> = {}) {
  return {
    id,
    title: "iPhone 13 Pro 128GB",
    price: 150_000,
    city: "Алматы",
    discountPct: 25,
    verdict: "deal",
    score: 85,
    url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
    source: "olx",
    ...overrides
  };
}

it("ставит один общий лот в две личные очереди и доставляет в разные чаты по их настройкам", async () => {
  const db = openDb(":memory:");
  try {
    setMeta(db, TELEGRAM_META.provider, "personal");
    setMeta(db, TELEGRAM_META.token, "fixture");
    setMeta(db, TELEGRAM_META.owner, "101");
    setMeta(db, TELEGRAM_META.chat, "101");
    registerTelegramCipher(db, { encrypt: () => "fixture", decrypt: () => "0:faketesttoken" });
    ensureUserProfile(db, "202", { chatId: 202 }, NOW);
    activatePaid(db);
    activatePaid(db, "202");
    const owner = createWatchlist(db, "iphone 13 pro", NOW);
    const friend = createWatchlist(db, "iphone 13 pro", NOW, {}, "202");
    if (!owner.ok || !friend.ok) throw new Error("Не создались тестовые поиски");
    patchNotificationSettings(db, { mode: "digest", digestMinutes: 30 }, "202");
    const id = insertLot(db);
    const hits = matchAndAlert(db, {
      id, modelKey: "iphone-13-pro", modelName: "iPhone 13 Pro", storageGb: 128,
      title: "iPhone 13 Pro", description: "", price: 150_000, city: "Алматы", condition: "good"
    }, NOW, { queue: true });
    expect(hits).toEqual([owner.data.watchlist.id, friend.data.watchlist.id]);
    expect(db.prepare("SELECT user_id, dedupe_key, watchlist_ids FROM notifications ORDER BY id").all()).toEqual([
      { user_id: "default", dedupe_key: id, watchlist_ids: JSON.stringify([owner.data.watchlist.id]) },
      { user_id: "202", dedupe_key: `202:${id}`, watchlist_ids: JSON.stringify([friend.data.watchlist.id]) }
    ]);
    expect(getNotificationStatus(db, "olx", NOW).pending).toBe(1);
    expect(getNotificationStatus(db, "olx", NOW, undefined, "202").pending).toBe(1);

    const delivered = new Map<string, string>();
    const fetchImpl: typeof fetch = async (_request, init) => {
      const body = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
      delivered.set(String(body.chat_id), body.text);
      return Response.json({ ok: true });
    };
    const dispatcher = createNotificationDispatcher(db, { mode: "olx", now: () => NOW, fetchImpl });
    await dispatcher.pumpNow();
    dispatcher.stop();
    expect(delivered.size).toBe(2);
    expect(delivered.get("101")).toContain("iPhone 13 Pro");
    expect(delivered.get("101")).not.toContain("ДАЙДЖЕСТ");
    expect(delivered.get("202")).toContain("ДАЙДЖЕСТ");
    expect(getMeta(db, `${NOTIFICATION_LAST_DIGEST_META_KEY}:202`)).toBe(String(NOW));
    expect(getMeta(db, NOTIFICATION_LAST_DIGEST_META_KEY)).toBeNull();
    expect(getNotificationStatus(db, "olx", NOW).sent24h).toBe(1);
    expect(getNotificationStatus(db, "olx", NOW, undefined, "202").sent24h).toBe(1);

    expect(await sendTestNotification(db, "olx", NOW, undefined, fetchImpl, "202")).toEqual({ ok: true });
    expect(await sendTestNotification(db, "olx", NOW, undefined, fetchImpl)).toEqual({ ok: true });
    expect(await sendTestNotification(db, "olx", NOW, undefined, fetchImpl, "202")).toMatchObject({ status: 429 });
  } finally {
    db.close();
  }
});

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("миграция схемы уведомлений", () => {
  it("добавляет колонки правил поиска в старую базу и идемпотентна", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-migrate-"));
    const file = path.join(dir, "old.db");
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE watchlists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        query TEXT NOT NULL,
        parsed_json TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        matches_total INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total)
      VALUES ('iphone 13', '{"meaningful":true}', 1, 1, 0);
      CREATE TABLE notifications (
        id INTEGER PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, listing_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'alert', priority INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER,
        text TEXT NOT NULL, digest_line TEXT NOT NULL, error TEXT,
        watchlist_ids TEXT NOT NULL DEFAULT '[]', discount_pct REAL, source TEXT NOT NULL DEFAULT 'olx'
      );
      INSERT INTO notifications(dedupe_key, listing_id, next_attempt_at, created_at, text, digest_line)
      VALUES ('legacy-1', 'legacy-1', 2000, 2000, 'Старый сигнал', 'Старый сигнал');
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('telegram.owner_user_id', '101'), ('telegram.chat_id', '101');
      CREATE TABLE listings (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        price INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'KZT',
        city TEXT NOT NULL,
        district TEXT,
        category TEXT NOT NULL DEFAULT 'phones',
        model_key TEXT,
        model_name TEXT,
        brand TEXT,
        storage_gb INTEGER,
        ram_gb INTEGER,
        condition TEXT NOT NULL,
        color TEXT,
        seller_name TEXT NOT NULL,
        seller_rating REAL,
        seller_listings INTEGER NOT NULL DEFAULT 0,
        seller_new INTEGER NOT NULL DEFAULT 0,
        has_photo INTEGER NOT NULL DEFAULT 1,
        posted_at INTEGER NOT NULL,
        caught_at INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        market_estimate INTEGER,
        range_low INTEGER,
        range_high INTEGER,
        discount_pct REAL,
        score INTEGER,
        verdict TEXT,
        confidence TEXT,
        comps INTEGER,
        valuation_json TEXT NOT NULL,
        favorite INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'new',
        is_repost INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO listings(id, source, external_id, url, title, description, price, city, condition,
                           seller_name, posted_at, caught_at, latency_ms, verdict, valuation_json, created_at)
      VALUES ('legacy-1', 'olx', 'ext-1', 'https://www.olx.kz/d/obyavlenie/legacy.html', 'iPhone 13 128GB',
              'Старое объявление', 150000, 'Алматы', 'good', 'Продавец', 1000, 2000, 1000, 'fair', '{}', 2000);
    `);
    legacy.close();

    const db = openDb(file);
    const cols = (db.prepare("PRAGMA table_info(watchlists)").all() as unknown as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["notify", "min_discount_pct", "name", "user_id"]));
    const row = db.prepare("SELECT notify, min_discount_pct, name FROM watchlists").get() as {
      notify: number;
      min_discount_pct: number | null;
      name: string | null;
    };
    expect(row.notify).toBe(1);
    expect(row.min_discount_pct).toBeNull();
    expect(row.name).toBeNull();
    expect(getWatchlists(db, "101")).toHaveLength(1);
    expect(getWatchlists(db, "202")).toEqual([]);
    expect(getNotificationStatus(db, "olx", 2000, undefined, "101").pending).toBe(1);
    expect(getNotificationStatus(db, "olx", 2000, undefined, "202").pending).toBe(0);

    const listingCols = (db.prepare("PRAGMA table_info(listings)").all() as unknown as { name: string }[]).map(
      (c) => c.name
    );
    expect(listingCols).toEqual(
      expect.arrayContaining(["phone_processed_at", "refreshed_at", "discovery_latency_ms", "discovery_kind"])
    );
    const legacyListing = db
      .prepare(
        "SELECT id, source, external_id, caught_at, latency_ms, favorite, status, refreshed_at, discovery_latency_ms, discovery_kind FROM listings WHERE id = 'legacy-1'"
      )
      .get() as {
      id: string;
      source: string;
      external_id: string;
      caught_at: number;
      latency_ms: number;
      favorite: number;
      status: string;
      refreshed_at: number | null;
      discovery_latency_ms: number | null;
      discovery_kind: string | null;
    };
    expect(legacyListing).toEqual({
      id: "legacy-1",
      source: "olx",
      external_id: "ext-1",
      caught_at: 2000,
      latency_ms: 1000,
      favorite: 0,
      status: "new",
      refreshed_at: null,
      discovery_latency_ms: null,
      discovery_kind: null
    });
    const historyCols = (db.prepare("PRAGMA table_info(listing_price_history)").all() as unknown as { name: string }[]).map(
      (c) => c.name
    );
    expect(historyCols).toEqual(
      expect.arrayContaining(["id", "listing_id", "price", "old_price", "observed_at", "kind"])
    );
    const schemaObjs = db
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE name IN ('listing_price_history', 'idx_listing_price_history_listing', 'clear_deleted_listing_price_history')"
      )
      .all() as unknown as { type: string; name: string }[];
    expect(schemaObjs).toEqual(
      expect.arrayContaining([
        { type: "table", name: "listing_price_history" },
        { type: "index", name: "idx_listing_price_history_listing" },
        { type: "trigger", name: "clear_deleted_listing_price_history" }
      ])
    );
    // Старому лоту без истории создаётся начальный замер по текущей цене и caught_at.
    const historyRows = db
      .prepare("SELECT listing_id, price, old_price, observed_at, kind FROM listing_price_history")
      .all();
    expect(historyRows).toEqual([
      { listing_id: "legacy-1", price: 150000, old_price: null, observed_at: 2000, kind: "initial" }
    ]);

    // История увиденных лотов подхватывает legacy-запись, чтобы она не воскресла как новая
    const seen = db.prepare("SELECT external_id FROM olx_seen_offers").all() as unknown as { external_id: string }[];
    expect(seen.map((s) => s.external_id)).toContain("ext-1");
    const notifCols = (db.prepare("PRAGMA table_info(notifications)").all() as unknown as { name: string }[]).map(
      (c) => c.name
    );
    expect(notifCols).toEqual(
      expect.arrayContaining([
        "dedupe_key",
        "listing_id",
        "priority",
        "status",
        "attempts",
        "next_attempt_at",
        "sent_at",
        "watchlist_ids",
        "discount_pct",
        "user_id",
        "source"
      ])
    );
    db.close();

    // Повторное открытие не падает и сохраняет данные
    const again = openDb(file);
    expect(Number((again.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n)).toBe(1);
    expect(Number((again.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n)).toBe(1);
    // Повторная миграция не добавляет дублирующий начальный замер.
    expect(
      Number((again.prepare("SELECT COUNT(*) AS n FROM listing_price_history").get() as { n: number }).n)
    ).toBe(1);
    again.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("мигрирует старую скидку внутри рыночной полосы, не трогает лоты ниже полосы и идемпотентна", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-band-migrate-"));
    const file = path.join(dir, "old.db");
    const input = {
      modelKey: "iphone-13",
      storageGb: 128,
      price: 120000,
      city: "Алматы",
      condition: "good" as const,
      title: "iPhone 13 128GB",
      description: "Состояние хорошее, без дефектов",
      hasPhoto: true,
      sellerNew: false,
      sellerRating: 4.8,
      sellerListings: 4,
      latencyMs: 5000
    };
    const comps = [{ price: 200000, city: "Алматы", condition: "good" as const, storageGb: 128 }];
    const fresh = buildValuation(input, comps);
    expect(fresh.rangeLow).toBe(120000);
    expect(fresh.discountPct).toBe(0);
    expect(fresh.verdict).toBe("fair");
    const legacy = {
      ...fresh,
      discountPct: 25,
      discountAbs: 40000,
      verdict: "deal" as const,
      score: 77,
      risk: [
        ...fresh.risk,
        { code: "too_cheap" as const, label: "Скидка 25% — проверь историю продавца", severity: "low" as const }
      ],
      reasons: fresh.reasons.map((r) =>
        r.label === "Цена в пределах рыночного диапазона"
          ? { label: "Цена ниже рынка", value: "+25.0% · 40 000 ₸", tone: "good" as const }
          : r
      )
    };
    const below = buildValuation({ ...input, price: 100000 }, comps);
    expect(below.discountPct).toBeGreaterThan(0);
    expect(below.verdict).toBe("deal");

    const db = openDb(file);
    const baseRow = {
      source: "olx" as const,
      title: "iPhone 13 128GB",
      description: "Состояние хорошее, без дефектов",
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
      postedAt: NOW - 3000,
      caughtAt: NOW,
      latencyMs: 5000
    };
    insertListing(db, {
      ...baseRow,
      id: "legacy-band",
      externalId: "legacy-band",
      url: "https://www.olx.kz/d/obyavlenie/legacy-band.html",
      price: 120000,
      valuation: legacy
    });
    insertListing(db, {
      ...baseRow,
      id: "legacy-below",
      externalId: "legacy-below",
      url: "https://www.olx.kz/d/obyavlenie/legacy-below.html",
      price: 100000,
      valuation: below
    });
    expect(getMeta(db, "migration.band_discount_v1")).toBeNull();
    db.close();

    const reopened = openDb(file);
    expect(getMeta(reopened, "migration.band_discount_v1")).toBe("1");
    const bandRow = reopened
      .prepare("SELECT discount_pct, score, verdict, valuation_json FROM listings WHERE id = 'legacy-band'")
      .get() as { discount_pct: number; score: number; verdict: string; valuation_json: string };
    expect(bandRow.discount_pct).toBe(0);
    expect(bandRow.score).toBe(fresh.score);
    expect(bandRow.verdict).toBe("fair");
    const parsed = JSON.parse(bandRow.valuation_json) as typeof fresh;
    expect(parsed.discountPct).toBe(0);
    expect(parsed.discountAbs).toBe(0);
    expect(parsed.score).toBe(fresh.score);
    expect(parsed.verdict).toBe("fair");
    expect(parsed.risk.map((r) => r.code)).not.toContain("too_cheap");
    expect(parsed.reasons.find((r) => r.label === "Цена в пределах рыночного диапазона")?.value).toBe("0.0% · 0 ₸");

    const belowRow = reopened
      .prepare("SELECT discount_pct, verdict FROM listings WHERE id = 'legacy-below'")
      .get() as { discount_pct: number; verdict: string };
    expect(belowRow.discount_pct).toBe(below.discountPct);
    expect(belowRow.verdict).toBe(below.verdict);
    reopened.close();

    const again = openDb(file);
    const bandAgain = again
      .prepare("SELECT discount_pct, score, verdict FROM listings WHERE id = 'legacy-band'")
      .get() as { discount_pct: number; score: number; verdict: string };
    expect(bandAgain).toEqual({ discount_pct: 0, score: fresh.score, verdict: "fair" });
    again.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("не создаёт ключ миграции скидок в пустой базе", () => {
    const db = openDb(":memory:");
    expect(getMeta(db, "migration.band_discount_v1")).toBeNull();
    expect(inspectDatabase(db).kind).toBe("empty");
    db.close();
  });

  it("служебные ключи уведомлений не мешают считать пустую базу пустой, а seedDemo чистит очередь", () => {
    const db = openDb(":memory:");
    setTelegramEnv();
    activatePaid(db);
    insertWatchlist(db);
    insertLot(db, { id: "old-demo" });
    expect(enqueueListingNotification(db, snapshot("old-demo"), [1], NOW)).toBe(true);
    expect(getMeta(db, NOTIFICATION_SETTINGS_META_KEY)).toBeNull();
    patchNotificationSettings(db, { mode: "digest" });
    expect(getMeta(db, NOTIFICATION_SETTINGS_META_KEY)).toContain("digest");

    seedDemo(db, NOW, seededRnd(24), { allowDestroyLive: true });
    // Настройки пользователя пережили пересборку демо, очередь — нет
    expect(getNotificationSettings(db).mode).toBe("digest");
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(0);
    db.close();
  });
});

describe("настройки и статус уведомлений", () => {
  it("патч настроек сохраняется, валидация возвращает ошибки", () => {
    const db = openDb(":memory:");
    expect(getNotificationSettings(db)).toMatchObject({ enabled: true, mode: "instant", digestMinutes: 60 });
    const ok = patchNotificationSettings(db, {
      enabled: false,
      mode: "digest",
      digestMinutes: 30,
      quietHours: { enabled: true, start: "23:00", end: "07:00" },
      filter: "deals",
      minPrice: 100_000,
      maxPrice: 250_000,
      minDiscountPct: 12.5
    });
    expect(ok.ok).toBe(true);
    expect(getNotificationSettings(db)).toEqual({
      enabled: false,
      mode: "digest",
      digestMinutes: 30,
      quietHours: { enabled: true, start: "23:00", end: "07:00" },
      filter: "deals",
      minPrice: 100_000,
      maxPrice: 250_000,
      minDiscountPct: 12.5,
      city: null
    });
    const badRange = patchNotificationSettings(db, { minPrice: 300_000 });
    expect(badRange.ok).toBe(false);
    if (!badRange.ok) expect(badRange.error).toMatch(/Минимальная цена/);
    const bad = patchNotificationSettings(db, { digestMinutes: 5 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/digestMinutes/);
    expect(getNotificationSettings(db).digestMinutes).toBe(30);
    db.close();
  });

  it("статус учитывает настройку канала, тихие часы и счётчики", () => {
    const db = openDb(":memory:");
    setTelegramEnv();
    activatePaid(db);
    const status0 = getNotificationStatus(db, "olx", NOW);
    expect(status0).toMatchObject({
      configured: true,
      enabled: true,
      mode: "instant",
      quietNow: false,
      pending: 0,
      sent24h: 0,
      failed24h: 0,
      lastSentAt: null,
      nextAttemptAt: null,
      lastError: null
    });
    expect(getNotificationStatus(db, "demo", NOW)).toMatchObject({ configured: false, enabled: false });

    insertWatchlist(db);
    enqueueListingNotification(db, snapshot("n-1"), [1], NOW);
    expect(getNotificationStatus(db, "olx", NOW).pending).toBe(1);
    expect(getNotificationStatus(db, "olx", NOW).nextAttemptAt).toBe(NOW);

    patchNotificationSettings(db, { enabled: false, quietHours: { enabled: true, start: "23:00", end: "08:00" } });
    const night = new Date(2026, 0, 10, 23, 30).getTime();
    expect(getNotificationStatus(db, "olx", night)).toMatchObject({ configured: true, enabled: false, quietNow: true });

    const state = getNotificationState(db, "olx", night);
    expect(state.settings.enabled).toBe(false);
    expect(state.status.pending).toBe(1);
    db.close();
  });

  it("не показывает старые ошибки и failed-счётчик, когда локальный Telegram-канал не настроен", () => {
    const db = openDb(":memory:");
    db.prepare(
      "INSERT INTO notifications (dedupe_key, listing_id, status, next_attempt_at, created_at, text, digest_line, error) VALUES (?, ?, 'failed', ?, ?, ?, ?, ?)"
    ).run("stale-unauthorized", "lot-1", NOW, NOW, "text", "line", "Unauthorized");
    expect(getNotificationStatus(db, "olx", NOW)).toMatchObject({
      configured: false,
      failed24h: 0,
      lastError: null
    });
    // При настроенном канале та же запись очереди снова видна в статусе.
    setTelegramEnv();
    expect(getNotificationStatus(db, "olx", NOW)).toMatchObject({
      configured: true,
      failed24h: 1,
      lastError: "Unauthorized"
    });
    db.close();
  });
});

describe("постановка в очередь", () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(":memory:");
    activatePaid(db);
  });

  afterEach(() => {
    db.close();
  });

  it("без настроенного Telegram или при выключенном канале очередь не растёт", () => {
    insertWatchlist(db);
    expect(enqueueListingNotification(db, snapshot("a"), [1], NOW)).toBe(false);
    setTelegramEnv();
    patchNotificationSettings(db, { enabled: false });
    expect(enqueueListingNotification(db, snapshot("a"), [1], NOW)).toBe(false);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(0);
  });

  it("одно объявление — одна запись; повторный поиск дополняет watchlist_ids и повышает приоритет", () => {
    setTelegramEnv();
    const w1 = insertWatchlist(db, { query: "iphone 13 pro до 250к Алматы" });
    const w2 = insertWatchlist(db, { query: "iphone 13 pro 128gb Алматы" });
    expect(enqueueListingNotification(db, snapshot("lot-x", { discountPct: 12, score: 50, verdict: "fair" }), [w1], NOW)).toBe(
      true
    );
    // Второй поиск по тому же лоту: дубликата нет, список поисков объединён
    expect(enqueueListingNotification(db, snapshot("lot-x", { discountPct: 12, score: 50, verdict: "fair" }), [w2], NOW)).toBe(
      false
    );
    const rows = db.prepare("SELECT * FROM notifications").all() as unknown as {
      priority: number;
      status: string;
      watchlist_ids: string;
      discount_pct: number | null;
      source: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].watchlist_ids)).toEqual([w1, w2].sort((a, b) => a - b));
    expect(rows[0].priority).toBe(2);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].source).toBe("olx");
  });

  it("учитывает notify=false и пороги скидки поиска и глобальный; suspicious обходит порог", () => {
    setTelegramEnv();
    const silent = insertWatchlist(db, { notify: false });
    expect(enqueueListingNotification(db, snapshot("l1"), [silent], NOW)).toBe(false);

    const strict = insertWatchlist(db, { minDiscountPct: 20 });
    expect(enqueueListingNotification(db, snapshot("l2", { discountPct: 15 }), [strict], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("l3", { discountPct: 20 }), [strict], NOW)).toBe(true);
    expect(enqueueListingNotification(db, snapshot("l4", { discountPct: -30, verdict: "suspicious" }), [strict], NOW)).toBe(
      true
    );
    // Если один из поисков не проходит порог, в уведомлении остаётся только прошедший
    const normal = insertWatchlist(db, { minDiscountPct: 5 });
    const w2 = insertWatchlist(db, { minDiscountPct: null });
    expect(enqueueListingNotification(db, snapshot("l5", { discountPct: 7 }), [normal, w2], NOW)).toBe(true);
    const row = db.prepare("SELECT watchlist_ids FROM notifications WHERE listing_id = 'l5'").get() as {
      watchlist_ids: string;
    };
    expect(JSON.parse(row.watchlist_ids)).toEqual([normal, w2].sort((a, b) => a - b));

    patchNotificationSettings(db, { minDiscountPct: 50 });
    expect(enqueueListingNotification(db, snapshot("l6", { discountPct: 47, verdict: "deal" }), [w2], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("l7", { discountPct: null, verdict: "suspicious" }), [w2], NOW)).toBe(
      true
    );
  });

  it("учитывает фильтр «только выгодные» и диапазон цены объявления", () => {
    setTelegramEnv();
    const w = insertWatchlist(db);
    patchNotificationSettings(db, { filter: "deals", minPrice: 100_000, maxPrice: 200_000 });

    expect(enqueueListingNotification(db, snapshot("p-fair", { verdict: "fair", price: 150_000 }), [w], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("p-over", { verdict: "overpriced", price: 150_000 }), [w], NOW)).toBe(
      false
    );
    expect(enqueueListingNotification(db, snapshot("p-cheap", { verdict: "deal", price: 99_999 }), [w], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("p-exp", { verdict: "deal", price: 200_001 }), [w], NOW)).toBe(false);
    // Границы диапазона включительно
    expect(enqueueListingNotification(db, snapshot("p-min", { verdict: "deal", price: 100_000 }), [w], NOW)).toBe(true);
    expect(enqueueListingNotification(db, snapshot("p-max", { verdict: "deal", price: 200_000 }), [w], NOW)).toBe(true);
    expect(enqueueListingNotification(db, snapshot("p-risk", { verdict: "suspicious", price: 150_000 }), [w], NOW)).toBe(
      true
    );

    patchNotificationSettings(db, { filter: "all", minPrice: null, maxPrice: null });
    expect(enqueueListingNotification(db, snapshot("p-fair-2", { verdict: "fair", price: 1 }), [w], NOW)).toBe(true);
  });

  it("фильтрует уведомления по выбранному городу, понимает алиасы и сбрасывается в «все города»", () => {
    setTelegramEnv();
    const w = insertWatchlist(db);
    const applied = patchNotificationSettings(db, { city: "алма-ата" });
    expect(applied.ok).toBe(true);
    expect(getNotificationSettings(db).city).toBe("Алматы");

    expect(enqueueListingNotification(db, snapshot("city-astana", { city: "Астана" }), [w], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("city-unknown", { city: "Казахстан" }), [w], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("city-empty", { city: "" }), [w], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("city-almaty", { city: "Алматы" }), [w], NOW)).toBe(true);
    expect(enqueueListingNotification(db, snapshot("city-alias", { city: "Алма-Ата" }), [w], NOW)).toBe(true);

    patchNotificationSettings(db, { city: "Астана" });
    expect(getNotificationSettings(db).city).toBe("Астана");
    expect(enqueueListingNotification(db, snapshot("city-almaty-2", { city: "Алматы" }), [w], NOW)).toBe(false);
    expect(enqueueListingNotification(db, snapshot("city-astana-2", { city: "Астана" }), [w], NOW)).toBe(true);

    patchNotificationSettings(db, { city: null });
    expect(getNotificationSettings(db).city).toBeNull();
    expect(enqueueListingNotification(db, snapshot("city-any", { city: "Шымкент" }), [w], NOW)).toBe(true);
    expect(enqueueListingNotification(db, snapshot("city-any-empty", { city: "" }), [w], NOW)).toBe(true);

    const bad = patchNotificationSettings(db, { city: "Неизвестный" });
    expect(bad.ok).toBe(false);
    expect(getNotificationSettings(db).city).toBeNull();
  });

  it("город уведомлений у каждого пользователя свой", () => {
    setMeta(db, TELEGRAM_META.provider, "personal");
    setMeta(db, TELEGRAM_META.token, "fixture");
    setMeta(db, TELEGRAM_META.owner, "101");
    setMeta(db, TELEGRAM_META.chat, "101");
    registerTelegramCipher(db, { encrypt: () => "fixture", decrypt: () => "0:faketesttoken" });
    ensureUserProfile(db, "202", { chatId: 202 }, NOW);
    activatePaid(db, "202");
    const owner = createWatchlist(db, "iphone 13 pro", NOW);
    const friend = createWatchlist(db, "iphone 13 pro", NOW, {}, "202");
    if (!owner.ok || !friend.ok) throw new Error("Не создались тестовые поиски");
    patchNotificationSettings(db, { city: "Алматы" }, undefined, NOW);
    patchNotificationSettings(db, { city: "Астана" }, "202", NOW);

    expect(enqueueListingNotification(db, snapshot("u-city-almaty", { city: "Алматы" }), [owner.data.watchlist.id], NOW)).toBe(true);
    expect(
      enqueueListingNotification(db, snapshot("u-city-almaty", { city: "Алматы" }), [friend.data.watchlist.id], NOW, undefined, "202")
    ).toBe(false);
    expect(
      enqueueListingNotification(db, snapshot("u-city-astana", { city: "Астана" }), [owner.data.watchlist.id], NOW)
    ).toBe(false);
    expect(
      enqueueListingNotification(db, snapshot("u-city-astana", { city: "Астана" }), [friend.data.watchlist.id], NOW, undefined, "202")
    ).toBe(true);
  });

  it("matchAndAlert ставит в очередь только с queue: true; in-app алерты создаются всегда", () => {
    setTelegramEnv();
    const w = insertWatchlist(db, { query: "iphone 13 pro до 250к Алматы" });
    const lotId = insertLot(db, { id: "match-1", price: 150_000 });
    const listing = {
      id: lotId,
      modelKey: "iphone-13-pro",
      modelName: "iPhone 13 Pro",
      storageGb: 128,
      price: 150_000,
      city: "Алматы",
      title: "iPhone 13 Pro 128GB",
      description: "Состояние хорошее, без дефектов",
      condition: "good"
    };
    // Как при ретро-матчинге: без queue — алерт есть, уведомления нет
    expect(matchAndAlert(db, listing, NOW, { watchlistId: w })).toEqual([w]);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(0);

    const lot2 = insertLot(db, { id: "match-2", price: 160_000 });
    const hits = matchAndAlert(db, { ...listing, id: lot2, price: 160_000 }, NOW, { queue: true });
    expect(hits).toEqual([w]);
    const rows = db.prepare("SELECT * FROM notifications").all() as unknown as {
      listing_id: string;
      priority: number;
      watchlist_ids: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].listing_id).toBe("match-2");
    expect(JSON.parse(rows[0].watchlist_ids)).toEqual([w]);
    expect([1, 2, 3]).toContain(rows[0].priority);
    // Повторный ingest того же лота не плодит уведомления и алерты
    expect(matchAndAlert(db, { ...listing, id: lot2, price: 160_000 }, NOW + 1000, { queue: true })).toEqual([]);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(1);
  });
});

describe("снижение цены (price-drop)", () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(":memory:");
    activatePaid(db);
  });

  afterEach(() => {
    db.close();
  });

  function addAlert(watchlistId: number, listingId: string, createdAt: number = NOW): void {
    db.prepare("INSERT INTO alerts(watchlist_id, listing_id, created_at) VALUES (?, ?, ?)").run(
      watchlistId,
      listingId,
      createdAt
    );
  }

  it("ставит price_drop только при активном алерте, не дублирует одно изменение и шлёт разные снижения", () => {
    setTelegramEnv();
    const w = insertWatchlist(db);
    const lotId = insertLot(db, { id: "drop-1", price: 150_000 });
    const snapshotDrop = (price: number, extra: Partial<Parameters<typeof enqueueListingNotification>[1]> = {}) =>
      snapshot(lotId, { price, discountPct: 25, verdict: "deal", score: 85, ...extra });

    // Без алерта и без фактического снижения очередь не растёт.
    expect(notifyPriceDrop(db, snapshotDrop(150_000), 200_000, NOW + 1000)).toBe(0);
    addAlert(w, lotId);
    expect(notifyPriceDrop(db, snapshotDrop(150_000), 150_000, NOW + 1000)).toBe(0);
    expect(notifyPriceDrop(db, snapshotDrop(150_000), 140_000, NOW + 1000)).toBe(0);

    expect(notifyPriceDrop(db, snapshotDrop(150_000), 200_000, NOW + 1000)).toBe(1);
    const row = db
      .prepare("SELECT dedupe_key, listing_id, kind, status, watchlist_ids, discount_pct, source FROM notifications")
      .get() as unknown as {
      dedupe_key: string;
      listing_id: string;
      kind: string;
      status: string;
      watchlist_ids: string;
      discount_pct: number | null;
      source: string;
    };
    expect(row).toMatchObject({
      dedupe_key: `price_drop:${lotId}:${NOW + 1000}:200000:150000`,
      listing_id: lotId,
      kind: "price_drop",
      status: "pending",
      discount_pct: 25,
      source: "olx"
    });
    expect(JSON.parse(row.watchlist_ids)).toEqual([w]);

    // Повтор того же изменения не создаёт дубль, а следующее снижение — отдельное уведомление.
    expect(notifyPriceDrop(db, snapshotDrop(150_000), 200_000, NOW + 1000)).toBe(0);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(1);
    expect(notifyPriceDrop(db, snapshotDrop(140_000), 150_000, NOW + 2000)).toBe(1);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM notifications").get() as { n: number }).n)).toBe(2);

    // Неактивный поиск и несуществующий лот не получают уведомлений.
    db.prepare("UPDATE watchlists SET active = 0 WHERE id = ?").run(w);
    expect(notifyPriceDrop(db, snapshotDrop(130_000), 140_000, NOW + 3000)).toBe(0);
    // Алерт на другом лоте не даёт уведомления по этому лоту.
    const otherLot = insertLot(db, { id: "drop-other", price: 100_000 });
    db.prepare("UPDATE watchlists SET active = 1 WHERE id = ?").run(w);
    db.prepare("DELETE FROM alerts WHERE watchlist_id = ? AND listing_id = ?").run(w, lotId);
    addAlert(w, otherLot);
    expect(notifyPriceDrop(db, snapshotDrop(120_000), 130_000, NOW + 3000)).toBe(0);
  });

  it("учитывает настройки канала, фильтр, диапазон цены и пороги скидки", () => {
    setTelegramEnv();
    const w = insertWatchlist(db);
    const lotId = insertLot(db, { id: "drop-2", price: 150_000 });
    addAlert(w, lotId);
    let tick = NOW + 1;
    const tryDrop = (extra: Partial<Parameters<typeof enqueueListingNotification>[1]> = {}) =>
      notifyPriceDrop(
        db,
        snapshot(lotId, { price: 150_000, discountPct: 25, verdict: "deal", score: 85, ...extra }),
        300_000,
        tick++
      );

    patchNotificationSettings(db, { enabled: false });
    expect(tryDrop()).toBe(0);
    patchNotificationSettings(db, { enabled: true, filter: "deals", minPrice: 100_000, maxPrice: 200_000 });
    expect(tryDrop({ verdict: "fair" })).toBe(0);
    expect(tryDrop({ verdict: "overpriced" })).toBe(0);
    expect(tryDrop({ price: 99_999 })).toBe(0);
    expect(tryDrop({ price: 200_001 })).toBe(0);
    expect(tryDrop({ price: 100_000 })).toBe(1);
    expect(tryDrop({ price: 200_001 - 1 })).toBe(1);
    expect(tryDrop({ verdict: "suspicious", price: 150_000 })).toBe(1);

    patchNotificationSettings(db, { filter: "all", minPrice: null, maxPrice: null, minDiscountPct: 30 });
    expect(tryDrop({ discountPct: 20 })).toBe(0);
    expect(tryDrop({ discountPct: 30 })).toBe(1);
    // suspicious обходит порог скидки
    expect(tryDrop({ discountPct: -20, verdict: "suspicious" })).toBe(1);

    patchNotificationSettings(db, { minDiscountPct: null });
    db.prepare("UPDATE watchlists SET min_discount_pct = 40 WHERE id = ?").run(w);
    expect(tryDrop({ discountPct: 35 })).toBe(0);
    expect(tryDrop({ discountPct: 40 })).toBe(1);
    db.prepare("UPDATE watchlists SET notify = 0 WHERE id = ?").run(w);
    expect(tryDrop({ discountPct: 50 })).toBe(0);

    // Без настроенного Telegram очередь не растёт.
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    db.prepare("UPDATE watchlists SET notify = 1, min_discount_pct = NULL WHERE id = ?").run(w);
    expect(tryDrop({ discountPct: 50 })).toBe(0);
  });

  it("price-drop учитывает выбранный город и снова приходит после сброса на «все города»", () => {
    setTelegramEnv();
    const w = insertWatchlist(db);
    const lotId = insertLot(db, { id: "drop-city", price: 150_000 });
    addAlert(w, lotId);
    patchNotificationSettings(db, { city: "Алматы" });
    expect(notifyPriceDrop(db, snapshot(lotId, { city: "Астана", price: 150_000 }), 200_000, NOW + 1)).toBe(0);
    expect(notifyPriceDrop(db, snapshot(lotId, { city: "Алма-Ата", price: 150_000 }), 200_000, NOW + 2)).toBe(1);
    patchNotificationSettings(db, { city: null });
    expect(notifyPriceDrop(db, snapshot(lotId, { city: "Астана", price: 150_000 }), 200_000, NOW + 3)).toBe(1);
  });

  it("в персональном режиме уведомляет только пользователей с алертом на лот и своими настройками", () => {
    setMeta(db, TELEGRAM_META.provider, "personal");
    setMeta(db, TELEGRAM_META.token, "fixture");
    setMeta(db, TELEGRAM_META.owner, "101");
    setMeta(db, TELEGRAM_META.chat, "101");
    registerTelegramCipher(db, { encrypt: () => "fixture", decrypt: () => "0:faketesttoken" });
    ensureUserProfile(db, "202", { chatId: 202 }, NOW);
    ensureUserProfile(db, "303", { chatId: 303 }, NOW);
    activatePaid(db, "202");
    activatePaid(db, "303");
    const owner = createWatchlist(db, "iphone 13 pro до 250к Алматы", NOW);
    const friend = createWatchlist(db, "iphone 13 pro до 250к Алматы", NOW, {}, "202");
    const bystander = createWatchlist(db, "iphone 13 pro до 250к Алматы", NOW, {}, "303");
    if (!owner.ok || !friend.ok || !bystander.ok) throw new Error("Не создались тестовые поиски");
    const ownerW = owner.data.watchlist.id;
    const friendW = friend.data.watchlist.id;
    const lotId = insertLot(db, { id: "drop-3", price: 150_000 });
    addAlert(ownerW, lotId);
    addAlert(friendW, lotId);
    // У bystander есть поиск и Telegram, но нет алерта на этот лот.

    expect(notifyPriceDrop(db, snapshot(lotId, { price: 150_000, verdict: "deal", discountPct: 25 }), 200_000, NOW + 1000)).toBe(2);
    const rows = db
      .prepare("SELECT user_id, dedupe_key FROM notifications ORDER BY user_id")
      .all() as unknown as { user_id: string; dedupe_key: string }[];
    expect(rows).toEqual([
      { user_id: "202", dedupe_key: `202:price_drop:${lotId}:${NOW + 1000}:200000:150000` },
      { user_id: "default", dedupe_key: `price_drop:${lotId}:${NOW + 1000}:200000:150000` }
    ]);

    // У друга отключены уведомления — следующее снижение приходит только владельцу.
    patchNotificationSettings(db, { enabled: false }, "202");
    expect(notifyPriceDrop(db, snapshot(lotId, { price: 140_000, verdict: "deal", discountPct: 30 }), 150_000, NOW + 2000)).toBe(1);
    const after = db
      .prepare("SELECT user_id FROM notifications WHERE created_at = ?")
      .all(NOW + 2000) as unknown as { user_id: string }[];
    expect(after.map((r) => r.user_id)).toEqual(["default"]);
    db.prepare("DELETE FROM alerts WHERE watchlist_id = ?").run(ownerW);
    // У владельца больше нет алерта — и уведомлений тоже.
    expect(notifyPriceDrop(db, snapshot(lotId, { price: 130_000, verdict: "deal", discountPct: 35 }), 140_000, NOW + 3000)).toBe(0);
  });

  it("диспетчер доставляет price_drop каждому получателю с текстом снижения цены", async () => {
    setMeta(db, TELEGRAM_META.provider, "personal");
    setMeta(db, TELEGRAM_META.token, "fixture");
    setMeta(db, TELEGRAM_META.owner, "101");
    setMeta(db, TELEGRAM_META.chat, "101");
    registerTelegramCipher(db, { encrypt: () => "fixture", decrypt: () => "0:faketesttoken" });
    ensureUserProfile(db, "202", { chatId: 202 }, NOW);
    activatePaid(db, "202");
    const owner = createWatchlist(db, "iphone 13 pro", NOW);
    const friend = createWatchlist(db, "iphone 13 pro", NOW, {}, "202");
    if (!owner.ok || !friend.ok) throw new Error("Не создались тестовые поиски");
    const lotId = insertLot(db, { id: "drop-deliver", price: 150_000 });
    addAlert(owner.data.watchlist.id, lotId);
    addAlert(friend.data.watchlist.id, lotId);

    expect(notifyPriceDrop(
      db,
      snapshot(lotId, { title: "iPhone 13 Pro 128GB", price: 150_000, discountPct: 25, verdict: "deal" }),
      200_000,
      NOW + 1000
    )).toBe(2);

    const delivered: { chatId: string; text: string }[] = [];
    const fetchImpl: typeof fetch = async (_request, init) => {
      const body = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
      delivered.push({ chatId: String(body.chat_id), text: body.text });
      return Response.json({ ok: true });
    };
    const dispatcher = createNotificationDispatcher(db, { mode: "olx", now: () => NOW + 1000, fetchImpl });
    await dispatcher.pumpNow();
    dispatcher.stop();

    expect(delivered.map((d) => d.chatId).sort()).toEqual(["101", "202"]);
    for (const message of delivered) {
      expect(message.text).toContain("ЦЕНА СНИЖЕНА");
      expect(message.text).toContain("iPhone 13 Pro 128GB");
      expect(message.text).toContain("<s>200 000 ₸</s> → <b>150 000 ₸</b>");
      expect(message.text).toContain("−50 000 ₸");
      expect(message.text).toContain("(−25.0%)");
    }
    const kinds = db.prepare("SELECT kind, status FROM notifications ORDER BY id").all() as unknown as {
      kind: string;
      status: string;
    }[];
    expect(kinds).toEqual([{ kind: "price_drop", status: "sent" }, { kind: "price_drop", status: "sent" }]);
  });
});

describe("диспетчер очереди", () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(":memory:");
    setTelegramEnv();
    activatePaid(db);
  });

  afterEach(() => {
    db.close();
  });

  function addPending(
    id: string,
    priority: number,
    opts: {
      createdAt?: number;
      dueAt?: number;
      discount?: number;
      kind?: string;
      listingId?: string;
    } = {}
  ): void {
    db.prepare(
      `INSERT INTO notifications(dedupe_key, listing_id, kind, priority, status, attempts, next_attempt_at, created_at,
        sent_at, text, digest_line, error, watchlist_ids, discount_pct, source)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, NULL, ?, ?, NULL, '[1]', ?, 'olx')`
    ).run(
      id,
      opts.listingId ?? id,
      opts.kind ?? "alert",
      priority,
      opts.dueAt ?? NOW,
      opts.createdAt ?? NOW,
      `<b>${id}</b>`,
      id,
      opts.discount ?? null
    );
  }

  it("мгновенный режим: отправляет по приоритету, помечает sent и соблюдает лимит 3 за тик", async () => {
    addPending("low", 3, { createdAt: NOW - 4000 });
    addPending("high", 1, { createdAt: NOW - 3000 });
    addPending("mid", 2, { createdAt: NOW - 2000 });
    addPending("extra", 3, { createdAt: NOW - 1000 });
    const sent: string[] = [];
    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => NOW,
      send: async (html) => {
        sent.push(html);
        return { ok: true, retryable: false, status: 200, error: null, retryAfterMs: null };
      }
    });
    await dispatcher.pumpNow();
    expect(sent).toEqual(["<b>high</b>", "<b>mid</b>", "<b>low</b>"]);
    expect(getNotificationStatus(db, "olx", NOW)).toMatchObject({ pending: 1, sent24h: 3, lastSentAt: NOW });
    await dispatcher.pumpNow();
    expect(sent).toEqual(["<b>high</b>", "<b>mid</b>", "<b>low</b>", "<b>extra</b>"]);
    expect(getNotificationStatus(db, "olx", NOW)).toMatchObject({ pending: 0, sent24h: 4 });
    dispatcher.stop();
    dispatcher.stop();
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(4);
  });

  it("временная ошибка планирует повтор с задержкой, постоянная — сразу failed; после 5 попыток failed", async () => {
    addPending("retry", 1);
    let clock = NOW;
    const calls: number[] = [];
    let result = { ok: false, retryable: true, status: 500, error: "HTTP 500", retryAfterMs: null as number | null };
    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => clock,
      send: async () => {
        calls.push(clock);
        return result;
      }
    });
    await dispatcher.pumpNow();
    let row = db.prepare("SELECT * FROM notifications WHERE listing_id = 'retry'").get() as unknown as {
      status: string;
      attempts: number;
      next_attempt_at: number;
      error: string | null;
    };
    expect(row).toMatchObject({ status: "pending", attempts: 1, error: "HTTP 500" });
    expect(row.next_attempt_at).toBe(NOW + 60_000);
    // До наступления срока повтора не отправляем
    clock = NOW + 59_999;
    await dispatcher.pumpNow();
    expect(calls).toHaveLength(1);
    // Retry-After больше базовой задержки — ждём его
    clock = NOW + 60_000;
    result = { ok: false, retryable: true, status: 429, error: "Too Many Requests", retryAfterMs: 600_000 };
    await dispatcher.pumpNow();
    row = db.prepare("SELECT * FROM notifications WHERE listing_id = 'retry'").get() as unknown as typeof row;
    expect(row.next_attempt_at).toBe(clock + 600_000);
    expect(row.attempts).toBe(2);
    // Дальше без ожидания — до 5 попыток
    clock += 600_000;
    result = { ok: false, retryable: true, status: 502, error: "Bad Gateway", retryAfterMs: null };
    await dispatcher.pumpNow();
    clock = (db.prepare("SELECT next_attempt_at FROM notifications").get() as { next_attempt_at: number }).next_attempt_at;
    await dispatcher.pumpNow();
    clock = (db.prepare("SELECT next_attempt_at FROM notifications").get() as { next_attempt_at: number }).next_attempt_at;
    await dispatcher.pumpNow();
    row = db.prepare("SELECT * FROM notifications WHERE listing_id = 'retry'").get() as unknown as typeof row;
    expect(row.attempts).toBe(5);
    expect(row.status).toBe("failed");
    // failed больше не отправляется и не повторяется
    clock += 10_000_000;
    await dispatcher.pumpNow();
    expect(calls).toHaveLength(5);

    addPending("perm", 1);
    result = { ok: false, retryable: false, status: 400, error: "Bad Request: chat not found", retryAfterMs: null };
    await dispatcher.pumpNow();
    const perm = db.prepare("SELECT * FROM notifications WHERE listing_id = 'perm'").get() as unknown as {
      status: string;
      attempts: number;
      error: string | null;
    };
    expect(perm).toMatchObject({ status: "failed", attempts: 1, error: "Bad Request: chat not found" });
    expect(getNotificationStatus(db, "olx", clock).lastError).toBe("Bad Request: chat not found");
    dispatcher.stop();
  });

  it("тихие часы и выключенный канал задерживают отправку; после окончания — отправляет", async () => {
    let clock = new Date(2026, 0, 10, 23, 30).getTime();
    addPending("night", 1, { createdAt: clock - 1000, dueAt: clock - 1000 });
    patchNotificationSettings(db, { quietHours: { enabled: true, start: "23:00", end: "08:00" } });
    const sent: string[] = [];
    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => clock,
      send: async (html) => {
        sent.push(html);
        return { ok: true, retryable: false, status: 200, error: null, retryAfterMs: null };
      }
    });
    await dispatcher.pumpNow();
    expect(sent).toEqual([]);
    clock = new Date(2026, 0, 11, 8, 0).getTime();
    await dispatcher.pumpNow();
    expect(sent).toEqual(["<b>night</b>"]);

    addPending("off", 1, { createdAt: clock - 1000, dueAt: clock - 1000 });
    patchNotificationSettings(db, { enabled: false, quietHours: { enabled: false } });
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(1);
    expect(getNotificationStatus(db, "olx", clock).pending).toBe(1);
    dispatcher.stop();
  });

  it("дайджест: до 10 сигналов одним сообщением, интервал и очередь остатка", async () => {
    patchNotificationSettings(db, { mode: "digest", digestMinutes: 60 });
    for (let i = 0; i < 12; i++) addPending(`d-${String(i).padStart(2, "0")}`, i < 2 ? 1 : 2, { createdAt: NOW + i });
    let clock = NOW;
    const sent: string[] = [];
    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => clock,
      send: async (html) => {
        sent.push(html);
        return { ok: true, retryable: false, status: 200, error: null, retryAfterMs: null };
      }
    });
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("ДАЙДЖЕСТ");
    expect(sent[0]).toContain("10 сигналов");
    expect(sent[0]).toContain("• d-00");
    expect(sent[0]).toContain("• d-01");
    expect(sent[0]).toContain("• d-09");
    expect(sent[0]).not.toContain("• d-10");
    expect(sent[0]).toContain("Ещё в очереди: 2");
    expect(Number(getMeta(db, NOTIFICATION_LAST_DIGEST_META_KEY))).toBe(NOW);
    expect(getNotificationStatus(db, "olx", clock)).toMatchObject({ pending: 2, sent24h: 10 });

    // В пределах интервала второй дайджест не уходит
    clock = NOW + 59 * 60_000;
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(1);
    // Через час — остаток
    clock = NOW + 60 * 60_000;
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("2 сигнала");
    expect(sent[1]).not.toContain("Ещё в очереди");
    expect(getNotificationStatus(db, "olx", clock).pending).toBe(0);
    dispatcher.stop();
  });

  it("ретеншн: устаревшие pending → skipped, sent/failed/skipped чистятся по TTL", async () => {
    const day = 24 * 3600 * 1000;
    addPending("stale-pending", 1, { createdAt: NOW - NOTIFICATION_LIMITS.pendingTtlMs - 1, dueAt: NOW });
    db.prepare(
      `INSERT INTO notifications(dedupe_key, listing_id, priority, status, attempts, next_attempt_at, created_at, sent_at, text, digest_line, watchlist_ids, source)
       VALUES ('old-sent', 'old-sent', 1, 'sent', 1, ?, ?, ?, ?, 'x', '[]', 'olx')`
    ).run(NOW, NOW - 20 * day, NOW - 20 * day, "x");
    db.prepare(
      `INSERT INTO notifications(dedupe_key, listing_id, priority, status, attempts, next_attempt_at, created_at, text, digest_line, watchlist_ids, source)
       VALUES ('old-failed', 'old-failed', 1, 'failed', 5, ?, ?, 'x', 'x', '[]', 'olx')`
    ).run(NOW, NOW - 31 * day);
    db.prepare(
      `INSERT INTO notifications(dedupe_key, listing_id, priority, status, attempts, next_attempt_at, created_at, text, digest_line, watchlist_ids, source)
       VALUES ('old-skipped', 'old-skipped', 1, 'skipped', 0, ?, ?, 'x', 'x', '[]', 'olx')`
    ).run(NOW, NOW - 8 * day);
    // Свежая запись должна остаться
    addPending("fresh", 1, { createdAt: NOW - 1000 });

    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => NOW,
      send: async () => ({ ok: true, retryable: false, status: 200, error: null, retryAfterMs: null })
    });
    await dispatcher.pumpNow();
    const statuses = Object.fromEntries(
      (db.prepare("SELECT listing_id, status FROM notifications").all() as unknown as { listing_id: string; status: string }[]).map(
        (r) => [r.listing_id, r.status]
      )
    );
    expect(statuses).toEqual({ "stale-pending": "skipped", fresh: "sent" });
    dispatcher.stop();
  });

  it("ошибка отправки дайджеста не теряет сигналы и повторяется", async () => {
    patchNotificationSettings(db, { mode: "digest", digestMinutes: 15 });
    addPending("dg", 1);
    let clock = NOW;
    let fail = true;
    const sent: string[] = [];
    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => clock,
      send: async (html) => {
        if (fail) return { ok: false, retryable: true, status: 500, error: "HTTP 500", retryAfterMs: null };
        sent.push(html);
        return { ok: true, retryable: false, status: 200, error: null, retryAfterMs: null };
      }
    });
    await dispatcher.pumpNow();
    expect(Number(getMeta(db, NOTIFICATION_LAST_DIGEST_META_KEY) ?? "0")).toBe(0);
    expect(getNotificationStatus(db, "olx", clock)).toMatchObject({ pending: 1, failed24h: 0 });
    fail = false;
    clock = NOW + 60_000;
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("• dg");
    expect(getNotificationStatus(db, "olx", clock)).toMatchObject({ pending: 0, sent24h: 1 });
    dispatcher.stop();
  });

  it("добавляет кнопку «Пожаловаться» к мгновенным уведомлениям и пропускает слишком длинный id", async () => {
    const sent: { html: string; replyMarkup?: unknown }[] = [];
    const dispatcher = createNotificationDispatcher(db, {
      mode: "olx",
      now: () => NOW,
      send: async (html, opts) => {
        sent.push({ html, replyMarkup: opts.replyMarkup });
        return { ok: true, retryable: false, status: 200, error: null, retryAfterMs: null };
      }
    });
    addPending("lot-alert", 1, { createdAt: NOW - 3000 });
    addPending("lot-drop", 2, { createdAt: NOW - 2000, kind: "price_drop" });
    addPending("lot-long", 3, { createdAt: NOW - 1000, listingId: "x".repeat(60) });
    await dispatcher.pumpNow();
    expect(sent).toHaveLength(3);
    expect(sent[0].replyMarkup).toEqual({
      inline_keyboard: [[{ text: "🚩 Пожаловаться", callback_data: "rpt:lot-alert" }]]
    });
    expect(sent[1].replyMarkup).toEqual({
      inline_keyboard: [[{ text: "🚩 Пожаловаться", callback_data: "rpt:lot-drop" }]]
    });
    expect(sent[2].replyMarkup).toBeUndefined();
    const buttons = (sent[0].replyMarkup as { inline_keyboard: { callback_data: string }[][] })
      .inline_keyboard.flat();
    expect(Buffer.byteLength(buttons[0].callback_data, "utf8")).toBeLessThanOrEqual(64);
    dispatcher.stop();
  });

  it("передаёт reply_markup с кнопками жалоб в Telegram для дайджеста", async () => {
    patchNotificationSettings(db, { mode: "digest", digestMinutes: 60 });
    addPending("digest-a", 1, { createdAt: NOW - 2000, listingId: "lot-a" });
    addPending("digest-b", 2, { createdAt: NOW - 1000, kind: "price_drop", listingId: "lot-b" });
    const bodies: { text: string; reply_markup?: unknown }[] = [];
    const fetchImpl: typeof fetch = async (_request, init) => {
      const body = JSON.parse(String(init?.body)) as { text: string; reply_markup?: unknown };
      bodies.push(body);
      return Response.json({ ok: true });
    };
    const dispatcher = createNotificationDispatcher(db, { mode: "olx", now: () => NOW, fetchImpl });
    await dispatcher.pumpNow();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].text).toContain("ДАЙДЖЕСТ");
    expect(bodies[0].reply_markup).toEqual({
      inline_keyboard: [
        [{ text: "🚩 Пожаловаться #1", callback_data: "rpt:lot-a" }],
        [{ text: "🚩 Пожаловаться #2", callback_data: "rpt:lot-b" }]
      ]
    });
    dispatcher.stop();
  });

  it("fast-режим сокращает интервал тика, а wake пересчитывает его на лету", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      let fast = true;
      const sent: string[] = [];
      const dispatcher = createNotificationDispatcher(db, {
        mode: "olx",
        intervalMs: 30_000,
        fastIntervalMs: 1000,
        isFastMode: () => fast,
        now: () => Date.now(),
        send: async (html) => {
          sent.push(html);
          return { ok: true, retryable: false, status: 200, error: null, retryAfterMs: null };
        }
      });
      addPending("n1", 1, { createdAt: NOW, dueAt: NOW });
      dispatcher.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual(["<b>n1</b>"]);

      // В fast-режиме следующий тик через 1 с, а не через 30 с.
      addPending("n2", 1, { createdAt: NOW, dueAt: NOW });
      await vi.advanceTimersByTimeAsync(999);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual(["<b>n1</b>", "<b>n2</b>"]);

      // Выключили fast: wake сразу проверяет очередь и планирует медленный тик 30 с.
      fast = false;
      dispatcher.wake();
      await vi.advanceTimersByTimeAsync(0);
      addPending("n3", 1, { createdAt: NOW, dueAt: NOW });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual(["<b>n1</b>", "<b>n2</b>", "<b>n3</b>"]);

      dispatcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("тестовая отправка", () => {
  it("возвращает 409 без настроенного Telegram", async () => {
    const db = openDb(":memory:");
    activatePaid(db);
    const res = await sendTestNotification(db, "olx", NOW);
    expect(res).toMatchObject({ ok: false, status: 409 });
    db.close();
  });

  it("отправляет тестовое сообщение и держит паузу 30 секунд", async () => {
    setTelegramEnv();
    const calls: { url: string; body: { text: string; chat_id: string } }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );
    const db = openDb(":memory:");
    activatePaid(db);
    expect(await sendTestNotification(db, "olx", NOW)).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("https://api.telegram.org/bot");
    expect(calls[0].body.text).toContain("проверка связи");
    expect(calls[0].body.text).not.toContain("test-token");

    const again = await sendTestNotification(db, "olx", NOW + 10_000);
    expect(again).toMatchObject({ ok: false, status: 429 });
    expect(calls).toHaveLength(1);
    expect(await sendTestNotification(db, "olx", NOW + NOTIFICATION_LIMITS.testCooldownMs)).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    db.close();
  });

  it("ошибка Telegram возвращается как 502 с текстом без токена", async () => {
    setTelegramEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 }))
    );
    const db = openDb(":memory:");
    activatePaid(db);
    const res = await sendTestNotification(db, "olx", NOW);
    expect(res).toMatchObject({ ok: false, status: 502 });
    if (!res.ok) {
      expect(res.error).toContain("chat not found");
      expect(res.error).not.toContain("test-token");
    }
    db.close();
  });
});
