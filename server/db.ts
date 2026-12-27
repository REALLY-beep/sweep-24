import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { PriceHistoryKind } from "../shared/types";
import { normalizeValuationInBand, type Valuation } from "./domain/valuation";

export type Db = DatabaseSync;

export const NO_PERSONAL_LISTING_MARKS = `NOT EXISTS (
  SELECT 1 FROM user_listing_states s WHERE s.listing_id = listings.id AND (s.favorite = 1 OR s.status != 'new')
)`;

const LISTING_REPORTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS listing_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT 'default',
  reason TEXT NOT NULL CHECK (reason IN ('scam', 'spam', 'irrelevant', 'duplicate', 'other')),
  comment TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  reviewed_by TEXT,
  UNIQUE(listing_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_listing_reports_status_created ON listing_reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_listing_reports_listing ON listing_reports(listing_id);
CREATE INDEX IF NOT EXISTS idx_listing_reports_user ON listing_reports(user_id, created_at DESC);
`;

const PAYMENTS_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  telegram_user_id TEXT,
  provider TEXT NOT NULL CHECK (provider IN ('stars', 'kaspi', 'usdt', 'admin')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  amount NUMERIC NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('XTR', 'KZT', 'USDT')),
  days INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  invoice_payload TEXT,
  telegram_payment_charge_id TEXT,
  provider_payment_charge_id TEXT,
  operation_id TEXT,
  receipt_url TEXT,
  receipt_kind TEXT,
  raw_text TEXT,
  file_id TEXT,
  file_name TEXT,
  mime_type TEXT,
  fingerprint TEXT,
  public_page_status TEXT,
  risk_flags TEXT NOT NULL DEFAULT '[]',
  receipt_date INTEGER,
  note TEXT,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  paid_at INTEGER
);`;

const PAYMENTS_INDEXES_SCHEMA = `
CREATE INDEX IF NOT EXISTS idx_payments_user_created ON payments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_status_created ON payments(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_provider_status ON payments(provider, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_invoice_payload
  ON payments(invoice_payload) WHERE invoice_payload IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_stars_charge
  ON payments(telegram_payment_charge_id) WHERE telegram_payment_charge_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_active_operation
  ON payments(operation_id) WHERE operation_id IS NOT NULL AND status IN ('pending', 'approved');
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_active_fingerprint
  ON payments(fingerprint) WHERE fingerprint IS NOT NULL AND status IN ('pending', 'approved');
`;

const PAYMENT_COPY_COLUMNS = [
  "id",
  "user_id",
  "telegram_user_id",
  "provider",
  "status",
  "amount",
  "currency",
  "days",
  "created_at",
  "updated_at",
  "invoice_payload",
  "telegram_payment_charge_id",
  "provider_payment_charge_id",
  "operation_id",
  "receipt_url",
  "receipt_kind",
  "raw_text",
  "file_id",
  "file_name",
  "mime_type",
  "fingerprint",
  "public_page_status",
  "risk_flags",
  "receipt_date",
  "note",
  "reviewed_by",
  "reviewed_at",
  "paid_at"
] as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS listings (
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
  refreshed_at INTEGER,
  discovery_latency_ms INTEGER,
  discovery_kind TEXT,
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
  created_at INTEGER NOT NULL,
  phone_processed_at INTEGER,
  state_updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_listings_caught ON listings(caught_at DESC);
CREATE INDEX IF NOT EXISTS idx_listings_source_caught ON listings(source, caught_at DESC);
CREATE INDEX IF NOT EXISTS idx_listings_model ON listings(model_key);
CREATE INDEX IF NOT EXISTS idx_listings_model_source_caught ON listings(model_key, source, caught_at DESC);
CREATE INDEX IF NOT EXISTS idx_listings_city ON listings(city);
CREATE INDEX IF NOT EXISTS idx_listings_verdict ON listings(verdict);
CREATE INDEX IF NOT EXISTS idx_listings_price ON listings(price);
CREATE UNIQUE INDEX IF NOT EXISTS idx_listings_source_external ON listings(source, external_id);

CREATE TABLE IF NOT EXISTS watchlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'default',
  query TEXT NOT NULL,
  name TEXT,
  parsed_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  notify INTEGER NOT NULL DEFAULT 1,
  min_discount_pct REAL,
  created_at INTEGER NOT NULL,
  matches_total INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS watchlist_tombstones (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  query TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_watchlist_tombstones_user_updated
  ON watchlist_tombstones(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  telegram_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_sync_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_devices_user_created ON devices(telegram_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS device_link_requests (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  poll_hash TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  telegram_user_id TEXT,
  chat_id TEXT,
  username TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_link_requests_expires ON device_link_requests(expires_at);

CREATE TABLE IF NOT EXISTS device_pair_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  telegram_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_pair_codes_user ON device_pair_codes(telegram_user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_device_pair_codes_expires ON device_pair_codes(expires_at);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  watchlist_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  channel TEXT NOT NULL DEFAULT 'in_app',
  UNIQUE(listing_id, watchlist_id)
);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_watchlist_created ON alerts(watchlist_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'default',
  dedupe_key TEXT NOT NULL UNIQUE,
  listing_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'alert',
  priority INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  text TEXT NOT NULL,
  digest_line TEXT NOT NULL,
  error TEXT,
  watchlist_ids TEXT NOT NULL DEFAULT '[]',
  discount_pct REAL,
  source TEXT NOT NULL DEFAULT 'olx'
);
CREATE INDEX IF NOT EXISTS idx_notifications_due ON notifications(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  username TEXT,
  first_name TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_listing_states (
  user_id TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  favorite INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, listing_id)
);
CREATE INDEX IF NOT EXISTS idx_user_listing_states_user_fav ON user_listing_states(user_id, favorite);
CREATE INDEX IF NOT EXISTS idx_user_listing_states_listing ON user_listing_states(listing_id);
CREATE TRIGGER IF NOT EXISTS clear_deleted_listing_states AFTER DELETE ON listings
BEGIN
  DELETE FROM user_listing_states WHERE listing_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS listing_price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL,
  price INTEGER NOT NULL,
  old_price INTEGER,
  observed_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('initial', 'drop', 'rise'))
);
CREATE INDEX IF NOT EXISTS idx_listing_price_history_listing
  ON listing_price_history(listing_id, observed_at DESC, id DESC);
CREATE TRIGGER IF NOT EXISTS clear_deleted_listing_price_history AFTER DELETE ON listings
BEGIN
  DELETE FROM listing_price_history WHERE listing_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS crawl_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  city TEXT,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  fetched INTEGER NOT NULL,
  inserted INTEGER NOT NULL,
  status TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_started ON crawl_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_source_started ON crawl_runs(source, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_source_status ON crawl_runs(source, status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_crawl_runs_city_started ON crawl_runs(city, started_at DESC);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS olx_seen_offers (
  external_id TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  user_id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_payment_id INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_expires ON subscriptions(expires_at);

${PAYMENTS_TABLE_SCHEMA}
${PAYMENTS_INDEXES_SCHEMA}

CREATE TABLE IF NOT EXISTS subscription_reminders (
  user_id TEXT NOT NULL,
  period_end INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, period_end)
);
CREATE INDEX IF NOT EXISTS idx_subscription_reminders_sent ON subscription_reminders(sent_at DESC);

CREATE TABLE IF NOT EXISTS user_bans (
  user_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  banned_at INTEGER NOT NULL,
  banned_by TEXT
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit(created_at DESC);

${LISTING_REPORTS_SCHEMA}
`;

const BAND_DISCOUNT_MIGRATION_KEY = "migration.band_discount_v1";

/**
 * Одноразовая миграция оценок, посчитанных до 1.0.3: у лотов внутри
 * рыночного диапазона скидка больше не начисляется (0% / 0 ₸, «по рынку»).
 */
function migrateBandDiscounts(db: Db): void {
  const done = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(BAND_DISCOUNT_MIGRATION_KEY) as { value: string } | undefined;
  if (done?.value === "1") return;
  const rows = db
    .prepare(
      `SELECT id, price, latency_ms, condition, valuation_json
       FROM listings
       WHERE market_estimate IS NOT NULL
         AND range_low IS NOT NULL
         AND range_high IS NOT NULL
         AND price >= range_low
         AND price <= range_high
         AND discount_pct IS NOT NULL
         AND discount_pct != 0`
    )
    .all() as unknown as { id: string; price: number; latency_ms: number; condition: string; valuation_json: string }[];
  // Пустой/чистой базе не оставляем meta-ключ: иначе inspectDatabase примет её
  // за неклассифицированную и seedDemo откажется её заполнять. Новые лоты и так
  // считаются по новому правилу, поэтому отмечать нечего.
  if (rows.length === 0) return;
  const update = db.prepare(
    "UPDATE listings SET discount_pct = ?, score = ?, verdict = ?, valuation_json = ? WHERE id = ?"
  );
  withTransaction(db, () => {
    for (const row of rows) {
      let valuation: Valuation;
      try {
        valuation = JSON.parse(row.valuation_json) as Valuation;
      } catch {
        continue;
      }
      const next = normalizeValuationInBand(valuation, {
        price: row.price,
        latencyMs: row.latency_ms,
        condition: row.condition
      });
      if (!next) continue;
      update.run(next.discountPct, next.score, next.verdict, JSON.stringify(next), row.id);
    }
    db.prepare(
      "INSERT INTO meta(key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(BAND_DISCOUNT_MIGRATION_KEY);
  });
}

/**
 * Пересобирает `payments` из старой схемы (CHECK без `usdt`/`USDT`, целочисленный
 * `amount`) с сохранением строк и индексов. Срабатывает только пока в SQL таблицы
 * нет новых значений; meta-ключ не создаётся, поэтому пустая/новая база остаётся чистой.
 */
function migratePaymentsSchema(db: Db): void {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payments'")
    .get() as { sql: string } | undefined;
  const sql = table?.sql ?? "";
  if (sql.includes("'usdt'") && sql.includes("'USDT'") && /\bamount\s+NUMERIC\b/i.test(sql)) return;
  const existing = new Set(
    (db.prepare("PRAGMA table_info(payments)").all() as unknown as { name: string }[]).map((c) => c.name)
  );
  const columns = PAYMENT_COPY_COLUMNS.filter((name) => existing.has(name));
  withTransaction(db, () => {
    db.exec("ALTER TABLE payments RENAME TO payments_legacy_usdt");
    db.exec(PAYMENTS_TABLE_SCHEMA);
    if (columns.length > 0) {
      const list = columns.join(", ");
      db.exec(`INSERT INTO payments (${list}) SELECT ${list} FROM payments_legacy_usdt`);
    }
    db.exec("DROP TABLE payments_legacy_usdt");
    db.exec(PAYMENTS_INDEXES_SCHEMA);
  });
}

/**
 * Идемпотентная миграция старых баз: добавляет колонки правил поиска,
 * не пересоздавая таблицы и не теряя данные. Вызывается после SCHEMA.
 */
function migrateSchema(db: Db): void {
  migratePaymentsSchema(db);
  const watchlistColumns = db.prepare("PRAGMA table_info(watchlists)").all() as unknown as { name: string }[];
  const names = new Set(watchlistColumns.map((c) => c.name));
  if (!names.has("notify")) {
    db.exec("ALTER TABLE watchlists ADD COLUMN notify INTEGER NOT NULL DEFAULT 1");
  }
  if (!names.has("min_discount_pct")) {
    db.exec("ALTER TABLE watchlists ADD COLUMN min_discount_pct REAL");
  }
  if (!names.has("name")) {
    db.exec("ALTER TABLE watchlists ADD COLUMN name TEXT");
  }
  if (!names.has("user_id")) {
    db.exec("ALTER TABLE watchlists ADD COLUMN user_id TEXT NOT NULL DEFAULT 'default'");
  }
  if (!names.has("updated_at")) {
    db.exec("ALTER TABLE watchlists ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
  }
  // Старые поиски получают время последнего изменения, равное времени создания.
  db.exec("UPDATE watchlists SET updated_at = created_at WHERE updated_at IS NULL OR updated_at <= 0");
  db.exec("CREATE INDEX IF NOT EXISTS idx_watchlists_user ON watchlists(user_id, active)");
  const notificationColumns = db.prepare("PRAGMA table_info(notifications)").all() as unknown as { name: string }[];
  if (!notificationColumns.some((c) => c.name === "user_id")) {
    db.exec("ALTER TABLE notifications ADD COLUMN user_id TEXT NOT NULL DEFAULT 'default'");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, status, next_attempt_at)");
  const listingColumns = db.prepare("PRAGMA table_info(listings)").all() as unknown as { name: string }[];
  const listingNames = new Set(listingColumns.map((c) => c.name));
  if (!listingNames.has("phone_processed_at")) {
    db.exec("ALTER TABLE listings ADD COLUMN phone_processed_at INTEGER");
  }
  if (!listingNames.has("refreshed_at")) {
    db.exec("ALTER TABLE listings ADD COLUMN refreshed_at INTEGER");
  }
  if (!listingNames.has("discovery_latency_ms")) {
    db.exec("ALTER TABLE listings ADD COLUMN discovery_latency_ms INTEGER");
  }
  if (!listingNames.has("discovery_kind")) {
    db.exec("ALTER TABLE listings ADD COLUMN discovery_kind TEXT");
  }
  if (!listingNames.has("state_updated_at")) {
    db.exec("ALTER TABLE listings ADD COLUMN state_updated_at INTEGER");
  }
  // Legacy-отметки владельца до появления синхронизации получают время обнаружения лота.
  db.exec(
    `UPDATE listings SET state_updated_at = caught_at
     WHERE state_updated_at IS NULL AND (favorite = 1 OR status != 'new')`
  );
  // Старым лотам без истории цен — начальный замер по текущей цене и моменту обнаружения.
  // Условие NOT EXISTS делает бэкфилл идемпотентным и не создаёт meta-ключей пустой базе.
  db.exec(
    `INSERT INTO listing_price_history(listing_id, price, old_price, observed_at, kind)
     SELECT l.id, l.price, NULL, l.caught_at, 'initial' FROM listings l
     WHERE NOT EXISTS (SELECT 1 FROM listing_price_history h WHERE h.listing_id = l.id)`
  );
  // Жалобы на объявления: таблица могла отсутствовать в старых базах до 1.1.
  db.exec(LISTING_REPORTS_SCHEMA);
  migrateBandDiscounts(db);
}

const PREPARED_CACHE_LIMIT = 256;
const preparedCaches = new WeakMap<Db, Map<string, ReturnType<Db["prepare"]>>>();

/**
 * Кэширует подготовленные SQLite-выражения на соединение (LRU).
 * node:sqlite перекомпилирует statement при изменении схемы, а при закрытии базы
 * финализирует его сам; ручной close() здесь не нужен.
 */
function installPreparedStatementCache(db: Db): void {
  const originalPrepare = db.prepare;
  const cache = new Map<string, ReturnType<Db["prepare"]>>();
  preparedCaches.set(db, cache);
  Object.defineProperty(db, "prepare", {
    value(sql: string) {
      const cached = cache.get(sql);
      if (cached) {
        cache.delete(sql);
        cache.set(sql, cached);
        return cached;
      }
      const stmt = originalPrepare.call(db, sql);
      if (cache.size >= PREPARED_CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(sql, stmt);
      return stmt;
    },
    writable: true,
    configurable: true
  });
}

export function openDb(dbPath?: string): Db {
  const file = dbPath ?? process.env.SWEEP_DB ?? path.join(process.cwd(), "data", "sweep.db");
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  // SQLite lower() понимает только ASCII — для кириллицы в поиске по ленте нужна своя функция
  db.function("ru_lower", (s) => String(s ?? "").toLowerCase().replace(/ё/g, "е"));
  db.exec(
    "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; " +
      "PRAGMA busy_timeout = 5000; PRAGMA cache_size = -4000; PRAGMA foreign_keys = ON;"
  );
  db.exec(SCHEMA);
  migrateSchema(db);
  // История увиденных OLX-лотов переживает ретеншн объявлений: старый лот,
  // вернувшийся из поиска после удаления, не должен снова считаться новым.
  db.exec(
    "INSERT OR IGNORE INTO olx_seen_offers(external_id, first_seen_at, last_seen_at) SELECT external_id, caught_at, caught_at FROM listings WHERE source = 'olx'"
  );
  // Профиль Telegram-владельца мог быть создан до появления мультиюзер-схемы.
  const owner = db.prepare("SELECT value FROM meta WHERE key = 'telegram.owner_user_id'").get() as
    | { value: string }
    | undefined;
  const chat = db.prepare("SELECT value FROM meta WHERE key = 'telegram.chat_id'").get() as
    | { value: string }
    | undefined;
  if (owner && /^[1-9]\d{0,15}$/.test(owner.value) && chat?.value === owner.value) {
    db.prepare(
      `INSERT OR IGNORE INTO user_profiles(user_id, chat_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)`
    ).run(owner.value, chat.value, Date.now(), Date.now());
  }
  installPreparedStatementCache(db);
  return db;
}

let singleton: Db | null = null;

export function getDb(): Db {
  if (!singleton) singleton = openDb();
  return singleton;
}

export function closeDb(): void {
  if (singleton) {
    singleton.close();
    singleton = null;
  }
}

const txDepth = new WeakMap<Db, number>();

/**
 * Транзакция с поддержкой вложенности: внешний вызов делает BEGIN IMMEDIATE,
 * вложенный — SAVEPOINT, чтобы проверка допустимости записи и сама запись
 * выполнялись в одной транзакции даже при вызове из другого обработчика.
 */
export function withTransaction<T>(db: Db, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  if (depth > 0) {
    const sp = `sweep_sp_${depth}`;
    db.exec(`SAVEPOINT ${sp}`);
    txDepth.set(db, depth + 1);
    try {
      const result = fn();
      db.exec(`RELEASE ${sp}`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO ${sp}`);
        db.exec(`RELEASE ${sp}`);
      } catch {
        // транзакция уже откатилась
      }
      throw err;
    } finally {
      txDepth.set(db, depth);
    }
  }
  db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, 1);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // транзакция уже откатилась
    }
    throw err;
  } finally {
    txDepth.set(db, depth);
  }
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function nextListingId(db: Db, prefix = "d"): string {
  const cur = Number(getMeta(db, "listing_seq") ?? "0") + 1;
  setMeta(db, "listing_seq", String(cur));
  return `${prefix}-${String(cur).padStart(5, "0")}`;
}

export interface NewListingInput {
  id: string;
  source: "demo" | "olx";
  externalId: string;
  url: string;
  title: string;
  description: string;
  price: number;
  city: string;
  district?: string | null;
  category?: string;
  modelKey: string | null;
  modelName: string | null;
  brand: string | null;
  storageGb: number | null;
  ramGb: number | null;
  condition: string;
  color?: string | null;
  sellerName: string;
  sellerRating: number | null;
  sellerListings: number;
  sellerNew: boolean;
  hasPhoto: boolean;
  postedAt: number;
  caughtAt: number;
  /** Возраст объявления (от публикации) в момент обнаружения пультом. */
  latencyMs: number;
  /** OLX last_refresh_time (мс) на момент обнаружения; null — неизвестно/невалидно. */
  refreshedAt?: number | null;
  /**
   * Измеренный перехват после обновления OLX (мс): только для обычного
   * категорийного опроса с валидным refreshedAt. null — нет пригодного замера.
   */
  discoveryLatencyMs?: number | null;
  /** Источник замера: category — обычный опрос, backfill — первичный добор, query — произвольный поиск. */
  discoveryKind?: import("../shared/types").DiscoveryKind | null;
  isRepost?: boolean;
  /** Когда лот прошёл телефонный конвейер; null — обычный generic-лот произвольного поиска. */
  phoneProcessedAt?: number | null;
  valuation: Valuation;
}

/** Запоминает внешний id OLX-лота независимо от срока хранения объявления. */
export function rememberOlxOffer(db: Db, externalId: string, seenAt: number): void {
  db.prepare(
    `INSERT INTO olx_seen_offers(external_id, first_seen_at, last_seen_at) VALUES (?, ?, ?)
     ON CONFLICT(external_id) DO UPDATE SET last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`
  ).run(externalId, seenAt, seenAt);
}

export function hasSeenOlxOffer(db: Db, externalId: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS x FROM olx_seen_offers WHERE external_id = ? LIMIT 1").get(externalId));
}

export function insertListing(db: Db, l: NewListingInput): void {
  withTransaction(db, () => {
    db.prepare(`
      INSERT INTO listings (
        id, source, external_id, url, title, description, price, currency, city, district, category,
        model_key, model_name, brand, storage_gb, ram_gb, condition, color,
        seller_name, seller_rating, seller_listings, seller_new, has_photo,
        posted_at, caught_at, latency_ms, refreshed_at, discovery_latency_ms, discovery_kind,
        market_estimate, range_low, range_high, discount_pct, score, verdict, confidence, comps,
        valuation_json, favorite, status, is_repost, created_at, phone_processed_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, 'KZT', ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, 0, 'new', ?, ?, ?
      )
    `).run(
      l.id, l.source, l.externalId, l.url, l.title, l.description, l.price, l.city, l.district ?? null, l.category ?? "phones",
      l.modelKey, l.modelName, l.brand, l.storageGb, l.ramGb, l.condition, l.color ?? null,
      l.sellerName, l.sellerRating, l.sellerListings, l.sellerNew ? 1 : 0, l.hasPhoto ? 1 : 0,
      l.postedAt, l.caughtAt, l.latencyMs, l.refreshedAt ?? null, l.discoveryLatencyMs ?? null, l.discoveryKind ?? null,
      l.valuation.marketEstimate, l.valuation.rangeLow, l.valuation.rangeHigh, l.valuation.discountPct,
      l.valuation.score, l.valuation.verdict, l.valuation.confidence, l.valuation.comps,
      JSON.stringify(l.valuation), l.isRepost ? 1 : 0, l.caughtAt, l.phoneProcessedAt ?? null
    );
    db.prepare(
      "INSERT INTO listing_price_history(listing_id, price, old_price, observed_at, kind) VALUES (?, ?, NULL, ?, 'initial')"
    ).run(l.id, l.price, l.caughtAt);
    if (l.source === "olx") rememberOlxOffer(db, l.externalId, l.caughtAt);
  });
}

export interface ListingRow {
  id: string;
  source: string;
  external_id: string;
  url: string;
  title: string;
  description: string;
  price: number;
  currency: string;
  city: string;
  district: string | null;
  category: string;
  model_key: string | null;
  model_name: string | null;
  brand: string | null;
  storage_gb: number | null;
  ram_gb: number | null;
  condition: string;
  color: string | null;
  seller_name: string;
  seller_rating: number | null;
  seller_listings: number;
  seller_new: number;
  has_photo: number;
  posted_at: number;
  caught_at: number;
  latency_ms: number;
  refreshed_at: number | null;
  discovery_latency_ms: number | null;
  discovery_kind: string | null;
  market_estimate: number | null;
  range_low: number | null;
  range_high: number | null;
  discount_pct: number | null;
  score: number | null;
  verdict: string | null;
  confidence: string | null;
  comps: number | null;
  valuation_json: string;
  favorite: number;
  status: string;
  is_repost: number;
  created_at: number;
  phone_processed_at: number | null;
  state_updated_at: number | null;
  /** Есть только в выборках ленты (подзапрос по alerts). */
  alert_count?: number;
  /** Есть только в выборках ленты/алертов (подзапрос по последнему изменению цены). */
  previous_price?: number | null;
  price_changed_at?: number | null;
}

export function getListingRow(db: Db, id: string): ListingRow | undefined {
  return db.prepare("SELECT * FROM listings WHERE id = ?").get(id) as ListingRow | undefined;
}

export function updateListingValuation(db: Db, id: string, price: number, v: Valuation): void {
  db.prepare(`
    UPDATE listings SET price = ?, market_estimate = ?, range_low = ?, range_high = ?,
      discount_pct = ?, score = ?, verdict = ?, confidence = ?, comps = ?, valuation_json = ?
    WHERE id = ?
  `).run(price, v.marketEstimate, v.rangeLow, v.rangeHigh, v.discountPct, v.score, v.verdict, v.confidence, v.comps, JSON.stringify(v), id);
}

export interface ListingPriceHistoryRow {
  id: number;
  listing_id: string;
  price: number;
  old_price: number | null;
  observed_at: number;
  kind: PriceHistoryKind;
}

/** История цены лота: новые замеры первыми. */
export function getListingPriceHistory(db: Db, listingId: string, limit = 100): ListingPriceHistoryRow[] {
  const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 100;
  return db
    .prepare(
      `SELECT id, listing_id, price, old_price, observed_at, kind
       FROM listing_price_history WHERE listing_id = ?
       ORDER BY observed_at DESC, id DESC LIMIT ?`
    )
    .all(listingId, safeLimit) as unknown as ListingPriceHistoryRow[];
}

/**
 * Записывает изменение цены в историю. Возвращает вид записи или null,
 * если цена не изменилась/невалидна. Цену в listings обновляет вызывающий код
 * в той же транзакции (вместе с пересчётом оценки).
 */
export function recordListingPriceChange(
  db: Db,
  listingId: string,
  oldPrice: number,
  newPrice: number,
  observedAt: number
): PriceHistoryKind | null {
  if (!Number.isFinite(newPrice) || newPrice <= 0 || newPrice === oldPrice) return null;
  const kind: PriceHistoryKind = newPrice < oldPrice ? "drop" : "rise";
  db.prepare(
    "INSERT INTO listing_price_history(listing_id, price, old_price, observed_at, kind) VALUES (?, ?, ?, ?, ?)"
  ).run(listingId, newPrice, oldPrice, observedAt, kind);
  return kind;
}

export function getComps(
  db: Db,
  modelKey: string,
  excludeId: string,
  sinceMs: number,
  source: "demo" | "olx"
): { price: number; city: string; condition: string; storageGb: number | null }[] {
  const rows = db.prepare(
    "SELECT price, city, condition, storage_gb AS storageGb FROM listings WHERE model_key = ? AND source = ? AND id != ? AND caught_at >= ? ORDER BY caught_at DESC LIMIT 120"
  ).all(modelKey, source, excludeId, sinceMs) as { price: number; city: string; condition: string; storageGb: number | null }[];
  return rows;
}
