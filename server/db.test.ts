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
