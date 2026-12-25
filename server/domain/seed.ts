import type { Db } from "../db";
import { getMeta, setMeta, withTransaction } from "../db";
import { NOTIFICATION_SETTINGS_META_KEY, NOTIFICATION_SETTINGS_UPDATED_META_KEY } from "../../shared/notifications";
import { matchAndAlert } from "./alerts";
import { generateDraft, materializeDraft, seededRnd, type DemoDraft, type Rnd } from "./demo";
import { parseQuery } from "./normalize";
import { CITIES, cityByName, modelByKey, type ConditionKey } from "./ontology";

export const SEED_WATCHLISTS: string[] = [
  "айфон 13 pro до 270к не битый",
  "pixel 8 8a до 190к",
  "redmi note 13 pro 256 до 110к",
  "samsung s23 ultra до 290к",
  "айфон 15 pro max 256 до 500к",
  "айфон 14 pro 128 до 330к",
  "samsung s24 ultra до 370к",
  "poco x6 pro 256 до 100к"
];

interface ShowcaseSpec {
  modelKey: string;
  storageGb: number;
  color: string;
  city: string;
  district: string | null;
  condition: ConditionKey;
  price: number;
  title: string;
  description: string;
  sellerName: string;
  sellerRating: number | null;
  sellerListings: number;
  sellerNew: boolean;
  hasPhoto: boolean;
  minutesAgo: number;
  latencyMs: number;
}

/**
 * Несколько «витринных» объявлений с фиксированными параметрами: гарантируют,
 * что на первом запуске в ленте и алертах есть наглядные примеры — выгодный лот,
 * лот под поиск, подозрительная приманка с предоплатой.
 */
const SHOWCASES: ShowcaseSpec[] = [
  {
    modelKey: "iphone-13-pro", storageGb: 128, color: "Graphite", city: "Алматы", district: "Бостандыкский",
    condition: "good", price: 205000,
    title: "Айфон 13 про 128 ГБ графит, срочно",
    description: "Продаю iPhone 13 Pro 128 ГБ, цвет графит. Состояние хорошее, всё работает, без дефектов. Аккумулятор 94%. Полный комплект: коробка, чек, кабель. Срочно, нужны деньги. Самовывоз: Алматы, Бостандыкский.",
    sellerName: "Нурлан", sellerRating: 4.9, sellerListings: 6, sellerNew: false, hasPhoto: true,
    minutesAgo: 6, latencyMs: 7300
  },
  {
    modelKey: "pixel-8a", storageGb: 128, color: "Obsidian", city: "Шымкент", district: "Аль-Фарабийский",
    condition: "like_new", price: 118000,
    title: "Google Pixel 8a 128GB Obsidian, полный комплект",
    description: "Продаю Google Pixel 8a 128 ГБ, цвет Obsidian. Состояние отличное, как новый, использовался пару месяцев. Аккумулятор 96%. Полный комплект: коробка, чек, кабель. Самовывоз: Шымкент, Аль-Фарабийский.",
    sellerName: "Алия", sellerRating: 4.7, sellerListings: 3, sellerNew: false, hasPhoto: true,
    minutesAgo: 19, latencyMs: 11200
  },
  {
    modelKey: "galaxy-s23-ultra", storageGb: 256, color: "Phantom Black", city: "Алматы", district: "Ауэзовский",
    condition: "good", price: 228000,
    title: "Samsung Galaxy S23 Ultra 256GB Phantom Black",
    description: "Состояние хорошее, всё работает, без дефектов. Аккумулятор 92%. Полный комплект: коробка и документы. Торг возможен при быстрой сделке. Самовывоз: Алматы, Ауэзовский.",
    sellerName: "Ержан", sellerRating: 4.6, sellerListings: 4, sellerNew: false, hasPhoto: true,
    minutesAgo: 47, latencyMs: 15800
  },
  {
    modelKey: "redmi-note-13-pro", storageGb: 256, color: "Midnight Black", city: "Шымкент", district: "Абайский",
    condition: "good", price: 69000,
    title: "Xiaomi Redmi Note 13 Pro 8/256GB Midnight Black",
    description: "Состояние хорошее, всё работает, без дефектов. Аккумулятор 93%. Есть чек и коробка. Самовывоз: Шымкент, Абайский.",
    sellerName: "Данияр", sellerRating: 4.8, sellerListings: 5, sellerNew: false, hasPhoto: true,
    minutesAgo: 83, latencyMs: 19400
  },
  {
    modelKey: "iphone-16-pro-max", storageGb: 256, color: "Black Titanium", city: "Алматы", district: "Алмалинский",
    condition: "good", price: 249000,
    title: "iPhone 16 Pro Max 256GB Black Titanium, срочно",
    description: "Продаю iPhone 16 Pro Max 256 ГБ. Срочно, только предоплата на карту, отправлю доставкой. Нужна предоплата 5000 тг, остальное при встрече. Залог обязателен. Фото с сайта, свои скину в мессенджер.",
    sellerName: "Асхат", sellerRating: null, sellerListings: 0, sellerNew: true, hasPhoto: false,
    minutesAgo: 124, latencyMs: 9200
  },
  {
    modelKey: "iphone-15-pro-max", storageGb: 256, color: "Natural Titanium", city: "Астана", district: "Есиль",
    condition: "like_new", price: 398000,
    title: "iPhone 15 Pro Max 256GB Natural Titanium",
    description: "Состояние идеальное, как новый, ни царапины. Аккумулятор 98%. Полный комплект: коробка, чек. Срочно, переезд. Самовывоз: Астана, Есиль.",
    sellerName: "Тимур", sellerRating: 4.9, sellerListings: 7, sellerNew: false, hasPhoto: true,
    minutesAgo: 163, latencyMs: 12600
  }
];

function showcaseToDraft(spec: ShowcaseSpec, rnd: Rnd): DemoDraft {
  const model = modelByKey.get(spec.modelKey);
  const city = cityByName.get(spec.city);
  if (!model || !city) throw new Error(`Витринное объявление ссылается на неизвестную модель или город: ${spec.modelKey}/${spec.city}`);
  return {
    model,
    storageGb: spec.storageGb,
    ramGb: null,
    color: spec.color,
    city,
    district: spec.district,
    condition: spec.condition,
    price: spec.price,
    title: spec.title,
    description: spec.description,
    sellerName: spec.sellerName,
    sellerRating: spec.sellerRating,
    sellerListings: spec.sellerListings,
    sellerNew: spec.sellerNew,
    hasPhoto: spec.hasPhoto,
    isRepost: false,
    externalId: `dm-${Math.floor(rnd() * 1e9).toString(36)}`
  };
}

export const STARTER_WATCHLISTS_META_KEY = "starter_watchlists_initialized";
/** Отметка назначения базы в meta: "demo" после seedDemo, "olx" при запуске боевого режима. */
export const DB_MODE_META_KEY = "db_mode";

export type DatabaseKind = "empty" | "demo" | "live" | "unclassified";

export interface DatabaseInspection {
  kind: DatabaseKind;
  marker: string | null;
  listings: number;
  demoListings: number;
  liveListings: number;
  watchlists: number;
  alerts: number;
  crawlRuns: number;
  liveCrawlRuns: number;
  metaRows: number;
}

/**
 * Определяет назначение базы по отметке в meta и фактическому содержимому.
 * Нужна, чтобы автоматически засевать только действительно пустую базу, а сброс
 * боевых или неклассифицированных данных требовать явного подтверждения.
 */
export function inspectDatabase(db: Db): DatabaseInspection {
  const listingCounts = db
    .prepare(
      `SELECT COUNT(*) AS listings,
              COALESCE(SUM(CASE WHEN source = 'demo' THEN 1 ELSE 0 END), 0) AS demo_listings,
              COALESCE(SUM(CASE WHEN source != 'demo' THEN 1 ELSE 0 END), 0) AS live_listings
       FROM listings`
    )
    .get() as { listings: number; demo_listings: number; live_listings: number };
  const watchlists = Number((db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n);
  const alerts = Number((db.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number }).n);
  const runCounts = db
    .prepare(
      `SELECT COUNT(*) AS crawl_runs,
              COALESCE(SUM(CASE WHEN source != 'demo' THEN 1 ELSE 0 END), 0) AS live_crawl_runs
       FROM crawl_runs`
    )
    .get() as { crawl_runs: number; live_crawl_runs: number };
  // Служебные ключи уведомлений не должны превращать пустую базу в «неклассифицированную»
  // и мешать автозасеву демо.
  const metaRows = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key NOT LIKE 'notifications%'").get() as { n: number }).n
  );
  const marker = getMeta(db, DB_MODE_META_KEY);

  const listings = Number(listingCounts.listings);
  const demoListings = Number(listingCounts.demo_listings);
  const liveListings = Number(listingCounts.live_listings);
  const crawlRuns = Number(runCounts.crawl_runs);
  const liveCrawlRuns = Number(runCounts.live_crawl_runs);

  let kind: DatabaseKind;
  if (marker === "demo") {
    kind = liveListings > 0 || liveCrawlRuns > 0 ? "live" : "demo";
  } else if (marker === "olx") {
    kind = "live";
  } else if (marker != null) {
    kind = "unclassified";
  } else if (listings === 0 && watchlists === 0 && alerts === 0 && crawlRuns === 0 && metaRows === 0) {
    kind = "empty";
  } else if (liveListings > 0) {
    kind = "live";
  } else if (listings > 0 && liveCrawlRuns === 0) {
    // Демо-база прежней версии без отметки в meta: только синтетические объявления и обходы
    kind = "demo";
  } else {
    kind = "unclassified";
  }

  return {
    kind,
    marker,
    listings,
    demoListings,
    liveListings,
    watchlists,
    alerts,
    crawlRuns,
    liveCrawlRuns,
    metaRows
  };
}

export class DemoWriteBlockedError extends Error {
  readonly kind: DatabaseKind;
  readonly marker: string | null;

  constructor(message: string, kind: DatabaseKind, marker: string | null) {
    super(message);
    this.name = "DemoWriteBlockedError";
    this.kind = kind;
    this.marker = marker;
  }
}

export function demoWriteBlockMessage(info: DatabaseInspection): string {
  if (info.kind === "live") {
    return (
      `база занята боевым режимом (отметка: ${info.marker ?? "нет"}, боевые объявления: ${info.liveListings}, ` +
      `боевые записи журнала: ${info.liveCrawlRuns})`
    );
  }
  return (
    `база не классифицирована как демо (отметка: ${info.marker ?? "нет"}, поиски: ${info.watchlists}, ` +
    `объявления: ${info.listings}, записи журнала: ${info.crawlRuns})`
  );
}

/**
 * Проверяет, что синтетическая запись разрешена для этой базы, и закрепляет
 * пустую/старую демо-базу отметкой demo. Должна вызываться внутри транзакции
 * (withTransaction), чтобы проверка и запись были атомарными.
 */
export function assertDemoWritable(db: Db): void {
  const info = inspectDatabase(db);
  if (info.kind !== "empty" && info.kind !== "demo") {
    throw new DemoWriteBlockedError(`Демо-запись запрещена: ${demoWriteBlockMessage(info)}`, info.kind, info.marker);
  }
  if (info.marker !== "demo") setMeta(db, DB_MODE_META_KEY, "demo");
}

function seedResetBlockMessage(info: DatabaseInspection): string | null {
  if (info.kind === "empty" || info.kind === "demo") return null;
  const forceHint = "для намеренного сброса укажите --force.";
  if (info.kind === "live") {
    if (info.liveListings > 0) {
      return (
        `В базе есть боевые объявления (${info.liveListings}) — пересборка демо-данных остановлена, чтобы не потерять их. ` +
        `Для демо-режима используется отдельная база data/sweep-demo.db; ${forceHint}`
      );
    }
    return (
      `В базе есть боевые данные (боевые объявления: 0, записи журнала OLX: ${info.liveCrawlRuns}, поиски: ${info.watchlists}) — ` +
      `пересборка демо-данных остановлена, чтобы не потерять их. ` +
      `Для демо-режима используется отдельная база data/sweep-demo.db; ${forceHint}`
    );
  }
  return (
    `В базе есть пользовательские данные без отметки демо-режима (поиски: ${info.watchlists}, записи журнала: ${info.crawlRuns}, ` +
    `объявления: ${info.listings}) — пересборка демо-данных остановлена, чтобы не потерять их. ` +
    `Для чистой демо-базы укажите отдельный путь (SWEEP_DEMO_DB); ${forceHint}`
  );
}

/**
 * Добавляет стартовые поиски один раз за жизнь базы (флаг в meta).
 * Если пользователь удалил все поиски, после перезапуска они не возвращаются.
 * Используется в боевом режиме OLX, где нет демо-объявлений, но нужны готовые поиски.
 */
export function seedStarterWatchlists(db: Db, now: number = Date.now()): number {
  return withTransaction(db, () => {
    if (getMeta(db, STARTER_WATCHLISTS_META_KEY) === "1") return 0;
    const existing = Number(db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE user_id = 'default'").get()?.n);
    if (existing > 0) {
      setMeta(db, STARTER_WATCHLISTS_META_KEY, "1");
      return 0;
    }
    const stmt = db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total, updated_at) VALUES (?, ?, 1, ?, 0, ?)");
    for (const q of SEED_WATCHLISTS) {
      stmt.run(q, JSON.stringify(parseQuery(q)), now, now);
    }
    setMeta(db, STARTER_WATCHLISTS_META_KEY, "1");
    return SEED_WATCHLISTS.length;
  });
}

export interface SeedResult {
  listings: number;
  watchlists: number;
  alerts: number;
}

export interface SeedDemoOptions {
  /** Разрешить полную пересборку боевой или неклассифицированной непустой базы (по умолчанию запрещено). */
  allowDestroyLive?: boolean;
}

/**
 * Полная пересборка демо-базы: объявления за 44 часа, поиски, алерты, журнал краулера.
 * Проверка допустимости сброса и сам сброс выполняются в одной транзакции BEGIN IMMEDIATE.
 * Автоматически пересобираются только пустая и уже демо-база; боевая или неклассифицированная
 * непустая база требует allowDestroyLive (CLI --force).
 */
export function seedDemo(
  db: Db,
  now: number = Date.now(),
  rnd: Rnd = seededRnd(),
  opts: SeedDemoOptions = {}
): SeedResult {
  return withTransaction(db, () => {
    const info = inspectDatabase(db);
    const blocked = seedResetBlockMessage(info);
    if (blocked && !opts.allowDestroyLive) throw new Error(blocked);
    // Настройки уведомлений — пользовательские, их не сбрасываем вместе с демо-данными.
    db.exec(
      "DELETE FROM notifications; DELETE FROM alerts; DELETE FROM watchlists; DELETE FROM watchlist_tombstones; " +
        "DELETE FROM device_link_requests; DELETE FROM user_listing_states; DELETE FROM listings; DELETE FROM crawl_runs;"
    );
    db.prepare(
      "DELETE FROM meta WHERE key NOT IN (?, ?) AND key NOT GLOB ? AND key NOT GLOB ?"
    ).run(
      NOTIFICATION_SETTINGS_META_KEY,
      NOTIFICATION_SETTINGS_UPDATED_META_KEY,
      `${NOTIFICATION_SETTINGS_META_KEY}:*`,
      `${NOTIFICATION_SETTINGS_UPDATED_META_KEY}:*`
    );

  // 1. Расписание появления случайных объявлений
    const caughtTimes: number[] = [];
    for (let i = 0; i < 11; i++) caughtTimes.push(now - Math.floor(rnd() * 30 * 60 * 1000)); // последние 30 минут
    for (let i = 0; i < 57; i++) caughtTimes.push(now - Math.floor(rnd() * 24 * 3600 * 1000));
    for (let i = 0; i < 106; i++) caughtTimes.push(now - 24 * 3600 * 1000 - Math.floor(rnd() * 20 * 3600 * 1000));
    caughtTimes.sort((a, b) => a - b);

    for (const caughtAt of caughtTimes) {
      const draft = generateDraft(rnd);
      // Латентность с правым хвостом: медиана ~20 с, p95 ~48 с
      const latencyMs = Math.round(5500 + Math.pow(rnd(), 1.7) * 50000);
      materializeDraft(db, draft, { caughtAt, latencyMs, source: "demo" });
    }

    // 2. Витринные объявления
    for (const spec of SHOWCASES) {
      const caughtAt = now - spec.minutesAgo * 60 * 1000;
      materializeDraft(db, showcaseToDraft(spec, rnd), { caughtAt, latencyMs: spec.latencyMs, source: "demo" });
    }
    const totalListings = caughtTimes.length + SHOWCASES.length;

    // 3. Поиски
    for (const q of SEED_WATCHLISTS) {
      const parsed = parseQuery(q);
      const createdAt = now - 46 * 3600 * 1000;
      db.prepare(
        "INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total, updated_at) VALUES (?, ?, 1, ?, 0, ?)"
      ).run(q, JSON.stringify(parsed), createdAt, createdAt);
    }
    const watchlists = Number((db.prepare("SELECT COUNT(*) AS n FROM watchlists").get() as { n: number }).n);

    // 4. Ретро-матчинг за последние 24 часа
    const recent = db.prepare("SELECT * FROM listings WHERE caught_at >= ? ORDER BY caught_at ASC").all(now - 24 * 3600 * 1000) as unknown as {
      id: string; model_key: string | null; model_name: string | null; storage_gb: number | null; price: number;
      city: string; title: string; description: string; condition: string; caught_at: number;
    }[];
    for (const l of recent) {
      matchAndAlert(db, {
        id: l.id, modelKey: l.model_key, modelName: l.model_name, storageGb: l.storage_gb,
        price: l.price, city: l.city, title: l.title, description: l.description, condition: l.condition
      }, l.caught_at);
    }
    const alerts = Number((db.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number }).n);

    // 5. Немного избранного и статусов среди выгодных — чтобы CRM выглядела живой
    const dealRows = db.prepare("SELECT id FROM listings WHERE verdict = 'deal' ORDER BY caught_at DESC LIMIT 24").all() as unknown as { id: string }[];
    const favCount = Math.min(5, dealRows.length);
    const favPicked = new Set<number>();
    for (let i = 0; i < favCount; i++) {
      const pickIdx = Math.floor(rnd() * dealRows.length);
      if (favPicked.has(pickIdx)) continue;
      favPicked.add(pickIdx);
      db.prepare("UPDATE listings SET favorite = 1, state_updated_at = ? WHERE id = ?").run(now, dealRows[pickIdx].id);
    }
    const statuses = ["contacted", "bought", "contacted", "declined"];
    dealRows.forEach((row, i) => {
      if (i >= 4 && i % 2 === 0) {
        db.prepare("UPDATE listings SET status = ?, state_updated_at = ? WHERE id = ?")
          .run(statuses[(i / 2 - 2) % statuses.length], now, row.id);
      }
    });

    // 6. История обходов краулера (последние 3 часа, шаг 5 минут)
    const insertRun = db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    for (let minutesAgo = 180; minutesAgo >= 4; minutesAgo -= 5) {
      const city = CITIES[Math.floor(rnd() * CITIES.length)];
      const started = now - minutesAgo * 60 * 1000;
      const isBlocked = rnd() < 0.02;
      insertRun.run(
        "demo", city.name, started, Math.round(900 + rnd() * 1800), isBlocked ? 0 : Math.round(14 + rnd() * 30),
        Math.round(rnd() * 2), isBlocked ? "blocked" : "ok",
        isBlocked ? "HTTP 403 от источника — пауза и повтор позже" : "инкрементальный обход по новым"
      );
    }
    setMeta(db, "last_sweep_at", String(now));
    setMeta(db, "seeded_at", String(now));
    setMeta(db, STARTER_WATCHLISTS_META_KEY, "1");
    setMeta(db, DB_MODE_META_KEY, "demo");

    return { listings: totalListings, watchlists, alerts };
  });
}
