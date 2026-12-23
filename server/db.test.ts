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
});
