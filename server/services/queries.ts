import type { Db } from "../db";
import { getListingPriceHistory, getListingRow, withTransaction, type ListingRow } from "../db";
import type {
  AlertDTO,
  CoverageCityDTO,
  CoverageDTO,
  CrawlRunDTO,
  ListingDTO,
  ListingDetailDTO,
  ListingQuery,
  ListingStatus,
  ListingsResponse,
  ParsedQuery,
  PriceHistoryPointDTO,
  StatsDTO,
  Verdict,
  WatchlistDTO
} from "../../shared/types";
import { CITIES, SEARCH_SYNONYM_GROUPS, cityByName } from "../domain/ontology";
import { matchListing } from "../domain/matcher";
import { DEFAULT_PROFILE_ID, resolveUserId } from "./profiles";
import { parseQuery } from "../domain/normalize";
import { getNotificationStatus } from "./notifications";
import { isPaidActive } from "./subscriptions";
import { FREE_MAX_ACTIVE_WATCHLISTS } from "../../shared/subscription";
import { fuzzyTokenEquals, norm, translit, words } from "../domain/text";
import { rangeGatedDiscount, type Valuation } from "../domain/valuation";
import { syncWatchlistKey } from "../../shared/sync";

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
export const COMPS_RETRO_MS = DAY;

/** Пригодный замер перехвата: неотрицательное конечное число. */
function isUsableLatency(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseValuation(json: string): Valuation | null {
  try {
    return JSON.parse(json) as Valuation;
  } catch {
    return null;
  }
}

export function toListingDTO(row: ListingRow, valuation?: Valuation | null): ListingDTO {
  const val = valuation !== undefined ? valuation : parseValuation(row.valuation_json);
  const storedDiscountPct = row.discount_pct;
  const gated =
    storedDiscountPct != null
      ? rangeGatedDiscount(row.price, row.market_estimate, row.range_low, row.range_high)
      : null;
  const discountPct = storedDiscountPct == null ? null : gated?.discountPct ?? storedDiscountPct;
  const discountAbs =
    storedDiscountPct == null
      ? null
      : gated?.discountAbs ?? (row.market_estimate != null ? row.market_estimate - row.price : null);
  const storedVerdict = (row.verdict ?? "unknown") as Verdict;
  const verdict: Verdict =
    discountPct === 0 && (storedVerdict === "deal" || storedVerdict === "overpriced") ? "fair" : storedVerdict;
  return {
    id: row.id,
    source: row.source,
    url: row.url,
    title: row.title,
    description: row.description,
    price: row.price,
    previousPrice: row.previous_price ?? null,
    priceChangedAt: row.price_changed_at ?? null,
    currency: row.currency,
    city: row.city,
    district: row.district,
    category: row.category ?? "phones",
    modelKey: row.model_key,
    modelName: row.model_name,
    brand: row.brand,
    storageGb: row.storage_gb,
    ramGb: row.ram_gb,
    condition: row.condition as ListingDTO["condition"],
    color: row.color,
    sellerName: row.seller_name,
    sellerRating: row.seller_rating,
    sellerListings: row.seller_listings,
    sellerNew: Boolean(row.seller_new),
    hasPhoto: Boolean(row.has_photo),
    postedAt: row.posted_at,
    caughtAt: row.caught_at,
    latencyMs: row.latency_ms,
    refreshedAt: row.refreshed_at ?? null,
    discoveryLatencyMs: row.discovery_latency_ms ?? null,
    discoveryKind: (row.discovery_kind as ListingDTO["discoveryKind"]) ?? null,
    marketEstimate: row.market_estimate,
    rangeLow: row.range_low,
    rangeHigh: row.range_high,
    discountPct,
    discountAbs,
    score: row.score,
    verdict,
    confidence: row.confidence as ListingDTO["confidence"],
    comps: row.comps,
    favorite: Boolean(row.favorite),
    status: row.status as ListingStatus,
    isRepost: Boolean(row.is_repost),
    risk: val?.risk ?? [],
    alertCount: row.alert_count ?? 0
  };
}

export interface SearchParams extends ListingQuery {
  now?: number;
  /** Только объявления, по которым сработал хотя бы один поиск (алерт). */
  alerted?: boolean;
}

/** Экранирует спецсимволы LIKE, чтобы «%» или «_» в запросе не превращались в шаблон */
function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

/** Синонимы токена для поиска по ленте: «айфон» → iphone, «чимкент» → Шымкент, «с23» → s23 */
function searchTokenVariants(tok: string): string[] {
  const out = new Set<string>([tok]);
  // Раскладка/транслит: «с23» → s23, «редми» → redmi
  const latin = translit(tok);
  if (latin && latin !== tok) out.add(latin);
  for (const group of SEARCH_SYNONYM_GROUPS) {
    const synonyms = group.map((s) => norm(s));
    if (synonyms.some((s) => fuzzyTokenEquals(tok, s))) {
      for (const s of synonyms) out.add(s);
    }
  }
  for (const c of CITIES) {
    const aliases = [c.name, ...c.aliases].map((a) => norm(a));
    if (aliases.some((a) => a === tok || (a.length >= 4 && fuzzyTokenEquals(tok, a)))) {
      for (const a of aliases) out.add(a);
    }
  }
  return [...out];
}

function searchTokens(q: string): string[] {
  const out: string[] = [];
  for (const w of words(q)) {
    // Слитные написания вроде «iphone13» или «pixel8a» разбиваем на части; короткие коды (s23, 8a) не трогаем
    if (w.length > 5 && /[a-zа-я]/.test(w) && /\d/.test(w)) {
      for (const part of w.match(/[a-zа-я]+|\d+/g) ?? []) {
        if (part.length > 1 || /\d/.test(part)) out.push(part);
      }
    } else {
      out.push(w);
    }
  }
  return [...new Set(out)];
}

export function searchListings(db: Db, params: SearchParams, userId?: string): ListingsResponse {
  const scope = resolveUserId(db, userId);
  const personal = scope !== DEFAULT_PROFILE_ID;
  const from = personal
    ? "listings LEFT JOIN user_listing_states s ON s.listing_id = listings.id AND s.user_id = ?"
    : "listings";
  const favorite = personal ? "COALESCE(s.favorite, 0)" : "listings.favorite";
  const status = personal ? "COALESCE(s.status, 'new')" : "listings.status";
  const scopedAlerts = `FROM alerts a JOIN watchlists w ON w.id = a.watchlist_id
    WHERE a.listing_id = listings.id AND w.user_id = ? AND w.active = 1`;
  const now = params.now ?? Date.now();
  const where: string[] = [];
  const args: (string | number)[] = [];

  if (params.q && params.q.trim()) {
    const tokens = searchTokens(params.q).slice(0, 8);
    if (tokens.length === 0) {
      // В строке только спецсимволы/пунктуация — совпадений нет, а не «показать всё»
      where.push("1 = 0");
    }
    const textCols = ["title", "description", "model_name", "city", "seller_name", "brand"];
    for (const tok of tokens) {
      const ors: string[] = [];
      for (const variant of searchTokenVariants(tok)) {
        const like = likePattern(variant);
        for (const col of textCols) {
          ors.push(`ru_lower(${col}) LIKE ? ESCAPE '\\'`);
          args.push(like);
        }
      }
      where.push(`(${ors.join(" OR ")})`);
    }
  }
  if (params.verdict && params.verdict !== "all") {
    where.push("verdict = ?");
    args.push(params.verdict);
  }
  if (params.city) {
    where.push("city = ?");
    args.push(params.city);
  }
  if (params.model) {
    where.push("model_key = ?");
    args.push(params.model);
  }
  if (params.minDiscount != null && Number.isFinite(params.minDiscount)) {
    where.push("discount_pct >= ?");
    args.push(params.minDiscount);
  }
  if (params.minPrice != null && Number.isFinite(params.minPrice)) {
    where.push("price >= ?");
    args.push(params.minPrice);
  }
  if (params.maxPrice != null && Number.isFinite(params.maxPrice)) {
    where.push("price <= ?");
    args.push(params.maxPrice);
  }
  if (params.favorite) where.push(`${favorite} = 1`);
  if (params.alerted) {
    where.push(`EXISTS (SELECT 1 ${scopedAlerts})`);
    args.push(scope);
  }
  if (params.watchlistId != null && Number.isFinite(params.watchlistId)) {
    where.push(`EXISTS (SELECT 1 ${scopedAlerts} AND a.watchlist_id = ?)`);
    args.push(scope, params.watchlistId);
  }
  if (params.status) {
    where.push(`${status} = ?`);
    args.push(params.status);
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  let orderSql = "ORDER BY caught_at DESC, id DESC";
  switch (params.sort) {
    case "discount":
      orderSql = "ORDER BY discount_pct DESC, caught_at DESC";
      break;
    case "score":
      orderSql = "ORDER BY score DESC, caught_at DESC";
      break;
    case "price_asc":
      orderSql = "ORDER BY price ASC, caught_at DESC";
      break;
    case "price_desc":
      orderSql = "ORDER BY price DESC, caught_at DESC";
      break;
    default:
      orderSql = "ORDER BY caught_at DESC, id DESC";
  }

  const rawLimit = Number(params.limit);
  const rawOffset = Number(params.offset);
  const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 30;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

  const bindings = personal ? [scope, ...args] : args;
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${from} ${whereSql}`).get(...bindings) as { n: number }).n);
  const rows = db
    .prepare(
      `SELECT listings.*, (SELECT COUNT(*) ${scopedAlerts}) AS alert_count,
              (SELECT h.old_price FROM listing_price_history h
                 WHERE h.listing_id = listings.id AND h.old_price IS NOT NULL
                 ORDER BY h.observed_at DESC, h.id DESC LIMIT 1) AS previous_price,
              (SELECT h.observed_at FROM listing_price_history h
                 WHERE h.listing_id = listings.id AND h.old_price IS NOT NULL
                 ORDER BY h.observed_at DESC, h.id DESC LIMIT 1) AS price_changed_at,
              ${favorite} AS profile_favorite, ${status} AS profile_status
       FROM ${from} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`
    )
    .all(scope, ...bindings, limit, offset) as unknown as
      (ListingRow & { profile_favorite: number; profile_status: string })[];

  return {
    items: rows.map((r) => toListingDTO({ ...r, favorite: r.profile_favorite, status: r.profile_status })),
    total, limit, offset, now
  };
}

function getProfileListing(db: Db, id: string, scope: string): ListingRow | null {
  const row = getListingRow(db, id);
  if (!row || scope === DEFAULT_PROFILE_ID) return row ?? null;
  const state = db.prepare("SELECT favorite, status FROM user_listing_states WHERE user_id = ? AND listing_id = ?")
    .get(scope, id) as Pick<ListingRow, "favorite" | "status"> | undefined;
  return { ...row, favorite: state?.favorite ?? 0, status: state?.status ?? "new" };
}

export function getListingDetail(db: Db, id: string, userId?: string): ListingDetailDTO | null {
  const scope = resolveUserId(db, userId);
  const row = getProfileListing(db, id, scope);
  if (!row) return null;
  const valuation = parseValuation(row.valuation_json);
  const matched = db
    .prepare(
      `SELECT w.id AS id, w.query AS query, w.name AS name FROM alerts a JOIN watchlists w ON w.id = a.watchlist_id
       WHERE a.listing_id = ? AND w.user_id = ? AND w.active = 1 ORDER BY a.created_at DESC`
    )
    .all(id, scope) as unknown as { id: number; query: string; name: string | null }[];
  const history = getListingPriceHistory(db, id);
  const latestChange = history[0] && history[0].kind !== "initial" ? history[0] : null;
  const priceHistory: PriceHistoryPointDTO[] = history.map((h) => ({
    id: h.id,
    price: h.price,
    oldPrice: h.old_price,
    observedAt: h.observed_at,
    kind: h.kind
  }));
  return {
    ...toListingDTO(
      {
        ...row,
        alert_count: matched.length,
        previous_price: latestChange?.old_price ?? null,
        price_changed_at: latestChange ? latestChange.observed_at : null
      },
      valuation
    ),
    valuation,
    priceHistory,
    matchedWatchlists: matched.map((w) => ({ id: w.id, query: w.query, name: watchlistDisplayName(w.name, w.query) }))
  };
}

/** Отображаемое имя поиска: пользовательское название, иначе исходный запрос. */
export function watchlistDisplayName(name: string | null | undefined, query: string): string {
  const clean = typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
  return clean || query;
}

export function updateListing(
  db: Db,
  id: string,
  patch: { favorite?: boolean; status?: ListingStatus },
  userId?: string,
  now: number = Date.now()
): ListingDetailDTO | null {
  const row = getListingRow(db, id);
  if (!row) return null;
  const scope = resolveUserId(db, userId);
  const favorite = typeof patch.favorite === "boolean" ? Number(patch.favorite) : null;
  const status = patch.status && ["new", "contacted", "bought", "declined"].includes(patch.status) ? patch.status : null;
  if (scope === DEFAULT_PROFILE_ID) {
    if (favorite !== null || status !== null) {
      db.prepare(
        "UPDATE listings SET favorite = COALESCE(?, favorite), status = COALESCE(?, status), state_updated_at = ? WHERE id = ?"
      ).run(favorite, status, now, id);
    }
  } else if (favorite !== null || status !== null) {
    db.prepare(`INSERT INTO user_listing_states(user_id, listing_id, favorite, status, updated_at)
      VALUES(?, ?, COALESCE(?, 0), COALESCE(?, 'new'), ?)
      ON CONFLICT(user_id, listing_id) DO UPDATE SET
        favorite = COALESCE(?, favorite), status = COALESCE(?, status), updated_at = excluded.updated_at`)
      .run(scope, id, favorite, status, now, favorite, status);
  }
  return getListingDetail(db, id, scope);
}

export function getStats(db: Db, ingestMode: "demo" | "olx", now: number = Date.now(), userId?: string): StatsDTO {
  const scope = resolveUserId(db, userId);
  const since = now - DAY;
  const rows = db
    .prepare(
      "SELECT caught_at, latency_ms, discovery_latency_ms, discovery_kind, discount_pct, verdict, model_name, city, price, title, score, id FROM listings WHERE caught_at >= ?"
    )
    .all(since) as unknown as {
    caught_at: number;
    latency_ms: number;
    discovery_latency_ms: number | null;
    discovery_kind: string | null;
    discount_pct: number | null;
    verdict: string | null;
    model_name: string | null;
    city: string;
    price: number;
    title: string;
    score: number | null;
    id: string;
  }[];

  const listingsTotal = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
  const alerts24h = Number(db.prepare(`SELECT COUNT(*) AS n FROM alerts a JOIN watchlists w ON w.id = a.watchlist_id
    WHERE a.created_at >= ? AND w.user_id = ? AND w.active = 1`).get(since, scope)?.n);
  const watchlistsActive = Number(db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE active = 1 AND user_id = ?").get(scope)?.n);

  // В статистику перехвата попадают только пригодные замеры: обычный категорийный опрос
  // с валидным refreshed_at. Backfill, query-лоты, legacy-записи и неизвестные виды исключаются.
  const latencies = rows
    .filter((r) => r.discovery_kind === "category" && isUsableLatency(r.discovery_latency_ms))
    .map((r) => r.discovery_latency_ms as number)
    .sort((a, b) => a - b);
  const avgLatencySec = latencies.length ? latencies.reduce((s, v) => s + v, 0) / latencies.length / 1000 : null;
  const p95LatencySec = latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)] / 1000 : null;

  const discounts = rows.filter((r) => r.discount_pct != null).map((r) => r.discount_pct as number).sort((a, b) => a - b);
  const medianDiscountPct: number | null = discounts.length
    ? discounts.length % 2 === 1
      ? discounts[(discounts.length - 1) / 2]
      : (discounts[discounts.length / 2 - 1] + discounts[discounts.length / 2]) / 2
    : null;

  const verdicts24h: Record<string, number> = { deal: 0, fair: 0, overpriced: 0, suspicious: 0, unknown: 0 };
  for (const r of rows) {
    const v = r.verdict ?? "unknown";
    verdicts24h[v] = (verdicts24h[v] ?? 0) + 1;
  }

  // 24 скользящих часовых интервала от now - 24 ч: каждый лот окна попадает ровно в одну корзину.
  const hourly = Array.from({ length: 24 }, (_, i) => ({ hourStart: since + i * HOUR, count: 0, deals: 0 }));
  for (const r of rows) {
    const idx = Math.min(23, Math.max(0, Math.floor((r.caught_at - since) / HOUR)));
    hourly[idx].count++;
    if (r.verdict === "deal") hourly[idx].deals++;
  }

  const bestRow = rows
    .filter((r) => r.verdict === "deal" && r.discount_pct != null)
    .sort((a, b) => (b.discount_pct as number) - (a.discount_pct as number))[0];

  const topModels = db
    .prepare(
      `SELECT model_name AS modelName, COUNT(*) AS count, SUM(CASE WHEN verdict = 'deal' THEN 1 ELSE 0 END) AS deals
       FROM listings WHERE caught_at >= ? AND model_name IS NOT NULL
       GROUP BY model_name ORDER BY count DESC LIMIT 6`
    )
    .all(since) as unknown as { modelName: string; count: number; deals: number }[];

  const topCities = db
    .prepare("SELECT city, COUNT(*) AS count FROM listings WHERE caught_at >= ? GROUP BY city ORDER BY count DESC LIMIT 6")
    .all(since) as unknown as { city: string; count: number }[];

  // Единый статус канала: stats, coverage и diagnostics берут его из очереди уведомлений.
  const notifications = getNotificationStatus(db, ingestMode, now, undefined, scope);
  return {
    now,
    ingestMode,
    telegram: notifications.enabled,
    telegramConfigured: notifications.configured,
    notificationsPending: notifications.pending,
    listingsTotal,
    listings24h: rows.length,
    deals24h: verdicts24h.deal ?? 0,
    suspicious24h: verdicts24h.suspicious ?? 0,
    alerts24h,
    watchlistsActive,
    avgLatencySec: avgLatencySec == null ? null : Math.round(avgLatencySec * 10) / 10,
    p95LatencySec: p95LatencySec == null ? null : Math.round(p95LatencySec * 10) / 10,
    latencySampleCount: latencies.length,
    medianDiscountPct: medianDiscountPct == null ? null : Math.round(medianDiscountPct * 10) / 10,
    bestDeal: bestRow
      ? { id: bestRow.id, title: bestRow.title, price: bestRow.price, discountPct: bestRow.discount_pct as number, city: bestRow.city }
      : null,
    hourly,
    verdicts24h,
    topModels,
    topCities
  };
}

export function getWatchlists(db: Db, userId?: string): WatchlistDTO[] {
  const rows = db
    .prepare(
      `SELECT w.*,
              (SELECT MAX(created_at) FROM alerts a WHERE a.watchlist_id = w.id) AS last_match_at,
              (SELECT COUNT(*) FROM alerts a JOIN listings l ON l.id = a.listing_id WHERE a.watchlist_id = w.id AND w.active = 1) AS current_matches
       FROM watchlists w WHERE w.user_id = ? ORDER BY w.active DESC, w.id DESC`
    )
    .all(resolveUserId(db, userId)) as unknown as {
    id: number;
    query: string;
    name: string | null;
    parsed_json: string;
    active: number;
    created_at: number;
    matches_total: number;
    current_matches: number;
    last_match_at: number | null;
    notify: number;
    min_discount_pct: number | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    query: r.query,
    name: watchlistDisplayName(r.name, r.query),
    parsed: JSON.parse(r.parsed_json) as ParsedQuery,
    active: Boolean(r.active),
    notify: Number(r.notify) !== 0,
    minDiscountPct: r.min_discount_pct == null ? null : Number(r.min_discount_pct),
    createdAt: r.created_at,
    matchesTotal: r.matches_total,
    currentMatches: Number(r.current_matches ?? 0),
    lastMatchAt: r.last_match_at
  }));
}

export const MAX_WATCHLISTS = 40;
export const MAX_WATCHLIST_QUERY_LENGTH = 240;
export const MAX_WATCHLIST_NAME_LENGTH = 80;

/** Попытка включить второй активный поиск на бесплатном тарифе (API отвечает 409). */
export class WatchlistLimitError extends Error {
  readonly code = "watchlist_limit";
  readonly status = 409;
  constructor(
    message = "На бесплатном тарифе активен только один поиск. Поставьте другой на паузу или оформите подписку SWEEP (24)."
  ) {
    super(message);
    this.name = "WatchlistLimitError";
  }
}

/** Нормализация названия поиска: схлопнуть пробелы и обрезать края; пустое → null. */
export function normalizeWatchlistName(raw: string): string | null {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > 0 ? clean : null;
}

/** Проверка названия поиска: пустая строка/null — без названия (показывается query). */
export function validateWatchlistName(
  raw: unknown
): { ok: true; clean: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, clean: null };
  if (typeof raw !== "string") return { ok: false, error: "Поле name должно быть строкой" };
  // Лимит проверяем после схлопывания пробелов: «  имя  » с лишними пробелами не должно отклоняться
  const clean = normalizeWatchlistName(raw);
  if (clean != null && clean.length > MAX_WATCHLIST_NAME_LENGTH) {
    return { ok: false, error: `Название длиннее ${MAX_WATCHLIST_NAME_LENGTH} символов` };
  }
  if (clean != null && /^\[object [a-z]+\]$/i.test(clean)) return { ok: false, error: "Некорректное название поиска" };
  return { ok: true, clean };
}

/** Общая проверка текста поиска для предпросмотра (/api/parse) и создания (/api/watchlists). */
export function validateWatchlistQuery(
  raw: unknown,
  opts: { minLength?: number } = {}
): { ok: true; clean: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "Поле query должно быть строкой" };
  if (raw.length > MAX_WATCHLIST_QUERY_LENGTH) {
    return { ok: false, error: `Запрос длиннее ${MAX_WATCHLIST_QUERY_LENGTH} символов` };
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  const min = opts.minLength ?? 1;
  if (clean.length < min) return { ok: false, error: "Запрос слишком короткий — опишите модель, город или бюджет" };
  if (/^\[object [a-z]+\]$/i.test(clean)) return { ok: false, error: "Некорректный текст запроса" };
  return { ok: true, clean };
}

export interface WatchlistCreateOptions {
  name?: string | null;
  notify?: boolean;
  minDiscountPct?: number | null;
}

export function createWatchlist(
  db: Db,
  query: string,
  now: number = Date.now(),
  opts: WatchlistCreateOptions = {},
  userId?: string
): { ok: true; data: { watchlist: WatchlistDTO; retroMatched: number; checked: number; pausedByLimit?: boolean } } | { ok: false; error: string } {
  const validated = validateWatchlistQuery(query, { minLength: 3 });
  if (!validated.ok) return validated;
  const clean = validated.clean;
  let cleanName: string | null = null;
  if (opts.name !== undefined && opts.name !== null) {
    const nameValidated = validateWatchlistName(opts.name);
    if (!nameValidated.ok) return nameValidated;
    cleanName = nameValidated.clean;
  }
  const scope = resolveUserId(db, userId);
  const count = Number(db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE user_id = ?").get(scope)?.n);
  if (count >= MAX_WATCHLISTS) return { ok: false, error: `Достигнут лимит ${MAX_WATCHLISTS} поисков` };

  const parsed = parseQuery(clean);
  if (!parsed.meaningful) {
    return {
      ok: false,
      error: "Не удалось распознать запрос: укажите модель, например «айфон 13 pro до 250к» или «pixel 8a Шымкент»"
    };
  }

  // Создание поиска, точечная ретро-проверка только по нему и счётчики — одной транзакцией
  const created = withTransaction(db, () => {
    // На бесплатном тарифе активным может быть только один поиск: новый создаётся
    // на паузе, а пользователь сам решает, какой оставить активным.
    const activeCount = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE user_id = ? AND active = 1").get(scope) as { n: number }).n
    );
    const pausedByLimit = !isPaidActive(db, scope, now) && activeCount >= FREE_MAX_ACTIVE_WATCHLISTS;
    const res = db
      .prepare(
        `INSERT INTO watchlists(user_id, query, name, parsed_json, active, notify, min_discount_pct, created_at, matches_total, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        scope,
        clean,
        cleanName,
        JSON.stringify(parsed),
        pausedByLimit ? 0 : 1,
        opts.notify === false ? 0 : 1,
        opts.minDiscountPct == null ? null : opts.minDiscountPct,
        now,
        now
      );
    const id = Number(res.lastInsertRowid);
    db.prepare("DELETE FROM watchlist_tombstones WHERE user_id = ? AND key = ?").run(scope, syncWatchlistKey(clean));

    if (pausedByLimit) {
      const wl = getWatchlists(db, scope).find((w) => w.id === id) ?? null;
      return { wl, retroMatched: 0, checked: 0, pausedByLimit: true };
    }

    const recent = db
      .prepare("SELECT id, model_key, model_name, storage_gb, price, city, title, description, condition FROM listings WHERE caught_at >= ? ORDER BY caught_at ASC")
      .all(now - COMPS_RETRO_MS) as unknown as {
      id: string;
      model_key: string | null;
      model_name: string | null;
      storage_gb: number | null;
      price: number;
      city: string;
      title: string;
      description: string;
      condition: string;
    }[];
    let retroMatched = 0;
    const insertAlert = db.prepare(
      "INSERT OR IGNORE INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES (?, ?, ?, 'in_app')"
    );
    for (const l of recent) {
      if (
        !matchListing(parsed, {
          modelKey: l.model_key,
          modelName: l.model_name,
          storageGb: l.storage_gb,
          price: l.price,
          city: l.city,
          title: l.title,
          description: l.description,
          condition: l.condition
        })
      ) {
        continue;
      }
      const res = insertAlert.run(l.id, id, now);
      if (Number(res.changes) > 0) retroMatched++;
    }
    if (retroMatched > 0) {
      db.prepare("UPDATE watchlists SET matches_total = matches_total + ? WHERE id = ?").run(retroMatched, id);
    }
    const wl = getWatchlists(db, scope).find((w) => w.id === id) ?? null;
    return { wl, retroMatched, checked: recent.length, pausedByLimit: false };
  });

  if (!created.wl) return { ok: false, error: "Не удалось создать поиск" };
  return {
    ok: true,
    data: {
      watchlist: created.wl,
      retroMatched: created.retroMatched,
      checked: created.checked,
      ...(created.pausedByLimit ? { pausedByLimit: true } : {})
    }
  };
}

export function setWatchlistActive(db: Db, id: number, active: boolean, userId?: string): boolean {
  return updateWatchlist(db, id, { active }, userId);
}

export interface WatchlistPatch {
  name?: string | null;
  active?: boolean;
  notify?: boolean;
  minDiscountPct?: number | null;
}

/** Частичное обновление поиска: меняет только переданные поля. */
export function updateWatchlist(
  db: Db,
  id: number,
  patch: WatchlistPatch,
  userId?: string,
  now: number = Date.now()
): boolean {
  const sets: string[] = [];
  const args: (number | string | null)[] = [];
  if (patch.name !== undefined) {
    // Верхнеуровневая валидация длины и типа выполняется в validateWatchlistName (app.ts);
    // здесь достаточно нормализации, общей с createWatchlist.
    const cleanName = patch.name == null ? null : normalizeWatchlistName(patch.name);
    sets.push("name = ?");
    args.push(cleanName);
  }
  if (patch.active !== undefined) {
    sets.push("active = ?");
    args.push(patch.active ? 1 : 0);
  }
  if (patch.notify !== undefined) {
    sets.push("notify = ?");
    args.push(patch.notify ? 1 : 0);
  }
  if (patch.minDiscountPct !== undefined) {
    sets.push("min_discount_pct = ?");
    args.push(patch.minDiscountPct);
  }
  if (sets.length === 0) return false;
  sets.push("updated_at = ?");
  args.push(now);
  const scope = resolveUserId(db, userId);
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT query FROM watchlists WHERE id = ? AND user_id = ?")
      .get(id, scope) as { query: string } | undefined;
    if (!existing) return false;
    if (patch.active === true && !isPaidActive(db, scope, now)) {
      const otherActive = db
        .prepare("SELECT 1 AS x FROM watchlists WHERE user_id = ? AND active = 1 AND id != ? LIMIT 1")
        .get(scope, id);
      if (otherActive) throw new WatchlistLimitError();
    }
    const res = db.prepare(`UPDATE watchlists SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`)
      .run(...args, id, scope);
    if (Number(res.changes) <= 0) return false;
    db.prepare("DELETE FROM watchlist_tombstones WHERE user_id = ? AND key = ?")
      .run(scope, syncWatchlistKey(String(existing.query)));
    return true;
  });
}

export function deleteWatchlist(db: Db, id: number, userId?: string, now: number = Date.now()): boolean {
  const scope = resolveUserId(db, userId);
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT query FROM watchlists WHERE id = ? AND user_id = ?")
      .get(id, scope) as { query: string } | undefined;
    if (!existing) return false;
    db.prepare("DELETE FROM alerts WHERE watchlist_id = ?").run(id);
    const deleted = Number(db.prepare("DELETE FROM watchlists WHERE id = ? AND user_id = ?").run(id, scope).changes) > 0;
    if (!deleted) return false;
    const query = String(existing.query);
    const key = syncWatchlistKey(query);
    db.prepare(
      `INSERT INTO watchlist_tombstones(user_id, key, query, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, key) DO UPDATE SET
         query = excluded.query,
         updated_at = MAX(watchlist_tombstones.updated_at, excluded.updated_at)`
    ).run(scope, key, query, now);
    db.prepare(
      `DELETE FROM watchlist_tombstones WHERE user_id = ? AND key NOT IN (
         SELECT key FROM watchlist_tombstones WHERE user_id = ?
         ORDER BY updated_at DESC, key DESC LIMIT 100
       )`
    ).run(scope, scope);
    return true;
  });
}

export function getAlerts(db: Db, limit = 30, userId?: string): AlertDTO[] {
  const scope = resolveUserId(db, userId);
  const safeLimit = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 24;
  const rows = db
    .prepare(
      `SELECT l.*, ar.alert_id AS alert_id, ar.listing_id AS alert_listing_id,
              (SELECT h.old_price FROM listing_price_history h
                 WHERE h.listing_id = l.id AND h.old_price IS NOT NULL
                 ORDER BY h.observed_at DESC, h.id DESC LIMIT 1) AS previous_price,
              (SELECT h.observed_at FROM listing_price_history h
                 WHERE h.listing_id = l.id AND h.old_price IS NOT NULL
                 ORDER BY h.observed_at DESC, h.id DESC LIMIT 1) AS price_changed_at,
              ar.watchlist_id AS alert_watchlist_id, ar.created_at AS alert_created_at,
              ar.query AS alert_query, ar.name AS alert_name,
              CASE WHEN ? = ? THEN l.favorite ELSE COALESCE(s.favorite, 0) END AS profile_favorite,
              CASE WHEN ? = ? THEN l.status ELSE COALESCE(s.status, 'new') END AS profile_status
       FROM (
         SELECT a.id AS alert_id, a.listing_id AS listing_id, a.watchlist_id AS watchlist_id,
                a.created_at AS created_at, w.query AS query, w.name AS name
         FROM alerts a JOIN watchlists w ON w.id = a.watchlist_id
         WHERE w.user_id = ? AND w.active = 1
         ORDER BY a.created_at DESC, a.id DESC LIMIT ?
       ) ar
       JOIN listings l ON l.id = ar.listing_id
       LEFT JOIN user_listing_states s ON s.listing_id = l.id AND s.user_id = ?
       ORDER BY ar.created_at DESC, ar.alert_id DESC`
    )
    .all(scope, DEFAULT_PROFILE_ID, scope, DEFAULT_PROFILE_ID, scope, safeLimit, scope) as unknown as (ListingRow & {
    alert_id: number;
    alert_listing_id: string;
    alert_watchlist_id: number;
    alert_created_at: number;
    alert_query: string;
    alert_name: string | null;
    profile_favorite: number;
    profile_status: string;
  })[];
  return rows.map((r) => ({
    id: r.alert_id,
    listingId: r.alert_listing_id,
    watchlistId: r.alert_watchlist_id,
    watchlistQuery: r.alert_query,
    watchlistName: watchlistDisplayName(r.alert_name, r.alert_query),
    createdAt: r.alert_created_at,
    listing: toListingDTO({ ...r, favorite: r.profile_favorite, status: r.profile_status })
  }));
}

export function getCoverage(db: Db, ingestMode: "demo" | "olx", now: number = Date.now(), userId?: string): CoverageDTO {
  const since = now - DAY;
  // Покрытие относится к текущему режиму: в общей базе (явный SWEEP_DB) записи
  // demo и olx не должны смешиваться в статистике, почасовой активности,
  // среднем перехвате и времени последнего обхода.
  const rows = db
    .prepare(
      "SELECT city, caught_at, discovery_latency_ms, discovery_kind, verdict FROM listings WHERE caught_at >= ? AND source = ?"
    )
    .all(since, ingestMode) as unknown as {
    city: string;
    caught_at: number;
    discovery_latency_ms: number | null;
    discovery_kind: string | null;
    verdict: string | null;
  }[];
  const byCity = new Map<string, { count: number; deals: number; latSum: number; latCount: number }>();
  let deals24h = 0;
  let latSum = 0;
  let latCount = 0;
  // 24 скользящих часовых интервала от now - 24 ч (те же границы, что у SQL-окна since):
  // сумма по корзинам всегда совпадает с числом лотов за 24 ч, даже если now не выровнен на час.
  const hourly = Array.from({ length: 24 }, (_, i) => ({ hourStart: since + i * HOUR, count: 0, deals: 0 }));
  for (const r of rows) {
    const city = byCity.get(r.city) ?? { count: 0, deals: 0, latSum: 0, latCount: 0 };
    city.count++;
    if (r.verdict === "deal") {
      city.deals++;
      deals24h++;
    }
    if (r.discovery_kind === "category" && isUsableLatency(r.discovery_latency_ms)) {
      const latency = r.discovery_latency_ms as number;
      city.latSum += latency;
      city.latCount++;
      latSum += latency;
      latCount++;
    }
    byCity.set(r.city, city);
    const idx = Math.min(23, Math.max(0, Math.floor((r.caught_at - since) / HOUR)));
    hourly[idx].count++;
    if (r.verdict === "deal") hourly[idx].deals++;
  }
  let lastSweepByCity = new Map<string, number>();
  let olxLastSweepAt: number | null = null;
  if (ingestMode === "olx") {
    // В боевом режиме один опрос национальной ленты OLX покрывает все города сразу,
    // поэтому временем обхода для каждого города считаем последний успешный опрос OLX.
    const row = db
      .prepare("SELECT MAX(started_at) AS t FROM crawl_runs WHERE source = 'olx' AND status = 'ok'")
      .get() as { t: number | null };
    olxLastSweepAt = row.t ?? null;
  } else {
    const sweepRows = db
      .prepare(
        "SELECT city, MAX(started_at) AS last_at FROM crawl_runs WHERE source = 'demo' AND city IS NOT NULL AND status = 'ok' GROUP BY city"
      )
      .all() as unknown as { city: string; last_at: number }[];
    lastSweepByCity = new Map(sweepRows.map((r) => [r.city, r.last_at]));
  }

  const cities: CoverageCityDTO[] = [...CITIES]
    .sort((a, b) => b.weight - a.weight)
    .map((c) => {
      const row = byCity.get(c.name);
      return {
        name: c.name,
        listings24h: row?.count ?? 0,
        deals24h: row?.deals ?? 0,
        avgLatencySec: row && row.latCount > 0 ? Math.round((row.latSum / row.latCount / 1000) * 10) / 10 : null,
        lastSweepAt: ingestMode === "olx" ? olxLastSweepAt : lastSweepByCity.get(c.name) ?? null
      };
    });

  const runRows = db
    .prepare("SELECT * FROM crawl_runs WHERE source = ? ORDER BY started_at DESC, id DESC LIMIT 28")
    .all(ingestMode) as unknown as {
    id: number;
    source: string;
    city: string | null;
    started_at: number;
    duration_ms: number;
    fetched: number;
    inserted: number;
    status: string;
    note: string | null;
  }[];
  const runs: CrawlRunDTO[] = runRows.map((r) => ({
    id: r.id,
    source: r.source,
    city: r.city,
    startedAt: r.started_at,
    durationMs: r.duration_ms,
    fetched: r.fetched,
    inserted: r.inserted,
    status: r.status,
    note: r.note
  }));

  const totalsRow = db
    .prepare(
      `SELECT COUNT(*) AS runs, SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
              SUM(fetched) AS fetched, SUM(inserted) AS inserted
       FROM crawl_runs WHERE started_at >= ? AND source = ?`
    )
    .get(since, ingestMode) as unknown as {
    runs: number;
    ok: number | null;
    blocked: number | null;
    fetched: number | null;
    inserted: number | null;
  };
  const runs24h = totalsRow.runs ?? 0;
  const ok24h = totalsRow.ok ?? 0;
  const blocked24h = totalsRow.blocked ?? 0;
  const lastSweepRow = db
    .prepare("SELECT MAX(started_at) AS t FROM crawl_runs WHERE source = ? AND status = 'ok'")
    .get(ingestMode) as { t: number | null };
  const ns = getNotificationStatus(db, ingestMode, now, undefined, userId);

  return {
    mode: ingestMode,
    now,
    cities,
    runs,
    totals: {
      runs24h,
      blocked24h,
      okRatePct: runs24h > 0 ? Math.round((ok24h / runs24h) * 1000) / 10 : null,
      fetched24h: totalsRow.fetched ?? 0,
      inserted24h: totalsRow.inserted ?? 0
    },
    deals24h,
    hourly,
    avgLatencySec: latCount > 0 ? Math.round((latSum / latCount / 1000) * 10) / 10 : null,
    telegram: ns.enabled,
    telegramConfigured: ns.configured,
    notificationsPending: ns.pending,
    lastSweepAt: lastSweepRow.t ?? null
  };
}

/** Полный список городов, используемый фронтендом для фильтров */
export function cityNames(): string[] {
  return CITIES.map((c) => c.name);
}

/** Хелпер для проверки существования города */
export function isValidCity(name: string): boolean {
  return cityByName.has(name);
}
