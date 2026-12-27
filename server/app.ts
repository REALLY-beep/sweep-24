import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { getMeta, type Db } from "./db";
import { installApiAuth, isDirectLocalRequest, requestUserId } from "./apiAuth";
import { DEFAULT_PROFILE_ID, getUserProfile } from "./services/profiles";
import { TELEGRAM_META, TELEGRAM_TRANSFER_MAX_BYTES } from "../shared/telegram";
import { SYNC_MAX_BYTES } from "../shared/sync";
import {
  DeviceAuthError,
  createDeviceLinkRequest,
  exchangeDevicePairCode,
  listDevices,
  pollDeviceLink,
  revokeDevice,
  touchDeviceSync
} from "./services/deviceAuth";
import {
  SyncValidationError,
  exportSyncSnapshot,
  getSyncRevision,
  mergeAndApplySyncSnapshot,
  parseSyncSnapshot
} from "./services/sync";
import {
  SyncClientError,
  getSyncLocalStatus,
  pairSyncDevice,
  pollSyncLink,
  runSyncNow,
  saveSyncServerSettings,
  startSyncLink,
  unlinkSyncDevice
} from "./services/syncClient";
import {
  configureTelegramBot, createTelegramLink, disconnectTelegram, getTelegramStatus, registerTelegramCipher,
  removeTelegramConfiguration, setTelegramMiniAppUrl, type SecretCipher
} from "./services/telegramConnection";
import { exportTelegramTransfer, importTelegramTransfer, previewTelegramTransfer, TRANSFER_FILENAME } from "./services/telegramTransfer";
import { CITIES, MODELS } from "./domain/ontology";
import { parseQuery } from "./domain/normalize";
import { CONFIDENCE_LABELS, VERDICT_LABELS } from "./domain/valuation";
import { DemoWriteBlockedError } from "./domain/seed";
import { tickOnce } from "./ingest/simulator";
import rootPkg from "../package.json";
import { getAccessState, type AccessOptions } from "./services/capabilities";
import { getDiagnostics } from "./services/diagnostics";
import { WebUpdateChecker, type FetchLike as UpdateFetchLike } from "./services/updates";
import {
  getNotificationState,
  patchNotificationSettings,
  sendTestNotification
} from "./services/notifications";
import { getFastModeState, setFastModeEnabled } from "./services/fastMode";
import { isPaidActive } from "./services/subscriptions";
import { registerSubscriptionRoutes } from "./routes/subscriptionRoutes";
import { registerAdminRoutes } from "./routes/adminRoutes";
import { registerReportRoutes } from "./routes/reportRoutes";
import {
  MAX_WATCHLIST_QUERY_LENGTH,
  WatchlistLimitError,
  createWatchlist,
  deleteWatchlist,
  getAlerts,
  getCoverage,
  getListingDetail,
  getStats,
  getWatchlists,
  searchListings,
  updateListing,
  updateWatchlist,
  validateWatchlistName,
  validateWatchlistQuery
} from "./services/queries";
import { NOTIFICATION_LIMITS } from "../shared/notifications";
import type { ListingQuery, ListingStatus, Verdict } from "../shared/types";

export interface QueryCheckHookOptions {
  watchlistId?: number;
  queue?: boolean;
}

export interface QueryCheckHookResult {
  matched: number;
}

export interface AppOptions {
  secretCipher?: SecretCipher;
  telegramFetchImpl?: typeof fetch;
  /** Сетевой стек для клиента синхронизации с удалённым сервером (в тестах — подмена). */
  syncFetchImpl?: typeof fetch;
  /** Сетевой стек для проверки публичной страницы чека Kaspi (в тестах — подмена). */
  kaspiFetchImpl?: typeof fetch;
  /** Сетевой стек для проверки переводов USDT в сети TON (в тестах — подмена). */
  usdtFetchImpl?: typeof fetch;
  /** Необязательный ключ TON API (Bearer) для проверки USDT. */
  usdtApiKey?: string;
  onTelegramConfigChanged?: () => void | Promise<void>;
  /** Вызывается после сохранения переключателя fast-режима (runtime будит циклы и диспетчер). */
  onFastModeChanged?: () => void | Promise<void>;
  /** Вызывается после изменения подписки/бана из админ-API (runtime будит циклы, диспетчер и синк). */
  onSubscriptionChanged?: () => void | Promise<void>;
  db: Db;
  mode: "demo" | "olx";
  /**
   * Немедленная проверка поиска по тексту или одной модели после создания.
   * Ошибки и таймаут не должны ломать создание поиска.
   */
  checkQueryWatchlists?: (opts: QueryCheckHookOptions) => Promise<QueryCheckHookResult> | QueryCheckHookResult;
  /**
   * Разрешена ли ручная демо-генерация для этой базы. Runtime передаёт false,
   * если демо-база содержит боевые или неклассифицированные данные; по умолчанию true
   * (сама запись всё равно проверяет отметку базы внутри транзакции).
   */
  demoIngestAllowed?: boolean;
  /** Версия приложения для диагностики и проверки обновлений; по умолчанию — из package.json. */
  version?: string;
  /** Канал сборки (public/personal) для диагностики и /api/access; по умолчанию — из package.json. */
  channel?: AccessOptions["channel"];
  /** Режим доступа (beta/free/pro); по умолчанию beta — все реализованные возможности открыты. */
  accessLevel?: AccessOptions["level"];
  /** Момент запуска ядра (для отчёта «работает N минут»). */
  startedAt?: number;
  /** Путь к файлу базы (для проверки папки данных); ":memory:" или не задан — без проверки диска. */
  dbPath?: string;
  /** Сетевой стек для проверки релизов GitHub (в тестах — подмена; в Electron можно net.fetch). */
  updateFetchImpl?: UpdateFetchLike;
  /** Журнал ядра для безопасного аудита изменений поисков (без токенов и тел запросов). */
  log?: (message: string) => void;
  /** Часы для диагностики и кэша обновлений (для тестов). */
  now?: () => number;
}

const VALID_VERDICTS: Verdict[] = ["deal", "fair", "overpriced", "suspicious", "unknown"];
const VALID_STATUSES: ListingStatus[] = ["new", "contacted", "bought", "declined"];
const VALID_SORTS: NonNullable<ListingQuery["sort"]>[] = ["caught", "discount", "score", "price_asc", "price_desc"];
const LISTING_QUERY_KEYS = [
  "q",
  "verdict",
  "city",
  "model",
  "minDiscount",
  "minPrice",
  "maxPrice",
  "sort",
  "favorite",
  "alerted",
  "watchlistId",
  "status",
  "limit",
  "offset"
] as const;
const MAX_LISTING_LIMIT = 100;
const MAX_LISTING_OFFSET = 1_000_000_000;
const MAX_ALERTS_LIMIT = 100;
const MAX_PRICE_FILTER = 1e15;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** CSP для HTML-ответов; совпадает с мета-тегом, который Vite добавляет в production-сборку. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Скалярный query-параметр: повторённый (?q=a&q=b) или вложенный (?q[x]=1) отклоняется с 400. */
function scalarQuery(query: unknown, key: string): Parsed<string | undefined> {
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    return { ok: false, error: "Некорректная строка запроса" };
  }
  const raw = (query as Record<string, unknown>)[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, error: `Параметр ${key} должен быть указан один раз строкой` };
  return { ok: true, value: raw };
}

function parseIntegerParam(raw: string | undefined, key: string, def: number, min: number, max: number): Parsed<number> {
  if (raw === undefined || raw === "") return { ok: true, value: def };
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) return { ok: false, error: `Параметр ${key} должен быть целым числом` };
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, error: `Параметр ${key} вне допустимого диапазона (${min}..${max})` };
  }
  return { ok: true, value };
}

function parseNumberParam(
  raw: string | undefined,
  key: string,
  min: number,
  max: number
): Parsed<number | undefined> {
  if (raw === undefined || raw === "") return { ok: true, value: undefined };
  const text = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return { ok: false, error: `Параметр ${key} должен быть числом` };
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max) {
    return { ok: false, error: `Параметр ${key} вне допустимого диапазона` };
  }
  return { ok: true, value };
}

function parseFlagParam(raw: string | undefined, key: string): Parsed<boolean> {
  if (raw === undefined || raw === "" || raw === "0" || raw === "false") return { ok: true, value: false };
  if (raw === "1" || raw === "true") return { ok: true, value: true };
  return { ok: false, error: `Параметр ${key} должен быть 0, 1, true или false` };
}

/** Положительный целый id из параметра маршрута. */
function parseId(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const { db, mode } = opts;
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  registerTelegramCipher(db, opts.secretCipher);
  installApiAuth(app, db, opts.secretCipher, opts.now);
  // Глобальный обработчик ошибок не затрагивает telegram-плагин: у него свой setErrorHandler
  // (он маскирует фрагменты токена из ошибок разбора JSON).
  app.setErrorHandler((error, req, reply) => {
    const rawStatus = typeof error === "object" && error !== null && "statusCode" in error
      ? Number((error as { statusCode?: unknown }).statusCode)
      : 500;
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const route = req.routeOptions.url;
    if (status === 413) {
      return reply.code(413).send({
        error: route === "/api/sync" ? "Снимок синхронизации больше 2 МиБ" : "Тело запроса слишком большое"
      });
    }
    if (status === 400) {
      return reply.code(400).send({ error: "Некорректный JSON в теле запроса" });
    }
    if (status === 415) {
      return reply.code(415).send({ error: "Неподдерживаемый тип содержимого запроса" });
    }
    return reply.code(status).send({ error: status >= 500 ? "Внутренняя ошибка сервера" : "Некорректный запрос" });
  });
  const now = () => opts.now?.() ?? Date.now();
  const auditLog = opts.log ?? (() => undefined);
  /** Безопасное значение для журнала: без управляющих символов, с ограничением длины. */
  const logField = (value: unknown, max = 160): string => {
    const raw = Array.isArray(value) ? value.join(",") : typeof value === "string" ? value : "";
    return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  };
  /** Кто инициировал запрос: IP (с X-Forwarded-For при туннеле), Origin, User-Agent. Без токенов. */
  const requestActor = (req: FastifyRequest): string => {
    const remote = logField(req.ip ?? req.socket?.remoteAddress, 64) || "—";
    const forwarded = logField(req.headers["x-forwarded-for"], 96);
    const origin = logField(req.headers.origin, 120);
    const referer = logField(req.headers.referer, 160);
    const userAgent = logField(req.headers["user-agent"], 160);
    return [
      `ip=${remote}`,
      forwarded ? `xff=${forwarded}` : "",
      origin ? `origin=${origin}` : "",
      referer ? `referer=${referer}` : "",
      `ua=${userAgent || "—"}`
    ].filter(Boolean).join("; ");
  };
  const watchlistLabel = (name: unknown, query: unknown): string => {
    const q = logField(query, 120);
    const label = logField(name, 80) || q;
    return `«${label}»${q && label !== q ? ` (запрос «${q}»)` : ""}`;
  };
  // Защита публичного обмена кода из бота от перебора: код из 8 символов даёт 40 бит,
  // поэтому число попыток ограничено на клиента и суммарно за 10 минут (локальные запросы не считаются).
  const PAIR_LIMIT_WINDOW_MS = 10 * 60_000;
  const PAIR_LIMIT_PER_CLIENT = 30;
  const PAIR_LIMIT_GLOBAL = 300;
  const pairAttempts: { at: number; client: string }[] = [];
  const pairClientKey = (req: FastifyRequest): string => {
    const header = req.headers["x-forwarded-for"];
    const raw = Array.isArray(header) ? header.join(",") : header;
    if (typeof raw === "string") {
      const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1].slice(0, 64);
    }
    return String(req.socket?.remoteAddress ?? "unknown").slice(0, 64);
  };
  /** Возвращает Retry-After в секундах, если лимит попыток исчерпан, иначе null. */
  const checkPairRateLimit = (req: FastifyRequest): number | null => {
    if (isDirectLocalRequest(req)) return null;
    const at = now();
    const cutoff = at - PAIR_LIMIT_WINDOW_MS;
    const active = pairAttempts.filter((attempt) => attempt.at > cutoff);
    pairAttempts.length = 0;
    pairAttempts.push(...active);
    const client = pairClientKey(req);
    let mine = 0;
    let oldestMine: number | null = null;
    for (const attempt of pairAttempts) {
      if (attempt.client !== client) continue;
      mine++;
      if (oldestMine === null || attempt.at < oldestMine) oldestMine = attempt.at;
    }
    const retrySeconds = (oldest: number) =>
      Math.max(1, Math.ceil((oldest + PAIR_LIMIT_WINDOW_MS - at) / 1000));
    if (mine >= PAIR_LIMIT_PER_CLIENT) return retrySeconds(oldestMine ?? at);
    if (pairAttempts.length >= PAIR_LIMIT_GLOBAL) {
      const oldest = pairAttempts.reduce((min, attempt) => Math.min(min, attempt.at), at);
      return retrySeconds(oldest);
    }
    pairAttempts.push({ at, client });
    return null;
  };
  const sendLocalSyncError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof SyncClientError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof SyncValidationError) return reply.code(400).send({ error: err.message });
    throw err;
  };
  const sendDeviceError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof DeviceAuthError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof SyncValidationError) return reply.code(400).send({ error: err.message });
    throw err;
  };
  const emptyOrEmptyObject = (body: unknown): boolean =>
    body === undefined || (isRecord(body) && Object.keys(body).length === 0);
  const version = opts.version ?? rootPkg.version;
  const access = getAccessState({ level: opts.accessLevel, channel: opts.channel, version });
  const startedAt = opts.startedAt ?? Date.now();
  const updateChecker = new WebUpdateChecker({
    currentVersion: version,
    fetchImpl: opts.updateFetchImpl,
    now: opts.now
  });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    const contentType = String(reply.getHeader("content-type") ?? "");
    if (contentType.includes("text/html")) {
      // Telegram Web открывает Mini App во фрейме; локальный пульт по-прежнему запрещает встраивание.
      const mini = !isDirectLocalRequest(req) && !!getMeta(db, TELEGRAM_META.mini);
      if (mini) reply.removeHeader("X-Frame-Options");
      reply.header("Content-Security-Policy", mini
        ? CONTENT_SECURITY_POLICY.replace("frame-ancestors 'none'", "frame-ancestors https://web.telegram.org")
        : CONTENT_SECURITY_POLICY);
    }
    return payload;
  });

  app.register(async telegram => {
    const config = { secretCipher: opts.secretCipher, fetchImpl: opts.telegramFetchImpl, now: opts.now };
    const status = () => getTelegramStatus(db, opts.secretCipher, opts.now?.());
    const changed = async () => {
      await opts.onTelegramConfigChanged?.();
      return status();
    };
    function field(body: unknown, name: string) {
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !Object.hasOwn(body, name)) throw new Error();
      return (body as Record<string, unknown>)[name];
    }
    function empty(body: unknown) {
      if (body !== undefined && (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length)) {
        throw new Error();
      }
    }
    // Ошибка парсинга JSON может содержать фрагмент введённого токена.
    telegram.setErrorHandler((error, _req, reply) => {
      const large = error instanceof Error && "statusCode" in error && error.statusCode === 413;
      reply.code(large ? 413 : 400).send({ error: large ? "Файл больше 1 МиБ" : "Не удалось выполнить запрос Telegram" });
    });
    telegram.get("/status", async req => {
      const current = status();
      const scope = requestUserId(req, db);
      return scope === DEFAULT_PROFILE_ID ? current : {
        ...current,
        linked: current.configured && Boolean(getUserProfile(db, scope)?.chatId),
        linkedAt: null,
        pairing: null,
        lastError: null
      };
    });
    telegram.post("/configure", async (req, reply) => {
      const token = field(req.body, "token");
      if (typeof token !== "string") throw new Error();
      try {
        await configureTelegramBot(db, token, config);
      } catch {
        return reply.code(400).send({ error: "Проверьте токен, доступ к Telegram и защищённому хранилищу" });
      }
      return changed();
    });
    telegram.post("/link", async req => {
      empty(req.body);
      return createTelegramLink(db, config);
    });
    telegram.post("/disconnect", async req => {
      empty(req.body);
      disconnectTelegram(db, mode);
      return changed();
    });
    telegram.delete("/configuration", async req => {
      empty(req.body);
      removeTelegramConfiguration(db);
      return changed();
    });
    telegram.patch("/mini-app", async req => {
      const url = field(req.body, "url");
      if (url !== null && typeof url !== "string") throw new Error();
      setTelegramMiniAppUrl(db, url);
      return changed();
    });
    telegram.get("/export", async (req, reply) => {
      const file = exportTelegramTransfer(db, mode, opts.now?.(), requestUserId(req, db));
      reply.header("Content-Disposition", `attachment; filename="${TRANSFER_FILENAME}"`);
      return file;
    });
    const limit = { bodyLimit: TELEGRAM_TRANSFER_MAX_BYTES };
    telegram.post("/import/preview", limit, async req => previewTelegramTransfer(db, req.body, mode, requestUserId(req, db)));
    telegram.post("/import", limit, async req => importTelegramTransfer(db, req.body, mode, opts.now?.(), requestUserId(req, db)));
  }, { prefix: "/api/telegram" });

  app.get("/api/health", async () => ({ ok: true, mode, now: Date.now() }));

  // Нейтральная информация о режиме доступа и сборке: без оплаты, авторизации и ограничений.
  app.get("/api/access", async () => access);

  app.get("/api/diagnostics", async () =>
    getDiagnostics(db, {
      mode,
      version,
      channel: access.channel,
      accessLevel: access.level,
      startedAt,
      dbPath: opts.dbPath,
      now: opts.now?.()
    })
  );

  app.get("/api/updates", async (req, reply) => {
    const rawRefresh = scalarQuery(req.query, "refresh");
    if (!rawRefresh.ok) return reply.code(400).send({ error: rawRefresh.error });
    const refresh = parseFlagParam(rawRefresh.value, "refresh");
    if (!refresh.ok) return reply.code(400).send({ error: refresh.error });
    return updateChecker.get(refresh.value);
  });

  app.get("/api/meta", async () => ({
    mode,
    cities: CITIES.map((c) => ({ name: c.name, slug: c.slug, factor: c.factor })),
    models: MODELS.map((m) => ({
      key: m.key,
      name: m.name,
      brand: m.brand,
      releaseYear: m.releaseYear,
      storages: Object.keys(m.prices).map(Number).sort((a, b) => a - b)
    })),
    verdictLabels: VERDICT_LABELS,
    confidenceLabels: CONFIDENCE_LABELS
  }));

  app.get("/api/stats", async req => getStats(db, mode, opts.now?.(), requestUserId(req, db)));

  app.get("/api/listings", async (req, reply) => {
    const raw: Record<string, string | undefined> = {};
    for (const key of LISTING_QUERY_KEYS) {
      const parsed = scalarQuery(req.query, key);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      raw[key] = parsed.value;
    }

    const q = raw.q?.trim();
    if (q && q.length > MAX_WATCHLIST_QUERY_LENGTH) {
      return reply.code(400).send({ error: `Поисковая строка длиннее ${MAX_WATCHLIST_QUERY_LENGTH} символов` });
    }
    const city = raw.city?.trim();
    if (city && city.length > 120) return reply.code(400).send({ error: "Слишком длинное название города" });
    const model = raw.model?.trim();
    if (model && model.length > 120) return reply.code(400).send({ error: "Слишком длинный ключ модели" });

    let verdict: Verdict | "all" = "all";
    if (raw.verdict && raw.verdict !== "all") {
      if (!(VALID_VERDICTS as string[]).includes(raw.verdict)) {
        return reply.code(400).send({ error: "Неизвестный фильтр verdict" });
      }
      verdict = raw.verdict as Verdict;
    }

    let status: ListingStatus | undefined;
    if (raw.status && raw.status !== "") {
      if (!(VALID_STATUSES as string[]).includes(raw.status)) {
        return reply.code(400).send({ error: "Неизвестный статус объявления" });
      }
      status = raw.status as ListingStatus;
    }

    let sort: NonNullable<ListingQuery["sort"]> = "caught";
    if (raw.sort && raw.sort !== "") {
      if (!(VALID_SORTS as string[]).includes(raw.sort)) {
        return reply.code(400).send({ error: "Неизвестная сортировка" });
      }
      sort = raw.sort as NonNullable<ListingQuery["sort"]>;
    }

    const minDiscount = parseNumberParam(raw.minDiscount, "minDiscount", -1000, 1000);
    if (!minDiscount.ok) return reply.code(400).send({ error: minDiscount.error });
    const minPrice = parseNumberParam(raw.minPrice, "minPrice", 0, MAX_PRICE_FILTER);
    if (!minPrice.ok) return reply.code(400).send({ error: minPrice.error });
    const maxPrice = parseNumberParam(raw.maxPrice, "maxPrice", 0, MAX_PRICE_FILTER);
    if (!maxPrice.ok) return reply.code(400).send({ error: maxPrice.error });
    const favorite = parseFlagParam(raw.favorite, "favorite");
    if (!favorite.ok) return reply.code(400).send({ error: favorite.error });
    const alerted = parseFlagParam(raw.alerted, "alerted");
    if (!alerted.ok) return reply.code(400).send({ error: alerted.error });
    let watchlistId: number | undefined;
    if (raw.watchlistId !== undefined) {
      // Явно переданный пустой параметр (?watchlistId=) — ошибка, а не снятие фильтра.
      const wl = parseIntegerParam(raw.watchlistId, "watchlistId", 1, 1, Number.MAX_SAFE_INTEGER);
      if (!wl.ok || raw.watchlistId.trim() === "") {
        return reply.code(400).send({
          error: wl.ok ? "Параметр watchlistId должен быть целым числом" : wl.error
        });
      }
      watchlistId = wl.value;
    }
    const limit = parseIntegerParam(raw.limit, "limit", 30, 1, MAX_LISTING_LIMIT);
    if (!limit.ok) return reply.code(400).send({ error: limit.error });
    const offset = parseIntegerParam(raw.offset, "offset", 0, 0, MAX_LISTING_OFFSET);
    if (!offset.ok) return reply.code(400).send({ error: offset.error });

    const params: ListingQuery = {
      q: q || undefined,
      verdict,
      city: city || undefined,
      model: model || undefined,
      minDiscount: minDiscount.value,
      minPrice: minPrice.value,
      maxPrice: maxPrice.value,
      sort,
      favorite: favorite.value,
      alerted: alerted.value,
      watchlistId,
      status,
      limit: limit.value,
      offset: offset.value
    };
    return searchListings(db, params, requestUserId(req, db));
  });

  app.get("/api/listings/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const item = getListingDetail(db, id, requestUserId(req, db));
    if (!item) {
      return reply.code(404).send({ error: "Объявление не найдено" });
    }
    return item;
  });

  app.patch("/api/listings/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = req.body;
    for (const key of Object.keys(body)) {
      if (key !== "favorite" && key !== "status") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    const patch: { favorite?: boolean; status?: ListingStatus } = {};
    if ("favorite" in body) {
      if (typeof body.favorite !== "boolean") {
        return reply.code(400).send({ error: "Поле favorite должно быть boolean" });
      }
      patch.favorite = body.favorite;
    }
    if ("status" in body) {
      if (typeof body.status !== "string" || !(VALID_STATUSES as string[]).includes(body.status)) {
        return reply.code(400).send({ error: "Поле status должно быть одним из: new, contacted, bought, declined" });
      }
      patch.status = body.status as ListingStatus;
    }
    if (patch.favorite === undefined && patch.status === undefined) {
      return reply.code(400).send({ error: "Укажите хотя бы одно поле: favorite или status" });
    }
    const item = updateListing(db, id, patch, requestUserId(req, db));
    if (!item) {
      return reply.code(404).send({ error: "Объявление не найдено" });
    }
    return item;
  });

  app.post("/api/parse", async (req, reply) => {
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = req.body;
    if ("query" in body && body.query !== undefined && typeof body.query !== "string") {
      return reply.code(400).send({ error: "Поле query должно быть строкой" });
    }
    const raw = typeof body.query === "string" ? body.query : "";
    // Лимит длины применяется до нормализации — защита от перегрузки парсера
    if (raw.length > MAX_WATCHLIST_QUERY_LENGTH) {
      return reply.code(400).send({ error: `Запрос длиннее ${MAX_WATCHLIST_QUERY_LENGTH} символов` });
    }
    return { parsed: parseQuery(raw.replace(/\s+/g, " ").trim()) };
  });

  app.get("/api/watchlists", async req => ({ items: getWatchlists(db, requestUserId(req, db)) }));

  app.post("/api/watchlists", async (req, reply) => {
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const validated = validateWatchlistQuery(req.body.query);
    if (!validated.ok) return reply.code(400).send({ error: validated.error });
    if (req.body.notify !== undefined && typeof req.body.notify !== "boolean") {
      return reply.code(400).send({ error: "Поле notify должно быть boolean" });
    }
    let name: string | null | undefined;
    if ("name" in req.body) {
      const validatedName = validateWatchlistName(req.body.name);
      if (!validatedName.ok) return reply.code(400).send({ error: validatedName.error });
      name = validatedName.clean;
    }
    if (req.body.minDiscountPct !== undefined) {
      const value = req.body.minDiscountPct;
      if (
        value !== null &&
        (typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < NOTIFICATION_LIMITS.minDiscountMin ||
          value > NOTIFICATION_LIMITS.minDiscountMax)
      ) {
        return reply.code(400).send({
          error: `Поле minDiscountPct должно быть null или числом от ${NOTIFICATION_LIMITS.minDiscountMin} до ${NOTIFICATION_LIMITS.minDiscountMax}`
        });
      }
    }
    const scope = requestUserId(req, db);
    const res = createWatchlist(db, validated.clean, now(), {
      name,
      notify: req.body.notify as boolean | undefined,
      minDiscountPct: req.body.minDiscountPct as number | null | undefined
    }, scope);
    if (!res.ok) return reply.code(400).send({ error: res.error });
    auditLog(
      `[api] поиск создан: id=${res.data.watchlist.id} ` +
        `${watchlistLabel(res.data.watchlist.name, res.data.watchlist.query)}; ${requestActor(req)}`
    );
    let matched = 0;
    let watchlist = res.data.watchlist;
    if (
      !res.data.pausedByLimit &&
      opts.checkQueryWatchlists &&
      Array.isArray(watchlist.parsed.models) &&
      watchlist.parsed.models.length <= 1
    ) {
      try {
        const checked = await opts.checkQueryWatchlists({ watchlistId: watchlist.id, queue: false });
        const n = Number(checked?.matched ?? 0);
        matched = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
      } catch {
        matched = 0;
      }
      // Всегда обновляем DTO после проверки: currentMatches должен учесть и ретро-алерты,
      // и совпадения немедленной проверки (даже если matched оказался 0 или хук упал).
      watchlist = getWatchlists(db, scope).find((w) => w.id === watchlist.id) ?? watchlist;
    }
    return reply.code(201).send({ ...res.data, watchlist, matched });
  });

  app.patch("/api/watchlists/:id", async (req, reply) => {
    const id = parseId((req.params as { id?: unknown }).id);
    if (id === null) return reply.code(400).send({ error: "Некорректный id" });
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const allowed = new Set(["name", "active", "notify", "minDiscountPct"]);
    for (const key of Object.keys(req.body)) {
      if (!allowed.has(key)) return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
    }
    const patch: { name?: string | null; active?: boolean; notify?: boolean; minDiscountPct?: number | null } = {};
    if ("name" in req.body) {
      const validatedName = validateWatchlistName(req.body.name);
      if (!validatedName.ok) return reply.code(400).send({ error: validatedName.error });
      patch.name = validatedName.clean;
    }
    if ("active" in req.body) {
      if (typeof req.body.active !== "boolean") return reply.code(400).send({ error: "Поле active должно быть boolean" });
      patch.active = req.body.active;
    }
    if ("notify" in req.body) {
      if (typeof req.body.notify !== "boolean") return reply.code(400).send({ error: "Поле notify должно быть boolean" });
      patch.notify = req.body.notify;
    }
    if ("minDiscountPct" in req.body) {
      const value = req.body.minDiscountPct;
      if (
        value !== null &&
        (typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < NOTIFICATION_LIMITS.minDiscountMin ||
          value > NOTIFICATION_LIMITS.minDiscountMax)
      ) {
        return reply.code(400).send({
          error: `Поле minDiscountPct должно быть null или числом от ${NOTIFICATION_LIMITS.minDiscountMin} до ${NOTIFICATION_LIMITS.minDiscountMax}`
        });
      }
      patch.minDiscountPct = value as number | null;
    }
    if (Object.keys(patch).length === 0) {
      return reply.code(400).send({ error: "Укажите хотя бы одно поле: name, active, notify или minDiscountPct" });
    }
    try {
      if (!updateWatchlist(db, id, patch, requestUserId(req, db), now())) {
        return reply.code(404).send({ error: "Поиск не найден" });
      }
    } catch (err) {
      if (err instanceof WatchlistLimitError) {
        return reply.code(409).send({ error: err.message, code: err.code });
      }
      throw err;
    }
    return { ok: true };
  });

  app.get("/api/fast-mode", async req =>
    getFastModeState(db, process.env, requestUserId(req, db), now())
  );

  app.patch("/api/fast-mode", async (req, reply) => {
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const keys = Object.keys(req.body);
    if (keys.length !== 1 || keys[0] !== "enabled") {
      return reply.code(400).send({ error: "Ожидается только поле enabled (boolean)" });
    }
    if (typeof req.body.enabled !== "boolean") {
      return reply.code(400).send({ error: "Поле enabled должно быть boolean" });
    }
    const scope = requestUserId(req, db);
    if (!isPaidActive(db, scope, now())) {
      return reply.code(402).send({ error: "Fast-режим доступен на платном тарифе" });
    }
    setFastModeEnabled(db, req.body.enabled);
    await opts.onFastModeChanged?.();
    return getFastModeState(db, process.env, scope, now());
  });

  app.get("/api/notifications", async req => getNotificationState(db, mode, opts.now?.(), requestUserId(req, db)));

  app.patch("/api/notifications/settings", async (req, reply) => {
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const scope = requestUserId(req, db);
    const res = patchNotificationSettings(db, req.body, scope);
    if (!res.ok) return reply.code(400).send({ error: res.error });
    return getNotificationState(db, mode, opts.now?.(), scope);
  });

  app.post("/api/notifications/test", async (req, reply) => {
    if (req.body !== undefined && !isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    if (req.body && Object.keys(req.body).length > 0) {
      return reply.code(400).send({ error: "Тело запроса должно быть пустым" });
    }
    const res = await sendTestNotification(db, mode, opts.now?.(), opts.secretCipher, opts.telegramFetchImpl, requestUserId(req, db));
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return { ok: true };
  });

  app.delete("/api/watchlists/:id", async (req, reply) => {
    const id = parseId((req.params as { id?: unknown }).id);
    if (id === null) return reply.code(400).send({ error: "Некорректный id" });
    const scope = requestUserId(req, db);
    const existing = db
      .prepare("SELECT name, query FROM watchlists WHERE id = ? AND user_id = ?")
      .get(id, scope) as { name: string | null; query: string } | undefined;
    if (!deleteWatchlist(db, id, scope)) return reply.code(404).send({ error: "Поиск не найден" });
    auditLog(
      `[api] поиск удалён: id=${id} ${existing ? watchlistLabel(existing.name, existing.query) : "—"}; ${requestActor(req)}`
    );
    return { ok: true };
  });

  app.get("/api/alerts", async (req, reply) => {
    const rawLimit = scalarQuery(req.query, "limit");
    if (!rawLimit.ok) return reply.code(400).send({ error: rawLimit.error });
    const limit = parseIntegerParam(rawLimit.value, "limit", 24, 1, MAX_ALERTS_LIMIT);
    if (!limit.ok) return reply.code(400).send({ error: limit.error });
    return { items: getAlerts(db, limit.value, requestUserId(req, db)) };
  });

  app.get("/api/coverage", async req => getCoverage(db, mode, opts.now?.(), requestUserId(req, db)));

  app.post("/api/demo/tick", async (req, reply) => {
    if (mode !== "demo") {
      return reply.code(409).send({ error: "Демо-генератор недоступен в боевом режиме OLX" });
    }
    if (opts.demoIngestAllowed === false) {
      return reply.code(409).send({ error: "Демо-генератор отключён: база не предназначена для демо-режима" });
    }
    if (req.body !== undefined && !isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = (req.body ?? {}) as { count?: unknown };
    if (body.count !== undefined && (typeof body.count !== "number" || !Number.isFinite(body.count))) {
      return reply.code(400).send({ error: "Поле count должно быть числом" });
    }
    const count = Math.min(3, Math.max(1, Math.floor(Number(body.count ?? 1))));
    try {
      return tickOnce(db, { count });
    } catch (err) {
      if (err instanceof DemoWriteBlockedError) {
        return reply.code(409).send({ error: `Демо-генератор недоступен для этой базы: ${err.message}` });
      }
      throw err;
    }
  });

  // ---------------------------------------------------------------------------
  // Привязка устройств и синхронизация пользовательских данных с Telegram.
  // Публичные маршруты привязки (одноразовый код из deep-link бота + опрос).
  // ---------------------------------------------------------------------------

  app.post("/api/device-links", async (req, reply) => {
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = req.body;
    for (const key of Object.keys(body)) {
      if (key !== "name" && key !== "platform") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    if (body.platform !== undefined && typeof body.platform !== "string") {
      return reply.code(400).send({ error: "Поле platform должно быть строкой" });
    }
    try {
      const created = createDeviceLinkRequest(db, body.name, body.platform, {
        secretCipher: opts.secretCipher,
        now: now()
      });
      return reply.code(201).send(created);
    } catch (err) {
      return sendDeviceError(reply, err);
    }
  });

  // Публичный обмен кода из бота («Подключенные устройства») на device-токен пульта на ПК.
  app.post("/api/device-pair", async (req, reply) => {
    const retryAfter = checkPairRateLimit(req);
    if (retryAfter !== null) {
      return reply
        .code(429)
        .header("Retry-After", String(retryAfter))
        .send({ error: "Слишком много попыток подключения. Подождите несколько минут и получите новый код в боте." });
    }
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = req.body;
    for (const key of Object.keys(body)) {
      if (key !== "code" && key !== "name" && key !== "platform") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    if (typeof body.code !== "string") {
      return reply.code(400).send({ error: "Поле code должно быть строкой" });
    }
    if (body.name !== undefined && typeof body.name !== "string") {
      return reply.code(400).send({ error: "Поле name должно быть строкой" });
    }
    if (body.platform !== undefined && typeof body.platform !== "string") {
      return reply.code(400).send({ error: "Поле platform должно быть строкой" });
    }
    try {
      return exchangeDevicePairCode(db, body.code, body.name, body.platform, now());
    } catch (err) {
      return sendDeviceError(reply, err);
    }
  });

  app.post("/api/device-links/poll", async (req, reply) => {
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = req.body;
    for (const key of Object.keys(body)) {
      if (key !== "requestId" && key !== "pollToken") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    try {
      return pollDeviceLink(db, body.requestId, body.pollToken, now());
    } catch (err) {
      return sendDeviceError(reply, err);
    }
  });

  // Маршруты сервера синхронизации: только для запросов с валидным X-Sweep-Device.
  app.get("/api/sync", async (req, reply) => {
    if (!req.sweepDeviceId) {
      return reply.code(403).send({ error: "Доступно только привязанному устройству" });
    }
    const at = now();
    if (!isPaidActive(db, req.telegramUserId, at)) {
      return reply.code(402).send({ error: "Синхронизация доступна на платном тарифе" });
    }
    return {
      revision: getSyncRevision(db, req.telegramUserId),
      snapshot: exportSyncSnapshot(db, req.telegramUserId, at)
    };
  });

  app.post("/api/sync", { bodyLimit: SYNC_MAX_BYTES }, async (req, reply) => {
    if (!req.sweepDeviceId) {
      return reply.code(403).send({ error: "Доступно только привязанному устройству" });
    }
    if (!isPaidActive(db, req.telegramUserId, now())) {
      return reply.code(402).send({ error: "Синхронизация доступна на платном тарифе" });
    }
    if (!isRecord(req.body) || Object.keys(req.body).length !== 1 || !Object.hasOwn(req.body, "snapshot")) {
      return reply.code(400).send({ error: "Тело запроса должно содержать только поле snapshot" });
    }
    try {
      const snapshot = parseSyncSnapshot(req.body.snapshot);
      const at = now();
      const applied = mergeAndApplySyncSnapshot(db, snapshot, req.telegramUserId, at);
      touchDeviceSync(db, req.sweepDeviceId, at);
      return applied;
    } catch (err) {
      return sendDeviceError(reply, err);
    }
  });

  app.get("/api/devices", async (req, reply) => {
    if (!req.sweepDeviceId) {
      return reply.code(403).send({ error: "Доступно только привязанному устройству" });
    }
    return { items: listDevices(db, req.telegramUserId) };
  });

  app.delete("/api/devices/:id", async (req, reply) => {
    if (!req.sweepDeviceId) {
      return reply.code(403).send({ error: "Доступно только привязанному устройству" });
    }
    const { id } = req.params as { id: string };
    if (!revokeDevice(db, id, req.telegramUserId)) {
      return reply.code(404).send({ error: "Устройство не найдено" });
    }
    return { ok: true };
  });

  // Локальные маршруты пульта: управление привязкой и ручной запуск синхронизации.
  // Удалённые запросы к ним отсекает installApiAuth (403) и повторная проверка здесь.
  app.get("/api/sync/status", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    return getSyncLocalStatus(db, opts.secretCipher, now());
  });

  app.post("/api/sync/server", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    if (!isRecord(req.body) || Object.keys(req.body).length !== 1 || !Object.hasOwn(req.body, "url")) {
      return reply.code(400).send({ error: "Тело запроса должно содержать только поле url" });
    }
    try {
      return saveSyncServerSettings(db, req.body.url, { cipher: opts.secretCipher, now });
    } catch (err) {
      return sendLocalSyncError(reply, err);
    }
  });

  app.post("/api/sync/pair", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = req.body;
    for (const key of Object.keys(body)) {
      if (key !== "code" && key !== "url" && key !== "deviceName" && key !== "platform") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    if (typeof body.code !== "string") {
      return reply.code(400).send({ error: "Поле code должно быть строкой" });
    }
    if (body.url !== undefined && typeof body.url !== "string") {
      return reply.code(400).send({ error: "Поле url должно быть строкой" });
    }
    if (body.deviceName !== undefined && typeof body.deviceName !== "string") {
      return reply.code(400).send({ error: "Поле deviceName должно быть строкой" });
    }
    if (body.platform !== undefined && typeof body.platform !== "string") {
      return reply.code(400).send({ error: "Поле platform должно быть строкой" });
    }
    try {
      return await pairSyncDevice(db, {
        cipher: opts.secretCipher,
        fetchImpl: opts.syncFetchImpl,
        now,
        code: body.code,
        url: body.url,
        deviceName: body.deviceName,
        platform: body.platform
      });
    } catch (err) {
      return sendLocalSyncError(reply, err);
    }
  });

  app.post("/api/sync/link/start", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    if (req.body !== undefined && !isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== "deviceName" && key !== "platform") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    if (body.deviceName !== undefined && typeof body.deviceName !== "string") {
      return reply.code(400).send({ error: "Поле deviceName должно быть строкой" });
    }
    if (body.platform !== undefined && typeof body.platform !== "string") {
      return reply.code(400).send({ error: "Поле platform должно быть строкой" });
    }
    try {
      return await startSyncLink(db, {
        cipher: opts.secretCipher,
        fetchImpl: opts.syncFetchImpl,
        now,
        deviceName: body.deviceName,
        platform: body.platform
      });
    } catch (err) {
      return sendLocalSyncError(reply, err);
    }
  });

  app.post("/api/sync/link/poll", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    if (!emptyOrEmptyObject(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть пустым" });
    }
    try {
      return await pollSyncLink(db, {
        cipher: opts.secretCipher,
        fetchImpl: opts.syncFetchImpl,
        now
      });
    } catch (err) {
      return sendLocalSyncError(reply, err);
    }
  });

  app.delete("/api/sync/link", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    try {
      return unlinkSyncDevice(db, { cipher: opts.secretCipher, now });
    } catch (err) {
      return sendLocalSyncError(reply, err);
    }
  });

  app.post("/api/sync/run", async (req, reply) => {
    if (!isDirectLocalRequest(req)) return reply.code(403).send({ error: "Только с локального компьютера" });
    if (!emptyOrEmptyObject(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть пустым" });
    }
    try {
      return await runSyncNow(db, {
        cipher: opts.secretCipher,
        fetchImpl: opts.syncFetchImpl,
        now
      });
    } catch (err) {
      return sendLocalSyncError(reply, err);
    }
  });

  registerSubscriptionRoutes(app, {
    db,
    now,
    kaspiFetchImpl: opts.kaspiFetchImpl,
    usdtFetchImpl: opts.usdtFetchImpl,
    usdtApiKey: opts.usdtApiKey,
    onSubscriptionChanged: opts.onSubscriptionChanged
  });
  registerAdminRoutes(app, {
    db,
    now,
    onSubscriptionChanged: opts.onSubscriptionChanged
  });
  registerReportRoutes(app, {
    db,
    now,
    secretCipher: opts.secretCipher,
    telegramFetchImpl: opts.telegramFetchImpl
  });

  return app;
}
