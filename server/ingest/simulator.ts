import type { Db } from "../db";
import { getMeta, getListingRow, setMeta, withTransaction } from "../db";
import { matchAndAlert } from "../domain/alerts";
import { generateLiveListing, seededRnd, type Rnd } from "../domain/demo";
import { CITIES, pickWeighted } from "../domain/ontology";
import { assertDemoWritable, DemoWriteBlockedError, inspectDatabase } from "../domain/seed";
import { formatAlertMessage, notifyTelegram } from "../domain/telegram";
import type { ListingDTO, TickResponse } from "../../shared/types";
import { toListingDTO } from "../services/queries";

/** Политика хранения журнала обходов: записи старше 7 суток удаляются при записи нового обхода. */
export const CRAWL_RUN_RETENTION_MS = 7 * 24 * 3600 * 1000;

/** Запись обхода краулера в журнал */
export function recordSweep(
  db: Db,
  opts: {
    city: string | null;
    startedAt: number;
    durationMs: number;
    fetched: number;
    inserted: number;
    status?: "ok" | "blocked" | "error";
    note?: string | null;
    source?: string;
  }
): void {
  const source = opts.source ?? "demo";
  withTransaction(db, () => {
    // Демо-обход — такая же синтетическая запись, как и тик: в чужой/неклассифицированной
    // базе он запрещён, а пустая или старая демо-база атомарно закрепляется отметкой demo.
    if (source === "demo") assertDemoWritable(db);
    db.prepare(
      "INSERT INTO crawl_runs(source, city, started_at, duration_ms, fetched, inserted, status, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      source,
      opts.city,
      opts.startedAt,
      opts.durationMs,
      opts.fetched,
      opts.inserted,
      opts.status ?? "ok",
      opts.note ?? "инкрементальный обход по новым"
    );
    // Политика хранения действует только на записи своего источника: демо-обход
    // не должен удалять журнал боевого режима OLX в общей базе.
    db.prepare("DELETE FROM crawl_runs WHERE source = ? AND started_at < ?").run(source, opts.startedAt - CRAWL_RUN_RETENTION_MS);
    setMeta(db, "last_sweep_at", String(opts.startedAt));
  });
}

/** Один шаг симулятора: создать N объявлений, прогнать матчер и уведомления */
export function tickOnce(
  db: Db,
  opts: { now?: number; count?: number; rnd?: Rnd; silent?: boolean } = {}
): TickResponse {
  const now = opts.now ?? Date.now();
  const rnd = opts.rnd ?? Math.random;
  const count = Math.max(1, opts.count ?? 1);
  const pendingMessages: string[] = [];

  // Проверка допустимости демо-записи и сама запись — в одной транзакции:
  // неклассифицированная или боевая база не должна получить синтетические лоты
  // и отметку demo даже при прямом вызове в обход API.
  const result = withTransaction(db, () => {
    assertDemoWritable(db);
    const created: ListingDTO[] = [];
    let alerts = 0;

    for (let i = 0; i < count; i++) {
      const caughtAt = now - (count - 1 - i) * 900;
      const listing = generateLiveListing(db, caughtAt, rnd);
      const row = getListingRow(db, listing.id);
      if (!row) continue;
      const dto = toListingDTO(row);
      created.push(dto);

      const hits = matchAndAlert(
        db,
        {
          id: listing.id,
          modelKey: listing.modelKey,
          modelName: listing.modelName,
          storageGb: listing.storageGb,
          price: listing.price,
          city: listing.city,
          title: listing.title,
          description: listing.description,
          condition: listing.condition
        },
        caughtAt
      );
      alerts += hits.length;

      if (hits.length > 0 && !opts.silent) {
        // Синтетические лоты: Telegram выключен по умолчанию, при явном включении — с префиксом DEMO и без ссылки
        pendingMessages.push(
          formatAlertMessage(
            {
              title: dto.title,
              price: dto.price,
              city: dto.city,
              discountPct: dto.discountPct,
              verdict: dto.verdict,
              url: dto.url,
              score: dto.score ?? 0
            },
            { demo: true }
          )
        );
      }
    }

    const prev = Number(getMeta(db, "inserted_since_sweep") ?? "0");
    setMeta(db, "inserted_since_sweep", String(prev + created.length));
    setMeta(db, "last_tick_at", String(now));
    return { created, alerts };
  });

  // Уведомления отправляем только после успешной фиксации транзакции.
  for (const msg of pendingMessages) void notifyTelegram(msg, { demo: true });
  return result;
}

/** Чистка старых невостребованных демо-объявлений, чтобы демо-база не росла бесконечно.
 *  Всегда ограничена source = 'demo': боевые объявления OLX и их алерты не трогаются,
 *  даже если демо-режим запущен на общей базе. */
export function pruneListings(db: Db, now: number = Date.now()): number {
  return withTransaction(db, () => {
    assertDemoWritable(db);
    const cutoff = now - 48 * 3600 * 1000;
    db.prepare(
      "DELETE FROM alerts WHERE listing_id IN (SELECT id FROM listings WHERE source = 'demo' AND caught_at < ? AND favorite = 0 AND status = 'new')"
    ).run(cutoff);
    let removed = Number(
      db.prepare("DELETE FROM listings WHERE source = 'demo' AND caught_at < ? AND favorite = 0 AND status = 'new'").run(cutoff).changes
    );
    const total = Number((db.prepare("SELECT COUNT(*) AS n FROM listings WHERE source = 'demo'").get() as { n: number }).n);
    if (total > 4000) {
      const excess = total - 3500;
      const ids = db
        .prepare(
          "SELECT id FROM listings WHERE source = 'demo' AND favorite = 0 AND status IN ('new','declined') ORDER BY caught_at ASC LIMIT ?"
        )
        .all(excess) as unknown as { id: string }[];
      for (const { id } of ids) {
        db.prepare("DELETE FROM alerts WHERE listing_id = ?").run(id);
        removed += Number(db.prepare("DELETE FROM listings WHERE id = ? AND source = 'demo'").run(id).changes);
      }
    }
    return removed;
  });
}

export interface SimulatorHandle {
  stop: () => void;
}

/**
 * Запускает цикл демо-потока. Каждый тик с некоторой вероятностью появляются 1–2 объявления,
 * раз в 4 тика пишется запись обхода краулера, раз в 120 тиков — чистка старых записей.
 */
export function startSimulator(db: Db, intervalMs: number, rnd: Rnd = Math.random): SimulatorHandle {
  // Защита от запуска демо-потока на чужой базе: пустая и демо-база допустимы,
  // боевая (в том числе с отметкой olx) и неклассифицированная — нет.
  const info = inspectDatabase(db);
  if (info.kind !== "empty" && info.kind !== "demo") {
    if (info.liveListings > 0) {
      throw new Error(
        `Симулятор демо-потока не запущен: в базе есть боевые объявления (${info.liveListings}). ` +
          "Для демо-режима используется отдельная база data/sweep-demo.db."
      );
    }
    throw new Error(
      `Симулятор демо-потока не запущен: база не предназначена для демо-режима ` +
        `(отметка: ${info.marker ?? "нет"}, боевые записи журнала: ${info.liveCrawlRuns}, поиски: ${info.watchlists}). ` +
        "Для демо-режима используется отдельная база data/sweep-demo.db."
    );
  }
  let ticks = 0;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
  };
  timer = setInterval(() => {
    try {
      // Весь тик — одна транзакция BEGIN IMMEDIATE: проверка отметки базы и записи
      // не могут разойтись с параллельным запуском боевого режима на том же файле.
      withTransaction(db, () => {
        assertDemoWritable(db);
        ticks++;
        const roll = rnd();
        const count = roll < 0.35 ? 0 : roll < 0.86 ? 1 : 2;
        if (count > 0) tickOnce(db, { count, rnd });

        if (ticks % 4 === 0) {
          const city = pickWeighted(CITIES, (c) => c.weight, rnd);
          const inserted = Number(getMeta(db, "inserted_since_sweep") ?? "0");
          setMeta(db, "inserted_since_sweep", "0");
          const blocked = rnd() < 0.02;
          recordSweep(db, {
            city: city.name,
            startedAt: Date.now(),
            durationMs: Math.round(900 + rnd() * 1800),
            fetched: blocked ? 0 : Math.round(12 + rnd() * 28),
            inserted,
            status: blocked ? "blocked" : "ok",
            note: blocked ? "HTTP 403 от источника — пауза и повтор позже" : "инкрементальный обход по новым"
          });
        }
        if (ticks % 120 === 0) pruneListings(db);
      });
    } catch (err) {
      if (err instanceof DemoWriteBlockedError) {
        // Владелец базы сменился (например, на этот файл стартовал боевой режим OLX):
        // останавливаем симулятор навсегда, чтобы не дописывать синтетику.
        stop();
        console.warn(`[simulator] демо-поток остановлен: ${err.message}`);
      } else {
        console.warn("[simulator] ошибка тика:", (err as Error).message);
      }
    }
  }, intervalMs);
  timer.unref?.();
  return { stop };
}

/** Детерминированный рой для тестов */
export const testRnd = seededRnd;
