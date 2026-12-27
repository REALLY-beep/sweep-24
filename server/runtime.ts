import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import fastifyStatic from "@fastify/static";
import { buildApp } from "./app";
import { createTelegramBot } from "./services/telegramBot";
import type { SecretCipher } from "./services/telegramConnection";
import { createSyncScheduler, type SyncSchedulerHandle } from "./services/syncClient";
import { getMeta, openDb, setMeta, withTransaction, type Db } from "./db";
import {
  DB_MODE_META_KEY,
  inspectDatabase,
  seedDemo,
  seedStarterWatchlists,
  type DatabaseInspection
} from "./domain/seed";
import { OlxKzAdapter, pollOlxOnce, type FetchLike, type OlxPollResult } from "./ingest/olx";
import { startSimulator, type SimulatorHandle } from "./ingest/simulator";
import rootPkg from "../package.json";
import type { AccessStateDTO } from "../shared/capabilities";
import { getAccessState, type AccessOptions } from "./services/capabilities";
import { createNotificationDispatcher, type NotificationDispatcher } from "./services/notifications";
import {
  FAST_NOTIFICATION_POLL_MS,
  FAST_OLX_POLL_MS,
  FAST_QUERY_FULL_MS,
  FAST_QUERY_POLL_MS,
  isFastModeEffective
} from "./services/fastMode";
import { sendTelegramMessage } from "./domain/telegram";
import {
  getDueSubscriptionReminders,
  getTariffSettings,
  markSubscriptionReminderSent,
  runSubscriptionMaintenance,
  type DueSubscriptionReminder
} from "./services/subscriptions";
import { pollPendingUsdtPayments } from "./services/payments";
import type { TariffSettings } from "../shared/subscription";
import {
  QUERY_CREATE_SCAN_MAX_PAGES,
  QUERY_WATCH_DEFAULT_INTERVAL_MS,
  checkQueryWatchlists,
  createQueryWatchLoop,
  loadQueryDeepOffsets,
  saveQueryDeepOffsets,
  type QueryWatchLoopHandle
} from "./services/queryWatch";
import type { FetchLike as UpdateFetchLike } from "./services/updates";

const QUERY_CREATE_CHECK_TIMEOUT_MS = 8_000;

export type IngestMode = "demo" | "olx";

/** Loopback-адреса, на которых пульт доступен только с этого компьютера. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"]);

/** Снимает квадратные скобки с IPv6-литерала: «[::1]» → «::1» (bind/listen ждут адрес без скобок). */
export function stripHostBrackets(host: string): string {
  const trimmed = host.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(stripHostBrackets(host).toLowerCase());
}

/** Хост для URL: IPv6-литералы заключаются в скобки, «any»-адреса заменяются на loopback. */
export function formatUrlHost(host: string): string {
  const h = stripHostBrackets(host).toLowerCase();
  if (h === "0.0.0.0" || h === "::" || h === "0:0:0:0:0:0:0:0") return "127.0.0.1";
  if (h === "0:0:0:0:0:0:0:1") return "[::1]";
  return h.includes(":") ? `[${h}]` : h;
}

export interface StartRadarOptions {
  secretCipher?: SecretCipher;
  telegramFetchImpl?: typeof fetch;
  /** Сетевой стек для синхронизации с удалённым сервером (в тестах — подмена). */
  syncFetchImpl?: typeof fetch;
  /** Сетевой стек для проверки публичной страницы чека Kaspi; по умолчанию opts.fetchImpl или fetch Node.js. */
  kaspiFetchImpl?: typeof fetch;
  /** Сетевой стек для проверки переводов USDT в сети TON (в тестах — подмена). */
  usdtFetchImpl?: typeof fetch;
  /** Необязательный ключ TON API (Bearer); по умолчанию из TONAPI_API_KEY. */
  usdtApiKey?: string;
  /** Интервал фоновой проверки USDT, мс; по умолчанию 10 000 (малые значения — для тестов). */
  usdtPollMs?: number;
  /** Интервал обслуживания подписок (напоминания, лимиты), мс; по умолчанию 60 000. */
  subscriptionMaintenanceMs?: number;
  /** Папка с .env и data/ по умолчанию (для настольного приложения — userData) */
  root?: string;
  /** Готовая сборка фронтенда; null — не раздавать статику */
  distDir?: string | null;
  /** Файл .env; false — не читать */
  envFile?: string | false;
  dbPath?: string;
  /** Отдельная база для демо-режима: настольное приложение держит демо и боевую базы раздельно */
  demoDbPath?: string;
  port?: number;
  host?: string;
  mode?: IngestMode;
  /** Режим, если он не задан в opts.mode и в INGEST_MODE (.env); по умолчанию demo */
  defaultMode?: IngestMode;
  tickMs?: number;
  /** Интервал опроса OLX в боевом режиме, мс (по умолчанию OLX_POLL_MS или 25 000) */
  olxPollMs?: number;
  /** Интервал целевых запросов OLX, мс (по умолчанию OLX_QUERY_MS или 5 минут). */
  olxQueryMs?: number;
  /** Сетевой стек для запросов к OLX (в Electron — net.fetch); по умолчанию fetch Node.js */
  fetchImpl?: FetchLike;
  /** Версия приложения для /api/diagnostics и /api/updates; по умолчанию — из package.json */
  version?: string;
  /** Канал сборки (public/personal) для /api/access и диагностики; по умолчанию — из package.json */
  channel?: AccessOptions["channel"];
  /** Режим доступа (beta/free/pro); по умолчанию beta — открыты все реализованные возможности */
  accessLevel?: AccessOptions["level"];
  /** Момент запуска ядра (мс); по умолчанию — время вызова startRadar */
  startedAt?: number;
  /** Сетевой стек для проверки обновлений на GitHub; по умолчанию fetch Node.js */
  updateFetchImpl?: UpdateFetchLike;
  log?: (message: string) => void;
}

export interface RadarInstance {
  db: Db;
  dbPath: string;
  host: string;
  port: number;
  url: string;
  mode: IngestMode;
  hasDist: boolean;
  channel: string;
  access: AccessStateDTO;
  /** Запущен ли конвейер сбора (демо-поток или опрос OLX.kz). */
  isIngestRunning: () => boolean;
  /** Запускает конвейер сбора отдельно от HTTP-ядра; повторный вызов безопасен. */
  startIngest: () => void;
  /** Останавливает конвейер сбора, не закрывая API и базу; повторный вызов безопасен. */
  stopIngest: () => Promise<void>;
  /** Полная остановка: конвейер сбора, HTTP-ядро и база данных. */
  close: () => Promise<void>;
}

/** Мини-загрузка .env без внешних зависимостей: уже заданные переменные окружения не перетираются. */
export function loadDotEnv(file: string): void {
  try {
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!m) continue;
      let value = m[2].trim();
      if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
  } catch {
    // .env необязателен
  }
}

function demoRefusalWarning(dbPath: string, info: DatabaseInspection): string {
  const tail =
    "Демо-данные не пересоздаются и симулятор не запускается, чтобы не потерять и не смешать их; " +
    "для чистого демо укажите отдельную базу (SWEEP_DEMO_DB) или запустите боевой режим INGEST_MODE=olx.";
  if (info.kind === "live") {
    return (
      `[sweep] ВНИМАНИЕ: в демо-базе ${dbPath} найдены боевые данные (боевые объявления: ${info.liveListings}, ` +
      `боевые записи журнала: ${info.liveCrawlRuns}, поиски: ${info.watchlists}). ${tail}`
    );
  }
  return (
    `[sweep] ВНИМАНИЕ: в демо-базе ${dbPath} найдены неклассифицированные пользовательские данные ` +
    `(объявления: ${info.listings}, в том числе боевые объявления: ${info.liveListings}, поиски: ${info.watchlists}, ` +
    `записи журнала: ${info.crawlRuns}). ${tail}`
  );
}

/**
 * Чистит данные прежней демо-версии при первом запуске боевого режима на той же базе:
 * синтетические объявления, их алерты и записи журнала обхода. Поиски пользователя сохраняются.
 */
function cleanupLegacyDemo(db: Db): { listings: number; alerts: number; runs: number } {
  const previousMarker = getMeta(db, DB_MODE_META_KEY);
  const alerts = Number(
    db.prepare("DELETE FROM alerts WHERE listing_id IN (SELECT id FROM listings WHERE source != 'olx')").run().changes
  );
  const listings = Number(db.prepare("DELETE FROM listings WHERE source != 'olx'").run().changes);
  const runs = Number(db.prepare("DELETE FROM crawl_runs WHERE source != 'olx'").run().changes);
  const removedOrphans = Number(db.prepare("DELETE FROM alerts WHERE listing_id NOT IN (SELECT id FROM listings)").run().changes);
  // Очередь уведомлений прежней демо-версии не должна пережить миграцию на боевую базу.
  db.prepare("DELETE FROM notifications WHERE listing_id NOT IN (SELECT id FROM listings)").run();
  db.prepare("DELETE FROM meta WHERE key IN ('seeded_at', 'last_tick_at', 'inserted_since_sweep', 'last_sweep_at')").run();
  // Счётчики совпадений пересчитываем по оставшимся боевым алертам только когда в базе
  // действительно были демо-данные (или она помечена как demo): синтетические совпадения
  // не должны оставаться в истории поисков после миграции. В чисто боевой базе
  // matches_total — пожизненный счётчик (алерты старше срока хранения уже удалены),
  // поэтому повторный запуск OLX его не трогает.
  if (alerts > 0 || removedOrphans > 0 || listings > 0 || runs > 0 || previousMarker === "demo") {
    db.prepare(
      "UPDATE watchlists SET matches_total = (SELECT COUNT(*) FROM alerts WHERE alerts.watchlist_id = watchlists.id)"
    ).run();
  }
  return { listings, alerts, runs };
}

/**
 * Готовит базу к боевому режиму OLX одной транзакцией: чистит демо-данные,
 * добавляет стартовые поиски и выставляет отметку olx. При сбое любого шага
 * база остаётся в прежнем состоянии (демо-данные и отметка не теряются).
 */
export function initializeOlxDatabase(db: Db): { removed: { listings: number; alerts: number; runs: number }; starters: number } {
  return withTransaction(db, () => {
    const removed = cleanupLegacyDemo(db);
    const starters = seedStarterWatchlists(db);
    setMeta(db, DB_MODE_META_KEY, "olx");
    return { removed, starters };
  });
}

interface OlxLoopHandle {
  start: () => void;
  stop: () => void;
  wake: () => void;
  whenIdle: () => Promise<void>;
}

export interface OlxLoopOptions {
  /** Текущее состояние fast-режима (читается после каждого прохода). */
  isFastMode?: () => boolean;
  /** Интервал опроса ленты в fast-режиме, мс (по умолчанию 12 000). */
  fastPollMs?: number;
}

/**
 * Последовательный цикл опроса OLX.kz: следующий запрос планируется только после завершения
 * предыдущего. При ошибке/блокировке — экспоненциальная пауза (Retry-After до 15 минут для
 * 403/429, до 5 минут для сетевых ошибок). Первый успешный опрос после каждого запуска
 * приложения запрашивает две страницы ленты (чтобы после паузы подхватить свежие лоты,
 * ушедшие глубже первой страницы), последующие — одну.
 * В fast-режиме успешные проходы идут чаще (fastPollMs), не меняя логику добора и бэкоффа.
 */
export function createOlxLoop(
  db: Db,
  adapter: OlxKzAdapter,
  pollMs: number,
  log: (message: string) => void,
  pageDelayMs = 1200,
  opts: OlxLoopOptions = {}
): OlxLoopHandle {
  const fastPollMs = Math.max(100, Math.round(Number.isFinite(opts.fastPollMs) && (opts.fastPollMs ?? 0) > 0 ? opts.fastPollMs! : 12_000));
  const isFastMode = opts.isFastMode ?? (() => false);
  let stopRequested = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abort: AbortController | null = null;
  let inFlight: Promise<void> | null = null;
  let failures = 0;
  let hadSuccess = false;
  let wakeRequested = false;
  // Двухстраничный добор выполняется один раз за запуск приложения, а не один раз за жизнь базы:
  // после долгой паузы свежие объявления могли уйти на вторую страницу ленты.
  let backfillDone = false;

  const schedule = (delay: number): void => {
    if (stopRequested) return;
    timer = setTimeout(() => {
      timer = null;
      startPoll();
    }, delay);
    timer.unref?.();
  };

  const runPoll = async (): Promise<void> => {
    const controller = new AbortController();
    abort = controller;
    let res: OlxPollResult | null = null;
    let failure: string | null = null;
    try {
      res = await pollOlxOnce(db, adapter, {
        signal: controller.signal,
        pages: backfillDone ? 3 : 2,
        stopAtKnownOffer: backfillDone,
        pageDelayMs,
        backfill: !backfillDone
      });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (stopRequested) return;

    const activePollMs = isFastMode() ? fastPollMs : pollMs;
    let delay = activePollMs;
    if (res && res.status === "ok") {
      const recovered = failures > 0;
      failures = 0;
      // Двухстраничный добор считается завершённым только после полного ответа:
      // если вторая страница не получена, следующий опрос повторит добор.
      if (!backfillDone && res.complete) backfillDone = true;
      if (!hadSuccess || recovered || res.inserted > 0) {
        log(`[sweep] OLX: ${res.note}`);
      }
      hadSuccess = true;
    } else {
      failures += 1;
      // Частичный обход мог что-то вставить — пригодится для журнала
      if (res && res.inserted > 0) hadSuccess = true;
      if (res && res.status === "blocked") {
        const backoff = res.retryAfterMs != null ? Math.max(activePollMs, res.retryAfterMs) : activePollMs * 2 ** Math.min(failures, 5);
        delay = Math.min(15 * 60_000, Math.round(backoff));
      } else {
        delay = Math.min(5 * 60_000, Math.round(activePollMs * 2 ** Math.min(failures, 5)));
      }
      const note = res ? res.note : `сбой опроса: ${failure ?? "неизвестная ошибка"}`;
      const sentence = /[.!?…]$/.test(note) ? note : `${note}.`;
      log(`[sweep] OLX (${res ? res.status : "error"}): ${sentence} Следующая попытка через ${Math.round(delay / 1000)} с.`);
    }
    if (wakeRequested) {
      wakeRequested = false;
      schedule(0);
    } else {
      schedule(delay);
    }
  };

  const startPoll = (): void => {
    if (stopRequested || inFlight) return;
    const task = runPoll().catch((err) => {
      if (!stopRequested) log(`[sweep] OLX: внутренняя ошибка цикла: ${err instanceof Error ? err.message : String(err)}`);
    });
    inFlight = task;
    void task.finally(() => {
      if (abort) abort = null;
      if (inFlight === task) inFlight = null;
    });
  };

  return {
    start: () => {
      startPoll();
    },
    stop: () => {
      stopRequested = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      abort?.abort();
    },
    wake: () => {
      if (stopRequested) return;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      wakeRequested = true;
      if (!inFlight) {
        wakeRequested = false;
        startPoll();
      }
    },
    whenIdle: async () => {
      const task = inFlight;
      if (!task) return;
      // Ждём завершения текущего опроса не дольше 1,5 с, чтобы успеть закрыть базу без гонок
      await Promise.race([
        task.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          t.unref?.();
        })
      ]);
    }
  };
}

const SUBSCRIPTION_MAINTENANCE_INTERVAL_MS = 60_000;
const USDT_POLL_DEFAULT_MS = 10_000;

interface UsdtWatcherHandle {
  start: () => void;
  wake: () => void;
  stop: () => void;
  whenIdle: () => Promise<void>;
}

/**
 * Фоновый опрос USDT (TON): без pending-счетов не ходит в сеть, после активации
 * вызывает onActivated (runtime будит циклы, диспетчер и синхронизацию).
 * stop() отменяет запрос, whenIdle() ждёт завершения до закрытия базы.
 */
function createUsdtWatcher(
  db: Db,
  opts: {
    pollMs: number;
    fetchImpl?: typeof fetch;
    apiKey?: string;
    log: (message: string) => void;
    onActivated: () => void;
  }
): UsdtWatcherHandle {
  const pollMs = Math.max(10, Math.round(opts.pollMs));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let abort: AbortController | null = null;
  let wakeRequested = false;
  let lastError: string | null = null;

  const schedule = (delay: number): void => {
    if (stopped) return;
    timer = setTimeout(run, delay);
    timer.unref?.();
  };

  const run = (): void => {
    if (stopped || inFlight) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const controller = new AbortController();
    abort = controller;
    const task = (async () => {
      try {
        const activated = await pollPendingUsdtPayments(db, {
          fetchImpl: opts.fetchImpl,
          apiKey: opts.apiKey,
          signal: controller.signal
        });
        if (stopped) return;
        if (lastError) {
          lastError = null;
          opts.log("[sweep] USDT: связь с TON API восстановлена");
        }
        if (activated.length > 0) {
          opts.log(`[sweep] USDT: получена оплата, активирована подписка (платежей: ${activated.length})`);
          try {
            opts.onActivated();
          } catch {
            // хук пробуждения не должен ломать цикл опроса
          }
        }
      } catch (err) {
        if (stopped || controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        if (message !== lastError) {
          lastError = message;
          opts.log(`[sweep] USDT: не удалось проверить оплату: ${message}`);
        }
      }
    })().finally(() => {
      if (abort === controller) abort = null;
      if (inFlight === task) inFlight = null;
      if (stopped) return;
      if (wakeRequested) {
        wakeRequested = false;
        schedule(0);
      } else {
        schedule(pollMs);
      }
    });
    inFlight = task;
  };

  return {
    start: () => {
      if (!stopped && !inFlight && !timer) run();
    },
    wake: () => {
      if (stopped) return;
      wakeRequested = true;
      if (inFlight) return;
      wakeRequested = false;
      run();
    },
    stop: () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      abort?.abort();
    },
    whenIdle: async () => {
      const task = inFlight;
      if (!task) return;
      await task.catch(() => undefined);
    }
  };
}

function formatKztAmount(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** Текст напоминания об окончании подписки (цены и срок — из актуального тарифа). */
function formatSubscriptionReminder(reminder: DueSubscriptionReminder, tariff: TariffSettings): string {
  // Казахстан — UTC+5 круглый год: дата окончания не зависит от часового пояса машины.
  const date = new Date(reminder.expiresAt + 5 * 3600 * 1000);
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const until = `${day}.${month}.${date.getUTCFullYear()}`;
  return [
    "⏳ <b>Подписка SWEEP (24) скоро закончится</b>",
    "",
    `Осталось дней: <b>${reminder.daysLeft}</b> · до ${until}.`,
    `Продление вручную: ${tariff.starsAmount} ⭐ или ${formatKztAmount(tariff.kaspiAmountKzt)} ₸ за ${tariff.durationDays} дн.`,
    "Автопродления нет. После окончания данные сохранятся, платные функции отключатся, а активным останется один поиск."
  ].join("\n");
}

/**
 * Запускает ядро SWEEP (24): SQLite, API, раздачу интерфейса и конвейер ingest.
 * Используется и CLI-сервером (server/index.ts), и настольным приложением (desktop/main.cjs).
 */
export async function startRadar(opts: StartRadarOptions = {}): Promise<RadarInstance> {
  const root = path.resolve(opts.root ?? process.cwd());
  const log = opts.log ?? ((message: string) => console.log(message));
  const startedAt = opts.startedAt ?? Date.now();
  const version = opts.version ?? rootPkg.version;
  const access = getAccessState({ level: opts.accessLevel, channel: opts.channel, version });

  if (opts.envFile !== false) {
    loadDotEnv(opts.envFile ?? path.join(root, ".env"));
  }

  const port = opts.port ?? (Number(process.env.PORT ?? "8790") || 8790);
  const host = stripHostBrackets(opts.host ?? process.env.HOST ?? "127.0.0.1") || "127.0.0.1";
  if (!isLoopbackHost(host)) {
    log(
      `[sweep] ВНИМАНИЕ: HOST=${host} — сервер слушает не только loopback и доступен другим устройствам в сети. ` +
        "В пульте нет авторизации: не открывайте порт в интернет без обратного прокси и дополнительной защиты."
    );
  }
  const envMode = process.env.INGEST_MODE;
  const mode: IngestMode =
    opts.mode ?? (envMode === "olx" ? "olx" : envMode === "demo" ? "demo" : opts.defaultMode ?? "demo");
  const rawTick = Number(process.env.DEMO_TICK_MS ?? "4000");
  const tickMs = opts.tickMs ?? Math.max(1500, Number.isFinite(rawTick) && rawTick > 0 ? rawTick : 4000);
  // У боевого и демо-режимов разные базы по умолчанию: переключение INGEST_MODE не должно
  // пересобирать или затирать боевую data/sweep.db. Явно заданные SWEEP_DB/opts.dbPath
  // сохраняют прежнее поведение (один путь для обоих режимов), если не задан demoDbPath/SWEEP_DEMO_DB.
  const explicitDb = opts.dbPath ?? (process.env.SWEEP_DB || undefined);
  const baseDbPath = explicitDb ?? path.join(root, "data", "sweep.db");
  const demoDbPath =
    opts.demoDbPath ??
    (process.env.SWEEP_DEMO_DB || undefined) ??
    (explicitDb ? baseDbPath : path.join(root, "data", "sweep-demo.db"));
  const dbPath = mode === "demo" ? demoDbPath : baseDbPath;
  const rawDistDir = opts.distDir === undefined ? path.join(root, "dist") : opts.distDir;
  const distDir = rawDistDir ? path.resolve(rawDistDir) : null;

  const db = openDb(dbPath);
  let demoIngestAllowed = mode === "demo";
  if (mode === "olx") {
    const { removed, starters } = initializeOlxDatabase(db);
    const notes: string[] = [`база ${dbPath}`];
    if (removed.listings > 0 || removed.runs > 0) {
      notes.push(`удалены демо-данные прежней версии: объявлений ${removed.listings}, записей журнала ${removed.runs}`);
    }
    if (starters > 0) notes.push(`добавлены стартовые поиски: ${starters}`);
    log(`[sweep] боевой режим OLX: ${notes.join("; ")}`);
  } else {
    const info = inspectDatabase(db);
    if (info.kind === "empty") {
      const res = seedDemo(db);
      log(`[sweep] демо-база создана: ${res.listings} объявлений, ${res.watchlists} поисков, ${res.alerts} алертов`);
    } else if (info.kind === "demo") {
      // Демо-база прежней версии без отметки в meta — закрепляем назначение базы.
      if (info.marker !== "demo") {
        const marked = withTransaction(db, () => {
          const fresh = inspectDatabase(db);
          if (fresh.kind !== "demo") return false;
          if (fresh.marker !== "demo") setMeta(db, DB_MODE_META_KEY, "demo");
          return true;
        });
        if (!marked) {
          demoIngestAllowed = false;
          log(demoRefusalWarning(dbPath, inspectDatabase(db)));
        }
      }
    } else {
      // Боевая или неклассифицированная база: не пересоздаём её и не запускаем
      // синтетический поток, чтобы не потерять и не смешать пользовательские данные.
      demoIngestAllowed = false;
      log(demoRefusalWarning(dbPath, info));
    }
  }

  // Стартовое обслуживание подписок: лишние активные поиски free-профилей ставятся
  // на паузу, зависшие pending-уведомления без оплаты переводятся в skipped.
  runSubscriptionMaintenance(db, Date.now());

  const olxAdapter = mode === "olx" ? new OlxKzAdapter({ fetchImpl: opts.fetchImpl }) : null;
  // Проверка публичной страницы Kaspi идёт через сетевой стек приложения (в настольном —
  // Chromium net.fetch из opts.fetchImpl), а без него — обычным fetch Node.js.
  const kaspiFetchImpl: typeof fetch =
    opts.kaspiFetchImpl ?? (opts.fetchImpl as unknown as typeof fetch | undefined) ?? fetch;
  const usdtApiKey = opts.usdtApiKey ?? process.env.TONAPI_API_KEY;
  const rawUsdtPoll = Number(process.env.USDT_POLL_MS ?? "10000");
  const usdtPollMs = Math.max(
    10,
    Math.trunc(
      Number.isFinite(opts.usdtPollMs) && (opts.usdtPollMs ?? 0) > 0
        ? opts.usdtPollMs!
        : Number.isFinite(rawUsdtPoll) && rawUsdtPoll > 0
          ? rawUsdtPoll
          : USDT_POLL_DEFAULT_MS
    )
  );

  let bot: ReturnType<typeof createTelegramBot> | undefined;
  let notifications: NotificationDispatcher | null = null;
  let syncScheduler: SyncSchedulerHandle | null = null;
  let usdtWatcher: UsdtWatcherHandle | null = null;
  let wakeLoops: (() => void) | null = null;
  let generation = 0;
  const onFastModeChanged = () => {
    // Пересчитываем интервалы на лету: будим циклы OLX и диспетчер без перезапуска ядра.
    wakeLoops?.();
    notifications?.wake();
  };
  const onSubscriptionChanged = () => {
    // После ручной выдачи/отзыва/бана/одобрения чека будим все фоновые контуры.
    wakeLoops?.();
    notifications?.wake();
    syncScheduler?.wake();
    usdtWatcher?.wake();
  };
  const restartBot = async () => {
    const current = ++generation;
    bot?.stop();
    await bot?.whenIdle();
    if (closed || current !== generation) return;
    bot = createTelegramBot(db, {
      mode,
      log,
      secretCipher: opts.secretCipher,
      fetchImpl: opts.telegramFetchImpl,
      kaspiFetchImpl,
      usdtFetchImpl: opts.usdtFetchImpl,
      usdtApiKey,
      onFastModeChanged,
      onSubscriptionChanged
    });
    bot.start();
  };
  const app = buildApp({
    secretCipher: opts.secretCipher,
    telegramFetchImpl: opts.telegramFetchImpl,
    syncFetchImpl: opts.syncFetchImpl,
    kaspiFetchImpl,
    usdtFetchImpl: opts.usdtFetchImpl,
    usdtApiKey,
    onTelegramConfigChanged: restartBot,
    onFastModeChanged,
    onSubscriptionChanged,
    db,
    mode,
    demoIngestAllowed,
    version,
    channel: access.channel,
    accessLevel: access.level,
    startedAt,
    dbPath,
    updateFetchImpl: opts.updateFetchImpl,
    log,
    checkQueryWatchlists: olxAdapter
      ? async ({ watchlistId }) => {
          // Немедленная проверка при создании поиска ограничена по времени:
          // UI ждёт ответ не дольше 12 с, а ошибка/таймаут не должны ломать создание.
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve(null);
            }, QUERY_CREATE_CHECK_TIMEOUT_MS);
            timer.unref?.();
          });
          try {
            const res = await Promise.race([
              checkQueryWatchlists(db, olxAdapter, {
                watchlistId,
                queue: false,
                signal: controller.signal,
                includeCatalog: true,
                scanPages: QUERY_CREATE_SCAN_MAX_PAGES,
                deadline: Date.now() + QUERY_CREATE_CHECK_TIMEOUT_MS - 800
              }),
              timeout
            ]);
            if (res) {
              // Продолжение глубокого обхода (если поиск не успел прочитать все страницы)
              // сохраняем для фонового цикла, чтобы он не начинал со второй страницы заново.
              const result = watchlistId === undefined
                ? undefined
                : res.results.find((r) => r.watchlistId === watchlistId);
              if (result && watchlistId !== undefined) {
                const offsets = loadQueryDeepOffsets(db);
                if (result.nextOffset !== undefined) {
                  if (offsets.get(watchlistId) !== result.nextOffset) {
                    offsets.set(watchlistId, result.nextOffset);
                    saveQueryDeepOffsets(db, offsets);
                  }
                } else if (result.complete && offsets.has(watchlistId)) {
                  offsets.delete(watchlistId);
                  saveQueryDeepOffsets(db, offsets);
                }
              }
            }
            return { matched: res ? res.matched : 0 };
          } catch {
            return { matched: 0 };
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      : undefined
  });
  const hasDist = Boolean(distDir) && fs.existsSync(path.join(distDir as string, "index.html"));
  if (hasDist && distDir) {
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: "/",
      // Хэшированные ассеты неизменны — кэшируем их надолго. index.html и SPA-fallback
      // должны ревалидироваться, чтобы новая сборка подхватывалась сразу.
      // cacheControl выключен, чтобы заголовок ниже не перезаписывался значением send.
      cacheControl: false,
      // Сжатые .br/.gz рядом с файлами готовит vite.config.ts: меньше трафика в туннеле.
      preCompressed: true,
      setHeaders(res, filePath) {
        const relative = path.relative(distDir, filePath).split(path.sep).join("/");
        res.setHeader("Vary", "Accept-Encoding");
        if (relative.startsWith("assets/")) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (relative === "index.html" || relative.endsWith(".html")) {
          res.setHeader("Cache-Control", "no-cache");
        } else {
          // theme-init.js, favicon.ico, console-shot.png — нехэшированные файлы.
          res.setHeader("Cache-Control", "public, max-age=3600");
        }
      }
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) {
        return reply.code(404).send({ error: "Метод API не найден" });
      }
      if (req.url.startsWith("/assets/")) {
        return reply.code(404).type("text/plain; charset=utf-8").send("Файл не найден");
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return reply.code(405).send({ error: "Метод не поддерживается" });
      }
      return reply.type("text/html; charset=utf-8").sendFile("index.html");
    });
  } else {
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) {
        return reply.code(404).send({ error: "Метод API не найден" });
      }
      return reply.code(404).type("text/plain; charset=utf-8").send("Сборка интерфейса не найдена — запустите npm run build");
    });
  }

  // Жизненный цикл ядра и конвейера сбора разделён: HTTP-ядро и база живут отдельно
  // от ingest. ingest запускается после начала прослушивания порта, останавливается
  // независимо (stopIngest) и может быть запущен снова (startIngest), пока ядро открыто.
  // В настольном приложении на этом разделении держится фоновый режим: закрытие окна
  // прячет его в трей, ядро и ingest продолжают работать, а close() останавливает всё
  // при явном выходе.
  let closed = false;
  let ingestRunning = false;
  let ingestStart: (() => void) | null = null;
  let ingestStop: (() => void) | null = null;
  let ingestSettle: (() => Promise<void>) | null = null;

  if (mode === "demo") {
    if (demoIngestAllowed) {
      let simulator: SimulatorHandle | null = null;
      ingestStart = () => {
        simulator = startSimulator(db, tickMs);
        log(`[sweep] режим DEMO: синтетический поток каждые ${tickMs} мс (это не реальные объявления OLX.kz)`);
      };
      ingestStop = () => {
        simulator?.stop();
        simulator = null;
      };
    }
  } else {
    const adapter = olxAdapter ?? new OlxKzAdapter({ fetchImpl: opts.fetchImpl });
    const rawPoll = Number(process.env.OLX_POLL_MS ?? "25000");
    const pollMs = Math.max(10_000, opts.olxPollMs ?? (Number.isFinite(rawPoll) && rawPoll > 0 ? rawPoll : 25_000));
    const rawQueryPoll = Number(process.env.OLX_QUERY_MS ?? "300000");
    const queryPollMs = Math.max(
      1000,
      opts.olxQueryMs ??
        (Number.isFinite(rawQueryPoll) && rawQueryPoll > 0 ? rawQueryPoll : QUERY_WATCH_DEFAULT_INTERVAL_MS)
    );
    let loop: OlxLoopHandle | null = null;
    let queryLoop: QueryWatchLoopHandle | null = null;
    ingestStart = () => {
      const isFastMode = () => isFastModeEffective(db);
      loop = createOlxLoop(db, adapter, pollMs, log, 1200, {
        isFastMode,
        fastPollMs: FAST_OLX_POLL_MS
      });
      queryLoop = createQueryWatchLoop(db, adapter, queryPollMs, log, {
        isFastMode,
        fastIntervalMs: FAST_QUERY_POLL_MS,
        fastFullScanMs: FAST_QUERY_FULL_MS
      });
      wakeLoops = () => {
        loop?.wake();
        queryLoop?.wake();
      };
      const fastNote = isFastMode()
        ? `; fast-режим: лента каждые ${Math.round(FAST_OLX_POLL_MS / 1000)} с, первый проход поисков каждые ${Math.round(FAST_QUERY_POLL_MS / 1000)} с, полный обход раз в ${Math.round(FAST_QUERY_FULL_MS / 60_000)} мин`
        : "";
      log(
        `[sweep] режим OLX: реальные объявления OLX.kz (JSON API), опрос каждые ${Math.round(pollMs / 1000)} с, свежесть до ${adapter.freshnessHours} ч; целевые поиски — каждые ${Math.round(queryPollMs / 1000)} с${fastNote}`
      );
      loop.start();
      queryLoop.start();
    };
    ingestStop = () => {
      loop?.stop();
      queryLoop?.stop();
    };
    ingestSettle = async () => {
      await Promise.all([loop?.whenIdle(), queryLoop?.whenIdle()]);
    };
  }

  const startIngest = () => {
    if (closed || ingestRunning || !ingestStart) return;
    ingestRunning = true;
    try {
      ingestStart();
    } catch (err) {
      ingestRunning = false;
      // Частично запущенный конвейер (например, если упал log или loop.start) не должен остаться работать.
      ingestStop?.();
      throw err;
    }
  };

  const stopIngest = async () => {
    if (!ingestRunning) return;
    ingestRunning = false;
    ingestStop?.();
    if (ingestSettle) await ingestSettle();
  };

  // Периодическое обслуживание подписок: лимиты free-профилей, истечение доступа
  // и напоминания об окончании (Telegram). Таймер не держит процесс; close() отменяет
  // текущую отправку и дожидается её до закрытия базы.
  const maintenanceIntervalMs = Math.max(
    1000,
    Number.isFinite(opts.subscriptionMaintenanceMs) && (opts.subscriptionMaintenanceMs ?? 0) > 0
      ? Math.trunc(opts.subscriptionMaintenanceMs as number)
      : SUBSCRIPTION_MAINTENANCE_INTERVAL_MS
  );
  let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  let maintenanceTask: Promise<void> | null = null;
  let maintenanceAbort: AbortController | null = null;
  let maintenanceClosed = false;
  const failedReminders = new Set<string>();

  const dispatchSubscriptionReminders = async (at: number, signal: AbortSignal): Promise<void> => {
    const due = getDueSubscriptionReminders(db, at);
    if (due.length === 0) return;
    const tariff = getTariffSettings(db);
    for (const reminder of due) {
      if (signal.aborted) return;
      const key = `${reminder.userId}:${reminder.periodEnd}`;
      if (failedReminders.has(key)) continue;
      const result = await sendTelegramMessage(formatSubscriptionReminder(reminder, tariff), {
        db,
        demo: mode === "demo",
        secretCipher: opts.secretCipher,
        fetchImpl: opts.telegramFetchImpl,
        userId: reminder.userId,
        maxAttempts: 1,
        signal
      });
      if (result.ok) {
        markSubscriptionReminderSent(db, reminder.userId, reminder.periodEnd, at);
        continue;
      }
      // Постоянная ошибка (например, пользователь заблокировал бота) не должна
      // превращаться в вечный цикл отправок; временную ошибку повторим на следующем тике.
      if (!result.retryable) failedReminders.add(key);
      log(`[sweep] напоминание о подписке не отправлено (${reminder.userId}): ${result.error ?? "ошибка Telegram"}`);
    }
  };

  const runSubscriptionTick = (): void => {
    if (closed || maintenanceClosed || maintenanceTask) return;
    const abort = new AbortController();
    maintenanceAbort = abort;
    const task = (async () => {
      try {
        const at = Date.now();
        runSubscriptionMaintenance(db, at);
        await dispatchSubscriptionReminders(at, abort.signal);
      } catch (err) {
        log(`[sweep] обслуживание подписок: ${err instanceof Error ? err.message : String(err)}`);
      }
    })().finally(() => {
      if (maintenanceAbort === abort) maintenanceAbort = null;
      if (maintenanceTask === task) maintenanceTask = null;
    });
    maintenanceTask = task;
  };

  const startSubscriptionMaintenance = (): void => {
    if (maintenanceClosed) return;
    runSubscriptionTick();
    maintenanceTimer = setInterval(runSubscriptionTick, maintenanceIntervalMs);
    maintenanceTimer.unref?.();
  };

  const stopSubscriptionMaintenance = async (): Promise<void> => {
    maintenanceClosed = true;
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
    maintenanceAbort?.abort();
    await maintenanceTask?.catch(() => undefined);
    maintenanceTask = null;
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    bot?.stop();
    notifications?.stop();
    syncScheduler?.stop();
    usdtWatcher?.stop();
    await stopSubscriptionMaintenance();
    await usdtWatcher?.whenIdle();
    usdtWatcher = null;
    await bot?.whenIdle();
    await notifications?.whenIdle();
    await syncScheduler?.whenIdle();
    syncScheduler = null;
    notifications = null;
    await stopIngest();
    // Если запуск ingest завершился ошибкой, stopIngest уже вызван в catch — всё равно ждём завершения опроса.
    if (ingestSettle) await ingestSettle();
    await app.close().catch(() => undefined);
    try {
      db.close();
    } catch {
      // уже закрыта
    }
  };

  try {
    await app.listen({ port, host });
  } catch (err) {
    await close();
    throw err;
  }

  const address = app.server.address() as AddressInfo | null;
  const actualPort = address?.port ?? port;
  const url = `http://${formatUrlHost(host)}:${actualPort}`;
  // Сначала начинаем слушать порт, и только потом запускаем конвейер ingest.
  // Если запуск конвейера не удался, корректно закрываем ядро и базу.
  try {
    await restartBot();
    startIngest();
  } catch (err) {
    await close();
    throw err;
  }
  // Очередь уведомлений живёт отдельно от ingest: она дочитывает накопленные
  // сигналы даже после остановки сбора, но останавливается до закрытия базы.
  notifications = createNotificationDispatcher(db, {
    mode,
    log,
    secretCipher: opts.secretCipher,
    fetchImpl: opts.telegramFetchImpl,
    isFastMode: () => isFastModeEffective(db),
    fastIntervalMs: FAST_NOTIFICATION_POLL_MS
  });
  notifications.start();
  // Автосинк запускается после ядра: таймер не держит процесс, а stop() в close()
  // отменяет текущий запрос и дожидается завершения до закрытия базы.
  syncScheduler = createSyncScheduler(db, {
    cipher: opts.secretCipher,
    fetchImpl: opts.syncFetchImpl,
    log
  });
  syncScheduler.start();
  // Фоновая проверка USDT (TON): без pending-счетов в TON API не ходит.
  usdtWatcher = createUsdtWatcher(db, {
    pollMs: usdtPollMs,
    fetchImpl: opts.usdtFetchImpl,
    apiKey: usdtApiKey,
    log,
    onActivated: () => {
      wakeLoops?.();
      notifications?.wake();
      syncScheduler?.wake();
    }
  });
  usdtWatcher.start();
  startSubscriptionMaintenance();
  log(`[sweep] ядро запущено: ${url}${hasDist ? "" : " (сборка веба не найдена)"}`);

  return {
    db,
    dbPath,
    host,
    port: actualPort,
    url,
    mode,
    hasDist,
    channel: access.channel,
    access,
    isIngestRunning: () => ingestRunning && !closed,
    startIngest,
    stopIngest,
    close
  };
}
