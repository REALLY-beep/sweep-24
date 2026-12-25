import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app";
import { openDb } from "./db";
import { seededRnd } from "./domain/demo";
import { seedDemo } from "./domain/seed";

const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanup.length) {
    const fn = cleanup.pop();
    try {
      await fn?.();
    } catch {
      // Закрытие тестового стенда не должно маскировать ошибку теста.
    }
  }
});

describe("API SWEEP (24): аудит создания и удаления поисков", () => {
  it("пишет в журнал, кто создал и удалил поиск, без токенов, cookie и initData", async () => {
    const db = openDb(":memory:");
    seedDemo(db, Date.now(), seededRnd(24));
    const lines: string[] = [];
    const app = buildApp({ db, mode: "demo", log: (message) => lines.push(message) });
    cleanup.push(async () => {
      await app.close();
      db.close();
    });

    const created = await app.inject({
      method: "POST",
      url: "/api/watchlists",
      headers: {
        "user-agent": "Mozilla/5.0 Test\nEvil",
        origin: "https://sweep.example.test",
        referer: "https://sweep.example.test/console/watchlists",
        "x-forwarded-for": "203.0.113.7",
        authorization: "Bearer super-secret-token",
        cookie: "session=super-secret-cookie",
        "x-telegram-init-data": "query_id=super-secret-init-data"
      },
      payload: { query: "iphone 13 pro 256", name: "Айфон тест" }
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { watchlist: { id: number } }).watchlist.id;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[api] поиск создан");
    expect(lines[0]).toContain(`id=${id}`);
    expect(lines[0]).toContain("«Айфон тест» (запрос «iphone 13 pro 256»)");
    expect(lines[0]).toContain("origin=https://sweep.example.test");
    expect(lines[0]).toContain("referer=https://sweep.example.test/console/watchlists");
    expect(lines[0]).toContain("xff=203.0.113.7");
    // Управляющие символы из заголовков не ломают строку журнала.
    expect(lines[0]).toContain("ua=Mozilla/5.0 Test Evil");
    expect(lines[0]).not.toMatch(/[\u0000-\u001f]/);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/watchlists/${id}`,
      headers: {
        "user-agent": "Mozilla/5.0 Test",
        origin: "https://sweep.example.test"
      }
    });
    expect(deleted.statusCode).toBe(200);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("[api] поиск удалён");
    expect(lines[1]).toContain(`id=${id}`);
    expect(lines[1]).toContain("«Айфон тест» (запрос «iphone 13 pro 256»)");
    expect(lines[1]).toContain("origin=https://sweep.example.test");

    // Секреты из заголовков в журнал не попадают.
    const joined = lines.join("\n");
    for (const secret of ["super-secret-token", "super-secret-cookie", "super-secret-init-data"]) {
      expect(joined).not.toContain(secret);
    }

    // Неудалённое удаление не оставляет записи «поиск удалён».
    const missing = await app.inject({ method: "DELETE", url: "/api/watchlists/999999" });
    expect(missing.statusCode).toBe(404);
    expect(lines).toHaveLength(2);
  });
});
