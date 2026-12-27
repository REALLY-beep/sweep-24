import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "./db";

describe("openDb: настройки SQLite и кэш prepared statements", () => {
  it("применяет быстрые PRAGMA и создаёт индексы для горячих выборок", () => {
    const db = openDb(":memory:");
    const pragma = (name: string, key: string) =>
      (db.prepare(`PRAGMA ${name}`).get() as unknown as Record<string, unknown>)[key];

    expect(pragma("synchronous", "synchronous")).toBe(1); // NORMAL
    expect(pragma("temp_store", "temp_store")).toBe(2); // MEMORY
    expect(pragma("busy_timeout", "timeout")).toBe(5000);
    expect(pragma("cache_size", "cache_size")).toBe(-4000);
    expect(pragma("foreign_keys", "foreign_keys")).toBe(1);

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as unknown as { name: string }[];
    const names = indexes.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "idx_alerts_watchlist_created",
        "idx_listings_source_caught",
        "idx_listings_model_source_caught",
        "idx_crawl_runs_source_started"
      ])
    );
    db.close();
  });

  it("возвращает один и тот же statement для одинакового SQL и вытесняет давно не использованный", () => {
    const db = openDb(":memory:");
    const same1 = db.prepare("SELECT 1 AS value");
    const same2 = db.prepare("SELECT 1 AS value");
    expect(same2).toBe(same1);
    expect((same2.get() as unknown as { value: number }).value).toBe(1);

    // Заполняем кэш до лимита (256) и делаем запрос 0 недавно использованным.
    const statements = [];
    for (let i = 0; i < 256; i++) {
      statements.push(db.prepare(`SELECT ${i} AS value`));
    }
    expect(db.prepare("SELECT 0 AS value")).toBe(statements[0]);

    // Новый SQL должен вытеснить самый старый неиспользованный (SELECT 1).
    const extra = db.prepare("SELECT 1000 AS value");
    expect(db.prepare("SELECT 0 AS value")).toBe(statements[0]);
    expect(db.prepare("SELECT 1 AS value")).not.toBe(statements[1]);
    expect(db.prepare("SELECT 1000 AS value")).toBe(extra);
    expect((db.prepare("SELECT 1 AS value").get() as unknown as { value: number }).value).toBe(1);
    db.close();
  });

  it("statement из кэша переживает изменение схемы", () => {
    const db = openDb(":memory:");
    db.exec("CREATE TABLE cache_schema_check (a INTEGER)");
    db.exec("INSERT INTO cache_schema_check(a) VALUES (7)");
    const stmt = db.prepare("SELECT a FROM cache_schema_check");
    db.exec("ALTER TABLE cache_schema_check ADD COLUMN b INTEGER DEFAULT 0");
    const again = db.prepare("SELECT a FROM cache_schema_check");
    expect(again).toBe(stmt);
    expect(again.all()).toEqual([{ a: 7 }]);
    db.close();
  });

  it("мигрирует старую базу без listing_reports, создаёт индексы и ограничения", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sweep-db-reports-"));
    const file = path.join(dir, "sweep.db");
    try {
      const old = openDb(file);
      // Имитируем базу предыдущей версии, где таблицы жалоб ещё не было.
      old.exec("DROP TABLE listing_reports");
      old.close();

      const db = openDb(file);
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'listing_reports'")
        .get() as { name: string } | undefined;
      expect(table).toEqual({ name: "listing_reports" });
      const columns = (
        db.prepare("PRAGMA table_info(listing_reports)").all() as unknown as { name: string }[]
      ).map((column) => column.name);
      expect(columns).toEqual([
        "id",
        "listing_id",
        "user_id",
        "reason",
        "comment",
        "status",
        "created_at",
        "updated_at",
        "reviewed_at",
        "reviewed_by"
      ]);
      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'listing_reports'").all() as unknown as {
          name: string;
        }[]
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          "idx_listing_reports_status_created",
          "idx_listing_reports_listing",
          "idx_listing_reports_user"
        ])
      );

      const insert = db.prepare(
        `INSERT INTO listing_reports(listing_id, user_id, reason, comment, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      insert.run("lot-1", "202", "spam", null, "open", 1000, 1000);
      expect(() => insert.run("lot-1", "202", "other", null, "open", 1001, 1001)).toThrow();
      expect(() => insert.run("lot-1", "303", "bogus", null, "open", 1001, 1001)).toThrow();
      expect(() => insert.run("lot-1", "303", "spam", null, "bogus", 1001, 1001)).toThrow();
      insert.run("lot-1", "303", "spam", null, "open", 1001, 1001);

      // Повторное открытие идемпотентно и сохраняет жалобы.
      db.close();
      const reopened = openDb(file);
      expect(reopened.prepare("SELECT COUNT(*) AS n FROM listing_reports").get()).toEqual({ n: 2 });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("openDb: миграция payments под USDT (TON)", () => {
  const OLD_PAYMENTS_SCHEMA = `
    CREATE TABLE payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      telegram_user_id TEXT,
      provider TEXT NOT NULL CHECK (provider IN ('stars', 'kaspi', 'admin')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL CHECK (currency IN ('XTR', 'KZT')),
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
    );
    CREATE INDEX idx_payments_user_created ON payments(user_id, created_at DESC);
    CREATE INDEX idx_payments_status_created ON payments(status, created_at DESC);
    CREATE INDEX idx_payments_provider_status ON payments(provider, status, created_at DESC);
    CREATE UNIQUE INDEX idx_payments_invoice_payload
      ON payments(invoice_payload) WHERE invoice_payload IS NOT NULL;
    CREATE UNIQUE INDEX idx_payments_stars_charge
      ON payments(telegram_payment_charge_id) WHERE telegram_payment_charge_id IS NOT NULL;
    CREATE UNIQUE INDEX idx_payments_active_operation
      ON payments(operation_id) WHERE operation_id IS NOT NULL AND status IN ('pending', 'approved');
    CREATE UNIQUE INDEX idx_payments_active_fingerprint
      ON payments(fingerprint) WHERE fingerprint IS NOT NULL AND status IN ('pending', 'approved');
  `;

  it("пересобирает старую таблицу с сохранением строк и индексов, разрешает usdt/USDT и дробную сумму", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sweep-db-payments-"));
    const file = path.join(dir, "sweep.db");
    let db: ReturnType<typeof openDb> | null = null;
    let reopened: ReturnType<typeof openDb> | null = null;
    try {
      const old = new DatabaseSync(file);
      old.exec(OLD_PAYMENTS_SCHEMA);
      old
        .prepare(
          `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
             created_at, updated_at, invoice_payload, telegram_payment_charge_id, operation_id, receipt_url,
             receipt_kind, raw_text, fingerprint, risk_flags, note, reviewed_by, reviewed_at, paid_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "default", "101", "stars", "approved", 600, "XTR", 30, 1000, 1000, "sw24_payload", "tg-charge-1",
          "op-1", null, null, null, null, "[]", "Stars", "admin", 1000, 1000
        );
      old
        .prepare(
          `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
             created_at, updated_at, operation_id, receipt_url, receipt_kind, risk_flags, note, reviewed_by, reviewed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "202", "202", "kaspi", "pending", 4500, "KZT", 30, 2000, 2000, "OP-2", "https://kaspi.kz/receipt/OP-2",
          "url", '["manual_review"]', "Ждёт сверки", null, null
        );
      // Старая схема действительно не принимала USDT и дробные суммы.
      expect(() =>
        old
          .prepare(
            `INSERT INTO payments(user_id, provider, status, amount, currency, days, created_at, updated_at)
             VALUES ('303', 'usdt', 'pending', 10.01, 'USDT', 30, 3000, 3000)`
          )
          .run()
      ).toThrow();

      // Имитируем также отсутствие нового индекса, который SCHEMA попытается создать до миграции.
      old.exec("DROP INDEX idx_payments_active_operation");
      old.close();

      db = openDb(file);
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payments'").get() as { sql: string }).sql;
      expect(sql).toContain("'usdt'");
      expect(sql).toContain("'USDT'");
      expect(sql).toMatch(/\bamount\s+NUMERIC\b/i);

      // Строки сохранились вместе со всеми полями.
      const rows = db
        .prepare(
          `SELECT id, user_id, telegram_user_id, provider, status, amount, currency, days, invoice_payload,
             telegram_payment_charge_id, operation_id, receipt_url, receipt_kind, fingerprint, risk_flags, note,
             reviewed_by, reviewed_at, paid_at
           FROM payments ORDER BY id`
        )
        .all();
      expect(rows).toEqual([
        {
          id: 1,
          user_id: "default",
          telegram_user_id: "101",
          provider: "stars",
          status: "approved",
          amount: 600,
          currency: "XTR",
          days: 30,
          invoice_payload: "sw24_payload",
          telegram_payment_charge_id: "tg-charge-1",
          operation_id: "op-1",
          receipt_url: null,
          receipt_kind: null,
          fingerprint: null,
          risk_flags: "[]",
          note: "Stars",
          reviewed_by: "admin",
          reviewed_at: 1000,
          paid_at: 1000
        },
        {
          id: 2,
          user_id: "202",
          telegram_user_id: "202",
          provider: "kaspi",
          status: "pending",
          amount: 4500,
          currency: "KZT",
          days: 30,
          invoice_payload: null,
          telegram_payment_charge_id: null,
          operation_id: "OP-2",
          receipt_url: "https://kaspi.kz/receipt/OP-2",
          receipt_kind: "url",
          fingerprint: null,
          risk_flags: '["manual_review"]',
          note: "Ждёт сверки",
          reviewed_by: null,
          reviewed_at: null,
          paid_at: null
        }
      ]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payments_legacy_usdt'").get()).toBeUndefined();

      // Все индексы пересозданы именно на новой таблице payments.
      const indexes = db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_payments_%' ORDER BY name")
        .all() as { name: string; tbl_name: string }[];
      expect(indexes.map((i) => i.name)).toEqual([
        "idx_payments_active_fingerprint",
        "idx_payments_active_operation",
        "idx_payments_invoice_payload",
        "idx_payments_provider_status",
        "idx_payments_stars_charge",
        "idx_payments_status_created",
        "idx_payments_user_created"
      ]);
      expect(indexes.every((i) => i.tbl_name === "payments")).toBe(true);

      // Новая схема принимает USDT с дробной суммой и memo, но по-прежнему проверяет CHECK-ограничения.
      db.prepare(
        `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days, created_at, updated_at,
           invoice_payload, risk_flags)
         VALUES ('303', '303', 'usdt', 'pending', 10.01, 'USDT', 30, 3000, 3000, 'sw24-usdt-abc', '[]')`
      ).run();
      const usdt = db.prepare("SELECT amount, currency, provider, invoice_payload FROM payments WHERE provider = 'usdt'").get();
      expect(usdt).toEqual({ amount: 10.01, currency: "USDT", provider: "usdt", invoice_payload: "sw24-usdt-abc" });
      expect(() =>
        db!
          .prepare(
            `INSERT INTO payments(user_id, provider, status, amount, currency, days, created_at, updated_at)
             VALUES ('404', 'usdt', 'pending', 10.02, 'USD', 30, 4000, 4000)`
          )
          .run()
      ).toThrow();
      expect(() =>
        db!
          .prepare(
            `INSERT INTO payments(user_id, provider, status, amount, currency, days, created_at, updated_at)
             VALUES ('404', 'bogus', 'pending', 10.02, 'USDT', 30, 4000, 4000)`
          )
          .run()
      ).toThrow();

      // Повторное открытие идемпотентно и сохраняет USDT-платёж.
      db.close();
      db = null;
      reopened = openDb(file);
      expect(reopened.prepare("SELECT COUNT(*) AS n FROM payments").get()).toEqual({ n: 3 });
      expect(reopened.prepare("SELECT amount, currency FROM payments WHERE provider = 'usdt'").get()).toEqual({
        amount: 10.01,
        currency: "USDT"
      });
      expect(
        reopened
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_payments_%' AND tbl_name = 'payments'")
          .get()
      ).toEqual({ n: 7 });
      reopened.close();
      reopened = null;
    } finally {
      try {
        db?.close();
      } catch {
        // уже закрыта
      }
      try {
        reopened?.close();
      } catch {
        // уже закрыта
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("свежая база сразу создаётся со схемой USDT и не требует миграции", () => {
    const db = openDb(":memory:");
    try {
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payments'").get() as { sql: string }).sql;
      expect(sql).toContain("'usdt'");
      expect(sql).toContain("'USDT'");
      expect(sql).toMatch(/\bamount\s+NUMERIC\b/i);
    } finally {
      db.close();
    }
  });
});
