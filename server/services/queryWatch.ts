/**
 * Проверка поисков без распознанной модели (произвольные запросы к OLX: «ноутбук», «playstation 5» и т. п.).
 *
 * Телефоны приходят из категорийной ленты и целевого поиска по модели.
 * Поиски без модели идут через query-поиск OLX без category_id:
 *  - старые объявления допускаются (свежесть не фильтруется);
 *  - объявление сначала проверяется матчером и только релевантное сохраняется;
 *  - дедупликация по (source='olx', external_id); для существующего лота
 *    новому поиску всё равно создаётся in-app алерт (без Telegram);
 *  - добор при старте выполняется по-поисково с queue:false (не спамят уведомлениями),
 *    проверка при создании поиска тоже идёт с queue:false и читает до нескольких страниц
 *    выдачи (пока хватает времени), а плановая проверка — с queue:true на первой странице
 *    и дополнительно дочитывает несколько страниц выдачи за проход без уведомлений;
 *    но очередь получают только реально новые лоты; сбой одного поиска не блокирует остальные,
 *    а Retry-After от OLX учитывается как минимальная пауза перед следующей попыткой.
 */
import { getComps, getListingRow, getMeta, insertListing, nextListingId, recordListingPriceChange, setMeta, updateListingValuation, withTransaction, type Db, type ListingRow, type NewListingInput } from "../db";
import { matchAndAlert, notifyPriceDrop } from "../domain/alerts";
import { detectGenericModel, type GenericModel } from "../domain/genericModel";
import { matchListing, type MatchableListing } from "../domain/matcher";
import type { ParsedQuery } from "../domain/normalize";
import { buildValuation, type Comp, type Valuation } from "../domain/valuation";
import { enrichGenericPhoneListing, OlxBlockedError, validRefreshedAt, type OlxKzAdapter, type RawOlxListing } from "../ingest/olx";
import { applyListingPrice } from "./priceHistory";
import { COMPS_RETRO_MS } from "./queries";

export const QUERY_WATCH_DEFAULT_INTERVAL_MS = 5 * 60_000;
const QUERY_WATCH_MAX_BACKOFF_MS = 15 * 60_000;
const QUERY_WATCH_MAX_TIMER_MS = 2_147_483_647; // максимум задержки setTimeout в Node.js
/** Сколько дополнительных страниц выдачи дочитывает плановый проход по каждому поиску. */
export const QUERY_WATCH_DEEP_PAGES_PER_PASS = 4;
/** Сколько дополнительных страниц дочитывает лёгкий fast-проход, если первая страница переполнилась. */
export const QUERY_WATCH_FRONTIER_MAX_BACKFILL_PAGES = 3;
/** Верхний предел дополнительных страниц при немедленной проверке нового поиска (ограничена таймаутом). */
export const QUERY_CREATE_SCAN_MAX_PAGES = 20;
const DEEP_PAGE_PAUSE_MS = 250;
const DEEP_OFFSETS_META_KEY = "query_watch_deep_offsets";
const FRONTIERS_META_KEY = "query_watch_frontiers";

/** Сохранённые в БД смещения глубокого обхода, чтобы прогресс не терялся при перезапуске. */
export function loadQueryDeepOffsets(db: Db): Map<number, number> {
  const out = new Map<number, number>();
  try {
    const raw = getMeta(db, DEEP_OFFSETS_META_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const id = Number(key);
      const offset = Number(value);
      if (Number.isInteger(id) && id > 0 && Number.isInteger(offset) && offset > 0) out.set(id, offset);
    }
  } catch {
    // битые метаданные не должны ломать обход
  }
  return out;
}

export function saveQueryDeepOffsets(db: Db, offsets: ReadonlyMap<number, number>): void {
  const serialized: Record<string, number> = {};
  for (const [id, offset] of offsets) {
    if (Number.isInteger(id) && id > 0 && Number.isInteger(offset) && offset > 0) {
      serialized[String(id)] = offset;
    }
  }
  try {
    setMeta(db, DEEP_OFFSETS_META_KEY, JSON.stringify(serialized));
  } catch {
    // сохранение курсора не должно ронять проверку поисков
  }
}

/** Сохранённые в БД границы прочитанного last_refresh_time по поискам (frontier). */
export function loadQueryFrontiers(db: Db): Map<number, number> {
  const out = new Map<number, number>();
  try {
    const raw = getMeta(db, FRONTIERS_META_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const id = Number(key);
      const frontier = Number(value);
      if (Number.isInteger(id) && id > 0 && Number.isFinite(frontier) && frontier > 0) {
        out.set(id, frontier);
      }
    }
  } catch {
    // битые метаданные не должны ломать обход
  }
  return out;
}

export function saveQueryFrontiers(db: Db, frontiers: ReadonlyMap<number, number>): void {
  const serialized: Record<string, number> = {};
  for (const [id, frontier] of frontiers) {
    if (Number.isInteger(id) && id > 0 && Number.isFinite(frontier) && frontier > 0) {
      serialized[String(id)] = frontier;
    }
  }
  try {
    setMeta(db, FRONTIERS_META_KEY, JSON.stringify(serialized));
  } catch {
    // сохранение границы не должно ронять проверку поисков
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Валидный last_refresh_time страницы: непустой, конечный и не позже момента проверки. */
function offerRefreshMs(offer: RawOlxListing, now: number): number | null {
  return validRefreshedAt(offer.refreshedAt, now);
}

function pageOldestRefresh(offers: readonly RawOlxListing[], now: number): number | null {
  let oldest: number | null = null;
  for (const offer of offers) {
    const t = offerRefreshMs(offer, now);
    if (t != null && (oldest === null || t < oldest)) oldest = t;
  }
  return oldest;
}

function pageNewestRefresh(offers: readonly RawOlxListing[], now: number): number | null {
  let newest: number | null = null;
  for (const offer of offers) {
    const t = offerRefreshMs(offer, now);
    if (t != null && (newest === null || t > newest)) newest = t;
  }
  return newest;
}

/**
 * Страница дошла до прежней границы прочитанного: её самая старая запись
 * не новее границы. Страница без валидных last_refresh_time считается дошедшей.
 */
function pageReached(offers: readonly RawOlxListing[], frontier: number, now: number): boolean {
  const oldest = pageOldestRefresh(offers, now);
  return oldest === null || oldest <= frontier;
}

export interface QueryWatchTarget {
  id: number;
  query: string;
  parsed: ParsedQuery;
}

/** Поиск без модели обслуживается произвольным query-запросом OLX, а не телефонной лентой. */
export function isQueryWatchlist(parsed: ParsedQuery | null | undefined): boolean {
  return Boolean(parsed && Array.isArray(parsed.models) && parsed.models.length === 0);
}

export function getActiveQueryWatchlists(db: Db, watchlistId?: number, includeCatalog = false): QueryWatchTarget[] {
  const rows = (
    watchlistId != null
      ? db
          .prepare("SELECT id, query, parsed_json FROM watchlists WHERE active = 1 AND id = ?")
          .all(watchlistId)
      : db.prepare("SELECT id, query, parsed_json FROM watchlists WHERE active = 1 ORDER BY id ASC").all()
  ) as unknown as { id: number; query: string; parsed_json: string }[];
  const out: QueryWatchTarget[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.parsed_json) as ParsedQuery;
      if (!isQueryWatchlist(parsed) && !(includeCatalog && catalogSearchText(parsed))) continue;
      out.push({ id: row.id, query: row.query, parsed });
    } catch {
      // битый parsed_json пропускаем, как и матчер
    }
  }
  return out;
}

/** Для точно выбранной модели выбираем её название без локальных ограничений. */
function catalogSearchText(parsed: ParsedQuery): string | undefined {
  return parsed?.models?.length === 1 ? parsed.modelNames?.[0] : undefined;
}

/** Текст для параметра query: ключевые слова запроса, а если их нет — исходная строка. */
function searchTextFor(target: QueryWatchTarget): string {
  const keywords = Array.isArray(target.parsed.keywords) ? target.parsed.keywords.filter(Boolean) : [];
  const text = keywords.length > 0 ? keywords.join(" ") : target.query;
  return text.trim().slice(0, 200);
}

function offerMatchable(r: RawOlxListing): MatchableListing {
  return {
    modelKey: r.modelKey,
    modelName: r.modelName,
    storageGb: r.storageGb,
    price: r.price,
    city: r.city,
    title: r.title,
    description: r.description,
    condition: r.condition
  };
}

function rowMatchable(row: ListingRow): MatchableListing & { id: string } {
  return {
    id: row.id,
    modelKey: row.model_key,
    modelName: row.model_name,
    storageGb: row.storage_gb,
    price: row.price,
    city: row.city,
    title: row.title,
    description: row.description,
    condition: row.condition
  };
}

function valueQueryOffer(offer: RawOlxListing, model: GenericModel | null, comps: Comp[], latencyMs: number) {
  return buildValuation({
    modelKey: offer.modelKey ?? model?.key ?? null,
    generic: model !== null,
    storageGb: offer.storageGb,
    price: offer.price,
    city: offer.city,
    condition: offer.condition,
    title: offer.title,
    description: offer.description,
    hasPhoto: offer.hasPhoto,
    sellerNew: offer.sellerNew,
    sellerRating: null,
    sellerListings: 0,
    latencyMs
  }, comps);
}

function insertQueryOffer(
  db: Db,
  offer: RawOlxListing,
  now: number,
  model: GenericModel | null,
  valuation: Valuation,
  opts: { queue: boolean }
): { id: string; hits: number[] } {
  const latencyMs = Math.max(0, now - offer.postedAt);
  const condition = offer.condition;
  const id = nextListingId(db, "o");
  const listing: NewListingInput = {
    id,
    source: "olx",
    externalId: offer.externalId,
    url: offer.url,
    title: offer.title,
    description: offer.description,
    price: offer.price,
    city: offer.city,
    district: offer.district,
    category: offer.category || "other",
    modelKey: offer.modelKey ?? model?.key ?? null,
    modelName: offer.modelName ?? model?.name ?? null,
    brand: offer.brand,
    storageGb: offer.storageGb,
    ramGb: offer.ramGb,
    condition,
    color: null,
    sellerName: offer.sellerName,
    sellerRating: null,
    sellerListings: 0,
    sellerNew: offer.sellerNew,
    hasPhoto: offer.hasPhoto,
    postedAt: offer.postedAt,
    caughtAt: now,
    latencyMs,
    refreshedAt: validRefreshedAt(offer.refreshedAt, now),
    // Произвольный query-поиск не измеряет перехват после обновления OLX:
    // такой лот не должен попадать в средние/p95 как ложный ноль.
    discoveryLatencyMs: null,
    discoveryKind: "query",
    isRepost: false,
    phoneProcessedAt: offer.modelKey ? now : null,
    valuation
  };
  let hits: number[] = [];
  withTransaction(db, () => {
    insertListing(db, listing);
    hits = matchAndAlert(
      db,
      { ...offerMatchable(offer), id },
      now,
      { queue: opts.queue }
    );
  });
  return { id, hits };
}

export interface QueryWatchCheckOptions {
  now?: number;
  signal?: AbortSignal;
  /** Ставить ли новые совпадения в очередь Telegram (только плановая проверка). */
  queue?: boolean;
  /** Смещение первой дополнительной страницы; без него проверяется только первая. */
  deepOffset?: number;
  /** Сколько дополнительных страниц максимум дочитать за эту проверку (по умолчанию 1). */
  maxDeepPages?: number;
  /** Момент (epoch ms), после которого новые страницы уже не запрашиваются. */
  deadline?: number;
  /**
   * Граница last_refresh_time (ms), до которой выдача уже прочитана.
   * Если самая старая запись первой страницы новее границы, страница переполнилась.
   */
  frontier?: number | null;
  /**
   * Сколько дополнительных страниц максимум дочитать при переполнении первой страницы
   * (0 — не добирать; граница тогда не сдвигается, чтобы добор повторился позже).
   */
  overflowPages?: number;
}

export interface QueryWatchCheckResult {
  watchlistId: number;
  query: string;
  status: "ok" | "blocked" | "error";
  fetched: number;
  relevant: number;
  inserted: number;
  /** Сколько новых алертов получил именно этот поиск. */
  matched: number;
  note: string;
  retryAfterMs: number | null;
  complete: boolean;
  nextOffset?: number;
  /** Актуальная граница прочитанного last_refresh_time (null — определить не удалось). */
  frontier: number | null;
}

/** Одна проверка одного query-поиска: запрос к OLX → локальный матчинг → дедупликация → сохранение/алерты. */
export async function checkQueryWatchlist(
  db: Db,
  adapter: OlxKzAdapter,
  target: QueryWatchTarget,
  opts: QueryWatchCheckOptions = {}
): Promise<QueryWatchCheckResult> {
  const now = opts.now ?? Date.now();
  const initialFrontier =
    typeof opts.frontier === "number" && Number.isFinite(opts.frontier) && opts.frontier > 0
      ? opts.frontier
      : null;
  const base = {
    watchlistId: target.id,
    query: target.query,
    fetched: 0,
    relevant: 0,
    inserted: 0,
    matched: 0,
    complete: false,
    frontier: initialFrontier
  };
  try {
    const catalogQuery = catalogSearchText(target.parsed);
    const query = catalogQuery ?? searchTextFor(target);
    const fetchOpts = { signal: opts.signal, catalogPhone: Boolean(catalogQuery) };
    const head = await adapter.fetchQueryListings(query, now, fetchOpts);
    const offers = [...head.offers];
    // В очередь попадают новые лоты только с первой страницы и со страниц добора
    // при переполнении; обычные глубокие страницы уведомления не ставят.
    const notifyIds = new Set(head.offers.map((offer) => offer.externalId));
    const seenIds = new Set(notifyIds);
    let fetched = head.organicCount;
    let nextOffset: number | undefined;
    let pageError: { cause: unknown } | undefined;

    // Граница прочитанного (frontier): если первая страница вся новее прежней границы,
    // с прошлого прохода пришло больше страницы объявлений. Дочитываем следующие страницы
    // (до 3), пока не дойдём до границы, чтобы не пропустить вытесненные с первой страницы лоты.
    let frontier: number | null = initialFrontier;
    let frontierNote = "";
    let overflowBlocked: OlxBlockedError | null = null;
    let newestRefresh = pageNewestRefresh(head.offers, now);
    const oldestHead = pageOldestRefresh(head.offers, now);
    const headOverflowed =
      initialFrontier !== null &&
      head.offers.length > 0 &&
      oldestHead !== null &&
      oldestHead > initialFrontier;
    const overflowMax = Math.min(
      QUERY_WATCH_FRONTIER_MAX_BACKFILL_PAGES,
      Math.max(0, Math.floor(opts.overflowPages ?? 0))
    );
    if (headOverflowed && overflowMax > 0) {
      let reached = false;
      let stoppedEarly = false;
      let overflowError: { cause: unknown } | undefined;
      let offset = adapter.pageSize;
      for (let i = 0; i < overflowMax; i++) {
        if (i > 0) {
          await pause(DEEP_PAGE_PAUSE_MS);
          if (opts.signal?.aborted) break;
        }
        if (opts.signal?.aborted) break;
        if (opts.deadline != null && Date.now() >= opts.deadline) {
          stoppedEarly = true;
          break;
        }
        try {
          const page = await adapter.fetchQueryListings(query, now, { ...fetchOpts, offset });
          fetched += page.organicCount;
          for (const offer of page.offers) {
            notifyIds.add(offer.externalId);
            if (seenIds.has(offer.externalId)) continue;
            seenIds.add(offer.externalId);
            offers.push(offer);
          }
          const pageNewest = pageNewestRefresh(page.offers, now);
          if (pageNewest != null && (newestRefresh === null || pageNewest > newestRefresh)) {
            newestRefresh = pageNewest;
          }
          offset += adapter.pageSize;
          if (page.organicCount === 0 || page.offers.length === 0 || pageReached(page.offers, initialFrontier, now)) {
            reached = true;
            break;
          }
        } catch (cause) {
          overflowError = { cause };
          if (cause instanceof OlxBlockedError) overflowBlocked = cause;
          break;
        }
      }
      if (!opts.signal?.aborted) {
        if (overflowError || stoppedEarly) {
          // Граница остаётся прежней: следующий проход снова закроет тот же разрыв.
          frontier = initialFrontier;
          if (overflowBlocked) {
            frontierNote = "";
          } else if (overflowError) {
            frontierNote = `; добор после переполнения не удался: ${String(overflowError.cause)}`;
          } else {
            frontierNote = "; добор после переполнения отложен по времени";
          }
        } else {
          frontier =
            newestRefresh !== null && newestRefresh > initialFrontier ? newestRefresh : initialFrontier;
          if (!reached) {
            // Даже если 3 страниц не хватило, границу двигаем на самое новое прочитанное,
            // чтобы не перечитывать тот же разрыв бесконечно; хвост доберёт глубокий обход.
            frontierNote = `; граница не достигнута за ${overflowMax} стр.`;
          }
        }
      }
    } else if (!headOverflowed) {
      if (initialFrontier === null) frontier = newestRefresh;
      else if (newestRefresh !== null && newestRefresh > initialFrontier) frontier = newestRefresh;
    }
    // Если первая страница переполнилась, а добор в этом проходе не разрешён (overflowPages = 0),
    // граница не сдвигается: следующий лёгкий проход дочитает вытесненные лоты.
    // Ссылку `links.next` OLX может не прислать даже на неполной странице; заполненная
    // страница считается признаком продолжения, а лишний запрос пустой страницы безвреден.
    const hasNext = (batch: typeof head) => batch.hasNextPage === true || batch.organicCount >= adapter.pageSize;
    let lastHasNext = hasNext(head);
    let deepOffset = opts.deepOffset;
    const maxDeepPages = Math.max(0, Math.floor(opts.maxDeepPages ?? 1));
    let deepFetched = 0;
    while (deepOffset !== undefined && lastHasNext && deepFetched < maxDeepPages && !opts.signal?.aborted) {
      const offset = Math.max(adapter.pageSize, Math.floor(deepOffset));
      if (opts.deadline != null && Date.now() >= opts.deadline) {
        nextOffset = offset;
        break;
      }
      if (deepFetched > 0) {
        await pause(DEEP_PAGE_PAUSE_MS);
        if (opts.signal?.aborted) break;
        if (opts.deadline != null && Date.now() >= opts.deadline) {
          nextOffset = offset;
          break;
        }
      }
      try {
        const page = await adapter.fetchQueryListings(query, now, { ...fetchOpts, offset });
        for (const offer of page.offers) {
          if (seenIds.has(offer.externalId)) continue;
          seenIds.add(offer.externalId);
          offers.push(offer);
        }
        fetched += page.organicCount;
        deepFetched++;
        lastHasNext = hasNext(page);
        if (lastHasNext) {
          nextOffset = offset + adapter.pageSize;
          deepOffset = nextOffset;
        } else {
          nextOffset = undefined;
          deepOffset = undefined;
        }
      } catch (cause) {
        pageError = { cause };
        // Повторим именно эту страницу в следующий раз; уже полученные страницы сохранятся.
        nextOffset = offset;
        break;
      }
    }
    if (opts.signal?.aborted) {
      return { ...base, status: "error", note: "проверка остановлена", retryAfterMs: null };
    }
    const relevant = offers.filter((offer) => matchListing(target.parsed, offerMatchable(offer)));
    // Ограничения поиска (например, бюджет) не должны занижать выборку рынка.
    const models = new Map<string, GenericModel>();
    const offersByModel = new Map<string, Map<string, Comp>>();
    if (!catalogQuery) {
      for (const offer of offers) {
        const model = detectGenericModel(offer.title, "", offer.category);
        if (!model) continue;
        models.set(offer.externalId, model);
        let comps = offersByModel.get(model.key);
        if (!comps) {
          comps = new Map();
          offersByModel.set(model.key, comps);
        }
        comps.set(offer.externalId, { price: offer.price, city: offer.city, condition: offer.condition, storageGb: null });
      }
    }
    // Старые публикации вставляем первыми: более свежие получают больший id и оказываются выше в ленте
    relevant.sort((a, b) => a.postedAt - b.postedAt);

    const existsStmt = db.prepare("SELECT id FROM listings WHERE source = 'olx' AND external_id = ? LIMIT 1");
    const seenStmt = db.prepare("SELECT 1 AS x FROM olx_seen_offers WHERE external_id = ? LIMIT 1");
    let inserted = 0;
    let matched = 0;
    for (const offer of relevant) {
      if (opts.signal?.aborted) {
        return {
          ...base,
          fetched,
          relevant: relevant.length,
          inserted,
          matched,
          status: "error",
          note: "проверка остановлена",
          retryAfterMs: null
        };
      }
      const model = models.get(offer.externalId) ?? null;
      const comps: Comp[] = [];
      if (model) {
        for (const [id, comp] of offersByModel.get(model.key) ?? []) {
          if (id !== offer.externalId) comps.push(comp);
        }
      }
      const existing = existsStmt.get(offer.externalId) as { id: string } | undefined;
      if (existing) {
        const shouldNotify = opts.queue === true && notifyIds.has(offer.externalId);
        let row = getListingRow(db, existing.id);
        if (!row) continue;
        if (catalogQuery && row.phone_processed_at == null) {
          const hits = enrichGenericPhoneListing(db, row, offer, now, shouldNotify, target.id);
          if (hits > 0) {
            matched += hits;
            continue;
          }
          row = getListingRow(db, existing.id) ?? row;
        }
        let hits: number[] = [];
        withTransaction(db, () => {
          const current = getListingRow(db, existing.id) ?? row;
          if (current.discovery_kind === "query" && current.phone_processed_at == null &&
              model && (comps.length || current.market_estimate == null)) {
            const valuation = valueQueryOffer(offer, model, comps, current.latency_ms);
            const oldPrice = current.price;
            updateListingValuation(db, current.id, offer.price, valuation);
            db.prepare("UPDATE listings SET model_key = ?, model_name = ? WHERE id = ?")
              .run(model.key, model.name, current.id);
            if (offer.price !== oldPrice) {
              recordListingPriceChange(db, current.id, oldPrice, offer.price, now);
              if (offer.price < oldPrice && shouldNotify) {
                notifyPriceDrop(
                  db,
                  {
                    id: current.id,
                    title: offer.title,
                    price: offer.price,
                    city: offer.city,
                    discountPct: valuation.discountPct,
                    verdict: valuation.verdict,
                    score: valuation.score,
                    url: offer.url,
                    source: "olx"
                  },
                  oldPrice,
                  now
                );
              }
            }
          } else if (offer.price !== current.price) {
            applyListingPrice(db, current, offer.price, now, { queue: shouldNotify });
          }
          // Матчеру нужен уже обновлённый лот (цена/модель), а не снимок до записи.
          const updated = getListingRow(db, existing.id) ?? current;
          // Существующему объявлению — только in-app алерт новому поиску, без Telegram.
          hits = matchAndAlert(db, rowMatchable(updated), now, { watchlistId: target.id, queue: false });
        });
        if (hits.includes(target.id)) matched++;
        continue;
      }
      // Лот уже был в базе и удалён ретеншном: это не новый лот и не повод
      // повторно присылать уведомление или воскрешать объявление.
      if (seenStmt.get(offer.externalId)) continue;
      if (offer.modelKey) comps.push(...getComps(db, offer.modelKey, "", now - COMPS_RETRO_MS, "olx"));
      const latencyMs = Math.max(0, now - offer.postedAt);
      const valuation = valueQueryOffer(offer, model, comps, latencyMs);
      const res = insertQueryOffer(db, offer, now, model, valuation, {
        queue: opts.queue === true && notifyIds.has(offer.externalId) &&
          (!catalogQuery || latencyMs <= adapter.freshnessHours * 3600_000)
      });
      inserted++;
      if (res.hits.includes(target.id)) matched++;
    }

    const blocked =
      pageError?.cause instanceof OlxBlockedError ? pageError.cause : overflowBlocked;
    const summary = `OLX-запрос «${target.query}»: просмотрено ${fetched}, релевантных ${relevant.length}, новых ${inserted}, совпадений ${matched}`;
    const suffix = pageError
      ? `; следующая страница: ${String(pageError.cause)}`
      : overflowBlocked
        ? `; добор после переполнения: ${overflowBlocked.message}`
        : frontierNote;
    return {
      ...base,
      status: blocked ? "blocked" : pageError ? "error" : "ok",
      fetched,
      relevant: relevant.length,
      inserted,
      matched,
      complete: !pageError && nextOffset === undefined,
      nextOffset,
      frontier,
      retryAfterMs: blocked?.retryAfterMs ?? null,
      note: `${summary}${suffix}`
    };
  } catch (err) {
    if (opts.signal?.aborted) {
      return { ...base, status: "error", note: "проверка остановлена", retryAfterMs: null };
    }
    if (err instanceof OlxBlockedError) {
      return { ...base, status: "blocked", note: err.message, retryAfterMs: err.retryAfterMs };
    }
    const message = err instanceof Error && err.message ? err.message : String(err);
    return { ...base, status: "error", note: message, retryAfterMs: null };
  }
}

export interface QueryWatchBatchOptions {
  now?: number;
  signal?: AbortSignal;
  queue?: boolean;
  watchlistId?: number;
  /** Поиски, для которых этот проход ещё тихий добор: для них queue принудительно false. */
  backfillWatchlistIds?: ReadonlySet<number> | readonly number[];
  /** Плановый обход: первая страница и продолжение для каждого поиска отдельно. */
  deepOffsets?: ReadonlyMap<number, number>;
  /** Сколько дополнительных страниц выдачи максимум читать на поиск за этот вызов (0 — только первая). */
  scanPages?: number;
  /** Момент (epoch ms), после которого не начинать новые страницы (для ограниченной проверки при создании). */
  deadline?: number;
  /** Границы прочитанного last_refresh_time по поискам (для добора при переполнении первой страницы). */
  frontiers?: ReadonlyMap<number, number>;
  /** Сколько дополнительных страниц дочитывать при переполнении первой страницы (0 — не добирать). */
  overflowPages?: number;
  includeCatalog?: boolean;
}

export interface QueryWatchBatchResult {
  status: "ok" | "blocked" | "error";
  results: QueryWatchCheckResult[];
  checked: number;
  fetched: number;
  inserted: number;
  matched: number;
  retryAfterMs: number | null;
  note: string;
}

/** Последовательная проверка активных query-поисков (или одного по watchlistId). */
export async function checkQueryWatchlists(
  db: Db,
  adapter: OlxKzAdapter,
  opts: QueryWatchBatchOptions = {}
): Promise<QueryWatchBatchResult> {
  const targets = getActiveQueryWatchlists(db, opts.watchlistId, opts.includeCatalog);
  const results: QueryWatchCheckResult[] = [];
  const backfill = opts.backfillWatchlistIds ? new Set(opts.backfillWatchlistIds) : null;
  let fetched = 0;
  let inserted = 0;
  let matched = 0;
  let errorCount = 0;
  let firstErrorNote: string | null = null;
  const scanPages = Math.max(0, Math.floor(opts.scanPages ?? 0));

  for (const target of targets) {
    if (opts.signal?.aborted) {
      return {
        status: "error",
        results,
        checked: results.length,
        fetched,
        inserted,
        matched,
        retryAfterMs: null,
        note: "проверка остановлена"
      };
    }
    const deepOffset = scanPages > 0 ? opts.deepOffsets?.get(target.id) ?? adapter.pageSize : undefined;
    const res = await checkQueryWatchlist(db, adapter, target, {
      now: opts.now,
      signal: opts.signal,
      queue: backfill?.has(target.id) ? false : opts.queue,
      deepOffset,
      maxDeepPages: scanPages > 0 ? scanPages : undefined,
      deadline: opts.deadline,
      frontier: opts.frontiers?.get(target.id),
      overflowPages: opts.overflowPages
    });
    results.push(res);
    fetched += res.fetched;
    inserted += res.inserted;
    matched += res.matched;
    if (res.status === "blocked") {
      // 403/429 — общая блокировка OLX: останавливаем проход и ждём Retry-After.
      return {
        status: "blocked",
        results,
        checked: results.length,
        fetched,
        inserted,
        matched,
        retryAfterMs: res.retryAfterMs,
        note: res.note
      };
    }
    if (opts.signal?.aborted) {
      return {
        status: "error",
        results,
        checked: results.length,
        fetched,
        inserted,
        matched,
        retryAfterMs: null,
        note: "проверка остановлена"
      };
    }
    if (res.status === "error") {
      // Ошибка одного независимого поиска не должна лишать проверки остальные.
      errorCount++;
      if (firstErrorNote == null) firstErrorNote = res.note;
    }
  }

  if (errorCount > 0) {
    return {
      status: "error",
      results,
      checked: results.length,
      fetched,
      inserted,
      matched,
      retryAfterMs: null,
      note: `ошибки в ${errorCount} из ${results.length} поисков: ${firstErrorNote ?? "неизвестная ошибка"}`
    };
  }

  return {
    status: "ok",
    results,
    checked: results.length,
    fetched,
    inserted,
    matched,
    retryAfterMs: null,
    note:
      targets.length === 0
        ? "нет активных целевых поисков"
        : `проверено поисков ${results.length}, просмотрено ${fetched}, сохранено ${inserted}, совпадений ${matched}`
  };
}

export interface QueryWatchLoopHandle {
  start: () => void;
  stop: () => void;
  /** Разбудить цикл: пересчитать режим и сделать проход вне очереди (например, после переключения fast-режима). */
  wake: () => void;
  whenIdle: () => Promise<void>;
}

export interface QueryWatchLoopOptions {
  /** Текущее состояние fast-режима (читается на каждом проходе). */
  isFastMode?: () => boolean;
  /** Интервал лёгкого прохода в fast-режиме (только первая страница), мс. */
  fastIntervalMs?: number;
  /** Интервал полного глубокого обхода в fast-режиме, мс. */
  fastFullScanMs?: number;
  now?: () => number;
}

/**
 * Последовательный цикл проверки query-поисков: стартовый добор выполняется тихо
 * (queue:false) отдельно для каждого поиска, который ещё не завершил первый успешный
 * проход; новые и уже догруженные поиски идут в плановом режиме (queue:true).
 * В fast-режиме лёгкий проход (первая страница) идёт чаще, а полный глубокий обход
 * с курсорами — реже (по умолчанию раз в 10 минут); стартовый добор всегда глубокий.
 * Лёгкие проходы хранят для каждого поиска границу прочитанного last_refresh_time (frontier):
 * если первая страница целиком новее границы (за интервал пришло больше страницы лотов
 * или OLX отдал накопленный батч), дочитываются следующие страницы (до 3) до границы,
 * а новые лоты с них тоже ставятся в очередь уведомлений. Ошибка дополнительной страницы
 * не сдвигает границу — следующий лёгкий проход повторит добор.
 * При блокировке/ошибке — локальный экспоненциальный backoff (до 15 минут),
 * а Retry-After от OLX учитывается как минимальная пауза (может быть длиннее 15 минут).
 * Без параллельных проходов.
 */
export function createQueryWatchLoop(
  db: Db,
  adapter: OlxKzAdapter,
  intervalMs: number,
  log: (message: string) => void,
  opts: QueryWatchLoopOptions = {}
): QueryWatchLoopHandle {
  const baseInterval = Math.max(
    100,
    Math.round(Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : QUERY_WATCH_DEFAULT_INTERVAL_MS)
  );
  const rawFastInterval = opts.fastIntervalMs ?? 15_000;
  const fastInterval = Math.max(
    100,
    Math.round(Number.isFinite(rawFastInterval) && rawFastInterval > 0 ? rawFastInterval : 15_000)
  );
  const rawFastFull = opts.fastFullScanMs ?? 10 * 60_000;
  const fastFullScanMs = Math.max(
    fastInterval,
    Math.round(Number.isFinite(rawFastFull) && rawFastFull > 0 ? rawFastFull : 10 * 60_000)
  );
  const isFastMode = opts.isFastMode ?? (() => false);
  const clock = opts.now ?? (() => Date.now());
  let stopRequested = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abort: AbortController | null = null;
  let inFlight: Promise<void> | null = null;
  let failures = 0;
  let wakeRequested = false;
  // Момент последнего успешного глубокого прохода в fast-режиме.
  let lastDeepAt: number | null = null;
  // Поиски, ещё не завершившие стартовый тихий добор. Снимок берётся на первом проходе,
  // чтобы созданные позже поиски сразу работали в плановом режиме (queue:true).
  let pendingBackfill: Set<number> | null = null;
  // Граница прочитанного last_refresh_time по каждому поиску (загружается из БД,
  // чтобы перезапуск не терял frontier). Нужна лёгким проходам, чтобы заметить
  // переполнение первой страницы и дочитать хвост.
  const frontiers = loadQueryFrontiers(db);

  const schedule = (delay: number): void => {
    if (stopRequested) return;
    timer = setTimeout(() => {
      timer = null;
      startPass();
    }, delay);
    timer.unref?.();
  };

  const runPass = async (): Promise<void> => {
    const controller = new AbortController();
    abort = controller;
    if (pendingBackfill === null) {
      pendingBackfill = new Set(getActiveQueryWatchlists(db, undefined, true).map((t) => t.id));
    }
    const fastMode = isFastMode();
    const deepPass =
      !fastMode ||
      lastDeepAt === null ||
      pendingBackfill.size > 0 ||
      clock() - lastDeepAt >= fastFullScanMs;
    const backfillSnapshot = new Set(pendingBackfill);
    const hadBackfill = backfillSnapshot.size > 0;
    // Курсоры глубокого обхода читаем из БД на каждом проходе: их может обновить
    // немедленная проверка при создании поиска, а перезапуск не должен сбрасывать прогресс.
    const deepOffsets = loadQueryDeepOffsets(db);
    let res: QueryWatchBatchResult | null = null;
    let failure: string | null = null;
    try {
      res = await checkQueryWatchlists(db, adapter, {
        signal: controller.signal,
        queue: true,
        backfillWatchlistIds: backfillSnapshot,
        deepOffsets,
        scanPages: deepPass ? QUERY_WATCH_DEEP_PAGES_PER_PASS : 0,
        frontiers,
        // Добор при переполнении первой страницы — только в лёгких проходах:
        // полный глубокий обход и так читает дальше по своим курсорам.
        overflowPages: deepPass ? 0 : QUERY_WATCH_FRONTIER_MAX_BACKFILL_PAGES,
        includeCatalog: true
      });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (stopRequested) return;

    if (res) {
      // Успешный поиск завершает свой стартовый добор даже внутри частично упавшего прохода.
      for (const result of res.results) {
        if (result.status === "ok") pendingBackfill.delete(result.watchlistId);
        if (result.frontier != null) frontiers.set(result.watchlistId, result.frontier);
        else frontiers.delete(result.watchlistId);
        // Лёгкий fast-проход не трогает курсоры глубокого обхода.
        if (!deepPass) continue;
        if (result.nextOffset !== undefined) deepOffsets.set(result.watchlistId, result.nextOffset);
        else if (result.complete) deepOffsets.delete(result.watchlistId);
      }
      // Выключенные/удалённые во время прохода поиски не держим в очереди добора и границах.
      const activeIds = new Set(getActiveQueryWatchlists(db, undefined, true).map((t) => t.id));
      for (const id of deepOffsets.keys()) {
        if (!activeIds.has(id)) deepOffsets.delete(id);
      }
      for (const id of [...pendingBackfill]) {
        if (!activeIds.has(id)) pendingBackfill.delete(id);
      }
      for (const id of [...frontiers.keys()]) {
        if (!activeIds.has(id)) frontiers.delete(id);
      }
      saveQueryFrontiers(db, frontiers);
      if (deepPass) saveQueryDeepOffsets(db, deepOffsets);
    }

    if (res && res.status === "ok") {
      const recovered = failures > 0;
      failures = 0;
      if (deepPass) lastDeepAt = clock();
      const remaining = pendingBackfill.size;
      const mode = hadBackfill
        ? remaining > 0
          ? `добор без уведомлений, осталось поисков: ${remaining}`
          : "добор без уведомлений завершён"
        : fastMode
          ? deepPass
            ? "полный обход (fast)"
            : "быстрый проход (fast)"
          : "плановая проверка";
      if (res.checked > 0 && (hadBackfill || recovered || res.inserted > 0 || res.matched > 0)) {
        log(`[sweep] Поиски по запросу (${mode}): ${res.note}`);
      }
      if (wakeRequested) {
        wakeRequested = false;
        schedule(0);
      } else {
        schedule(isFastMode() ? fastInterval : baseInterval);
      }
      return;
    }

    failures += 1;
    const activeBase = fastMode ? fastInterval : baseInterval;
    const localDelay = Math.min(QUERY_WATCH_MAX_BACKOFF_MS, activeBase * 2 ** Math.min(failures, 4));
    const retryAfter = res?.status === "blocked" ? res.retryAfterMs : null;
    // Сначала ограничиваем только локальный бэкофф; серверный Retry-After — минимальная пауза.
    const delay = Math.min(
      QUERY_WATCH_MAX_TIMER_MS,
      Math.max(Math.round(localDelay), retryAfter ?? 0)
    );
    const note = res ? res.note : failure ?? "неизвестная ошибка";
    log(
      `[sweep] Поиски по запросу (${res?.status ?? "error"}): ${note}. Следующая попытка через ${Math.round(delay / 1000)} с.`
    );
    if (wakeRequested) {
      wakeRequested = false;
      schedule(0);
    } else {
      schedule(delay);
    }
  };

  const startPass = (): void => {
    if (stopRequested || inFlight) return;
    const task = runPass().catch((err) => {
      if (!stopRequested) {
        log(`[sweep] Поиски по запросу: внутренняя ошибка цикла: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    inFlight = task;
    void task.finally(() => {
      if (abort) abort = null;
      if (inFlight === task) inFlight = null;
    });
  };

  return {
    start: () => {
      startPass();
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
        startPass();
      }
    },
    whenIdle: async () => {
      const task = inFlight;
      if (!task) return;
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
