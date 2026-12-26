import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DiagnosticsDTO } from "../../shared/types";
import { openDb, type Db } from "../db";
import { seededRnd } from "../domain/demo";
import { seedDemo } from "../domain/seed";
import { getDiagnostics } from "./diagnostics";

const NOW = 1_800_000_000_000;

function insertRun(
  db: Db,
  opts: { source?: string; status: string; startedAt: number; note?: string | null; city?: string | null }
): void {
  db.prepare(
    "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(opts.source ?? "demo", opts.city ?? null, opts.startedAt, 900, 30, 1, opts.status, opts.note ?? null);
}

function check(dto: DiagnosticsDTO, id: string) {
  const found = dto.checks.find((c) => c.id === id);
  if (!found) throw new Error(`нет проверки ${id}`);
  return found;
}

describe("getDiagnostics", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_ALLOW_DEMO"];

  beforeEach(() => {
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
  });

  it("на свежем демо-ядре в памяти — «Всё работает» и полный текстовый отчёт", () => {
    const db = openDb(":memory:");
    try {
      seedDemo(db, NOW, seededRnd(24));
      const dto = getDiagnostics(db, {
        mode: "demo",
        version: "0.6.0",
        startedAt: NOW - 42_000,
        now: NOW
      });
      expect(dto.mode).toBe("demo");
      expect(dto.version).toBe("0.6.0");
      expect(dto.channel).toBe("public");
      expect(dto.access.level).toBe("beta");
      expect(dto.access.label).toBe("РЕЛИЗ");
      expect(dto.access.version).toBe("0.6.0");
      expect(dto.uptimeSec).toBe(42);
      expect(dto.status).toBe("ok");
      expect(dto.ok).toBe(true);
      expect(dto.summary).toMatch(/Все основные проверки пройдены/);
      expect(dto.checks.map((c) => c.id)).toEqual(["api", "database", "storage", "ingest", "telegram", "mode", "access"]);

      const api = check(dto, "api");
      expect(api.status).toBe("ok");
      expect(api.detail).toContain("0.6.0");
      expect(api.detail).toContain("демо-стенд");

      const database = check(dto, "database");
      expect(database.status).toBe("ok");
      expect(database.detail).toMatch(/Объявлений: \d+/);
      expect(database.detail).toContain("база в памяти");

      const storage = check(dto, "storage");
      expect(storage.status).toBe("info");
      expect(storage.summary).toBe("База в памяти");

      // Демо-наполнение могло создать успешные обходы; если их нет — первый обход ещё в пределах grace-периода
      const ingest = check(dto, "ingest");
      expect(["ok", "info"]).toContain(ingest.status);

      const telegram = check(dto, "telegram");
      expect(telegram.status).toBe("info");
      expect(telegram.summary).toMatch(/Не подключён/);

      const mode = check(dto, "mode");
      expect(mode.status).toBe("info");
      expect(mode.summary).toMatch(/Демо-стенд/);

      const access = check(dto, "access");
      expect(access.status).toBe("info");
      expect(access.summary).toBe("РЕЛИЗ · ПУБЛИЧНАЯ СБОРКА");
      expect(access.detail).toContain("Версия 0.6.0, канал public");
      expect(access.detail).toContain("Включено возможностей: 14 из 17 (запланировано: 3)");

      expect(dto.report).toContain("SWEEP (24) — статус работы");
      expect(dto.report).toContain("Версия: 0.6.0");
      expect(dto.report).toContain("Канал сборки: public (ПУБЛИЧНАЯ СБОРКА)");
      expect(dto.report).toContain("Доступ: РЕЛИЗ — Релиз 1.0.");
      expect(dto.report).toContain("Итог: ВСЁ РАБОТАЕТ");
      expect(dto.report).toContain("[OK] Ядро пульта и API: API отвечает");
      expect(dto.report).toContain("[ИНФО] Telegram-уведомления");
      expect(dto.report).toContain("[ИНФО] Режим доступа и сборка: РЕЛИЗ · ПУБЛИЧНАЯ СБОРКА");
      expect(dto.report).toContain("Режим: demo (синтетический стенд)");
    } finally {
      db.close();
    }
  });

  it("режим доступа и канал сборки попадают в диагностику и отчёт", () => {
    const db = openDb(":memory:");
    try {
      const dto = getDiagnostics(db, {
        mode: "demo",
        version: "0.6.0",
        channel: "personal",
        accessLevel: "pro",
        startedAt: NOW - 5_000,
        now: NOW
      });
      expect(dto.channel).toBe("personal");
      expect(dto.access.level).toBe("pro");
      expect(dto.access.label).toBe("PRO");
      expect(dto.access.channelLabel).toBe("ЛИЧНАЯ СБОРКА");
      expect(dto.access.version).toBe("0.6.0");
      expect(dto.access.capabilities.filter((c) => c.enabled)).toHaveLength(14);

      const access = check(dto, "access");
      expect(access.summary).toBe("PRO · ЛИЧНАЯ СБОРКА");
      expect(access.detail).toContain("Расширенный доступ");
      expect(access.detail).toContain("Версия 0.6.0, канал personal");
      expect(access.detail).toContain("Включено возможностей: 14 из 17 (запланировано: 3)");
      // Запланированные возможности остаются выключенными даже в PRO.
      expect(dto.access.capabilities.find((c) => c.id === "cloud.monitoring")?.enabled).toBe(false);

      expect(dto.report).toContain("Канал сборки: personal (ЛИЧНАЯ СБОРКА)");
      expect(dto.report).toContain("Доступ: PRO — Расширенный доступ.");
      expect(dto.report).toContain("[ИНФО] Режим доступа и сборка: PRO · ЛИЧНАЯ СБОРКА");
    } finally {
      db.close();
    }
  });

  it("OLX-режим без обходов: в первые 90 секунд — инфо, позже — замечание", () => {
    const db = openDb(":memory:");
    try {
      const early = getDiagnostics(db, { mode: "olx", version: "0.5.0", startedAt: NOW - 10_000, now: NOW });
      expect(check(early, "ingest").status).toBe("info");
      expect(check(early, "ingest").summary).toBe("Первый обход ещё выполняется");
      expect(check(early, "api").detail).toContain("боевой режим OLX.kz");
      expect(check(early, "mode").summary).toMatch(/Боевой режим/);
      expect(early.status).toBe("ok");

      const late = getDiagnostics(db, { mode: "olx", version: "0.5.0", startedAt: NOW - 120_000, now: NOW });
      expect(check(late, "ingest").status).toBe("warn");
      expect(check(late, "ingest").summary).toBe("Обходов ещё не было");
      expect(late.status).toBe("warn");
      expect(late.ok).toBe(true);
      expect(late.summary).toMatch(/есть замечания: 1/);
      expect(late.report).toContain("[ЗАМЕЧАНИЕ] Обход источника");
    } finally {
      db.close();
    }
  });

  it("блокировка 403/429 последнего обхода — ошибка «Есть проблемы»", () => {
    const db = openDb(":memory:");
    try {
      insertRun(db, { source: "olx", status: "blocked", startedAt: NOW - 20_000, note: "HTTP 403" });
      const dto = getDiagnostics(db, { mode: "olx", version: "0.5.0", startedAt: NOW - 600_000, now: NOW });
      const ingest = check(dto, "ingest");
      expect(ingest.status).toBe("error");
      expect(ingest.summary).toMatch(/403\/429/);
      expect(ingest.detail).toContain("HTTP 403");
      expect(dto.status).toBe("error");
      expect(dto.ok).toBe(false);
      expect(dto.report).toContain("Итог: ЕСТЬ ПРОБЛЕМЫ");
      expect(dto.report).toContain("[ОШИБКА] Обход источника");
    } finally {
      db.close();
    }
  });

  it("ошибка последнего обхода — ошибка, а старый успешный обход — замечание", () => {
    const db = openDb(":memory:");
    try {
      insertRun(db, { source: "olx", status: "error", startedAt: NOW - 15_000, note: "таймаут" });
      const failed = getDiagnostics(db, { mode: "olx", version: "0.5.0", startedAt: NOW - 600_000, now: NOW });
      expect(check(failed, "ingest").status).toBe("error");
      expect(check(failed, "ingest").summary).toBe("Последний обход завершился ошибкой");
      expect(check(failed, "ingest").detail).toContain("таймаут");
      expect(failed.status).toBe("error");
    } finally {
      db.close();
    }

    const db2 = openDb(":memory:");
    try {
      // В журнале только успешный обход, но он был 10 минут назад — старше порога 5 минут
      insertRun(db2, { source: "olx", status: "ok", startedAt: NOW - 10 * 60_000 });
      const stale = getDiagnostics(db2, {
        mode: "olx",
        version: "0.5.0",
        startedAt: NOW - 3600_000,
        now: NOW
      });
      const ingest = check(stale, "ingest");
      expect(ingest.status).toBe("warn");
      expect(ingest.summary).toBe("Давно не было успешных обходов");
      expect(ingest.detail).toMatch(/10 мин назад/);
      expect(stale.status).toBe("warn");

      // Свежий успешный обход — всё в порядке
      insertRun(db2, { source: "olx", status: "ok", startedAt: NOW - 10_000 });
      const healthy = getDiagnostics(db2, {
        mode: "olx",
        version: "0.5.0",
        startedAt: NOW - 3600_000,
        now: NOW
      });
      expect(check(healthy, "ingest").status).toBe("ok");
      expect(check(healthy, "ingest").summary).toBe("Лента OLX.kz опрашивается штатно");
      expect(healthy.status).toBe("ok");
    } finally {
      db2.close();
    }
  });

  it("Telegram: подключён в боевом режиме, но в демо требуется TELEGRAM_ALLOW_DEMO", () => {
    const db = openDb(":memory:");
    try {
      process.env.TELEGRAM_BOT_TOKEN = "123:abc";
      process.env.TELEGRAM_CHAT_ID = "42";
      const olx = getDiagnostics(db, { mode: "olx", version: "0.5.0", startedAt: NOW, now: NOW });
      expect(check(olx, "telegram").status).toBe("ok");
      expect(check(olx, "telegram").summary).toBe("Бот подключён");

      const demoOff = getDiagnostics(db, { mode: "demo", version: "0.5.0", startedAt: NOW, now: NOW });
      expect(check(demoOff, "telegram").status).toBe("info");

      process.env.TELEGRAM_ALLOW_DEMO = "true";
      const demoOn = getDiagnostics(db, { mode: "demo", version: "0.5.0", startedAt: NOW, now: NOW });
      expect(check(demoOn, "telegram").status).toBe("ok");
      expect(demoOn.report).toContain("[OK] Telegram-уведомления: Бот подключён");
    } finally {
      db.close();
    }
  });

  it("файловая база: проверка папки данных, размера файла и прав записи", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-diag-"));
    const dbPath = path.join(dir, "sweep.db");
    const db = openDb(dbPath);
    try {
      db.prepare("INSERT INTO watchlists(query, parsed_json, active, created_at, matches_total) VALUES (?, ?, 1, ?, 0)").run(
        "iphone 13",
        "{}",
        NOW
      );
      const dto = getDiagnostics(db, {
        mode: "olx",
        version: "0.5.0",
        startedAt: NOW - 5000,
        dbPath,
        now: NOW
      });
      const storage = check(dto, "storage");
      expect(storage.status).toBe("ok");
      expect(storage.summary).toBe("Запись доступна");
      expect(storage.detail).toMatch(/Свободно .* ГБ|Папка данных доступна для записи/);
      const database = check(dto, "database");
      expect(database.status).toBe("ok");
      expect(database.detail).toMatch(/Объявлений: 0 · поисков: 1 \(активных 1\)/);
      expect(database.detail).toMatch(/размер файла \d+ МБ/);
      expect(dto.report).toContain("Объявлений: 0");
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("повреждённый ответ quick_check переводит базу и итог в ошибку", () => {
    const real = openDb(":memory:");
    const fake = {
      prepare(sql: string) {
        if (/quick_check/i.test(sql)) {
          return { all: () => [{ quick_check: "*** in database main *** page 3 is never used" }] };
        }
        return real.prepare(sql);
      }
    } as unknown as Db;
    try {
      const dto = getDiagnostics(fake, { mode: "demo", version: "0.5.0", startedAt: NOW, now: NOW });
      const database = check(dto, "database");
      expect(database.status).toBe("error");
      expect(database.summary).toBe("Обнаружена проблема с базой данных");
      expect(database.detail).toContain("page 3 is never used");
      expect(dto.status).toBe("error");
      expect(dto.ok).toBe(false);
    } finally {
      real.close();
    }
  });

  it("исключение при чтении журнала обходов не роняет диагностику", () => {
    const real = openDb(":memory:");
    const fake = {
      prepare(sql: string) {
        if (/FROM crawl_runs/i.test(sql)) throw new Error("disk I/O error");
        return real.prepare(sql);
      }
    } as unknown as Db;
    try {
      const dto = getDiagnostics(fake, { mode: "olx", version: "0.5.0", startedAt: NOW, now: NOW });
      const ingest = check(dto, "ingest");
      expect(ingest.status).toBe("error");
      expect(ingest.summary).toBe("Не удалось прочитать журнал обходов");
      expect(ingest.detail).toContain("disk I/O error");
    } finally {
      real.close();
    }
  });
});
