import type { ParsedQuery, ParsedToken } from "../server/domain/normalize";
import type { Confidence, Valuation, ValuationReason, Verdict } from "../server/domain/valuation";
import type {
  AccessLevel,
  AccessStateDTO,
  CapabilityDTO,
  CapabilityId,
  CapabilityStage
} from "./capabilities";

export type { ParsedQuery, ParsedToken, Confidence, Valuation, ValuationReason, Verdict };
export type { AccessLevel, AccessStateDTO, CapabilityDTO, CapabilityId, CapabilityStage };

export type RiskSeverity = "low" | "medium" | "high";
export type ConditionKey = "like_new" | "good" | "used" | "damaged";
export type ListingStatus = "new" | "contacted" | "bought" | "declined";
/** Источник замера перехвата: обычный категорийный опрос, первичный добор или произвольный query-поиск. */
export type DiscoveryKind = "category" | "query" | "backfill";
/** Вид записи истории цен: первый замер, снижение или рост. */
export type PriceHistoryKind = "initial" | "drop" | "rise";

export interface PriceHistoryPointDTO {
  id: number;
  price: number;
  oldPrice: number | null;
  observedAt: number;
  kind: PriceHistoryKind;
}

export interface RiskFlagDTO {
  code: string;
  label: string;
  severity: RiskSeverity;
}

export interface ListingDTO {
  id: string;
  source: string;
  url: string;
  title: string;
  description: string;
  price: number;
  /** Предыдущая цена до последнего изменения; null — цена не менялась. */
  previousPrice: number | null;
  /** Момент последнего изменения цены (мс); null — цена не менялась. */
  priceChangedAt: number | null;
  currency: string;
  city: string;
  district: string | null;
  /** Категория OLX (например, phones / electronics / other); у демо-лотов — phones. */
  category: string;
  modelKey: string | null;
  modelName: string | null;
  brand: string | null;
  storageGb: number | null;
  ramGb: number | null;
  condition: ConditionKey;
  color: string | null;
  sellerName: string;
  sellerRating: number | null;
  sellerListings: number;
  sellerNew: boolean;
  hasPhoto: boolean;
  postedAt: number;
  caughtAt: number;
  /** Возраст объявления (от публикации) в момент обнаружения, мс. */
  latencyMs: number;
  /** OLX last_refresh_time на момент обнаружения (мс); null — неизвестно или невалидно. */
  refreshedAt: number | null;
  /** Перехват после обновления OLX (мс); null — нет пригодного замера (legacy, query-поиск, невалидный refreshedAt). */
  discoveryLatencyMs: number | null;
  /** Источник замера перехвата; null — legacy-запись. */
  discoveryKind: DiscoveryKind | null;
  marketEstimate: number | null;
  rangeLow: number | null;
  rangeHigh: number | null;
  discountPct: number | null;
  discountAbs: number | null;
  score: number | null;
  verdict: Verdict;
  confidence: Confidence | null;
  comps: number | null;
  favorite: boolean;
  status: ListingStatus;
  isRepost: boolean;
  risk: RiskFlagDTO[];
  /** Сколько поисков сработало по этому лоту (из таблицы alerts). */
  alertCount: number;
}

export interface ListingDetailDTO extends ListingDTO {
  valuation: Valuation | null;
  /** История цены от новых замеров к старым (первый замер, снижения и роста). */
  priceHistory: PriceHistoryPointDTO[];
  matchedWatchlists: { id: number; query: string; name: string }[];
}

export interface ListingQuery {
  q?: string;
  verdict?: Verdict | "all";
  city?: string;
  model?: string;
  minDiscount?: number;
  minPrice?: number;
  maxPrice?: number;
  sort?: "caught" | "discount" | "score" | "price_asc" | "price_desc";
  favorite?: boolean;
  alerted?: boolean;
  /** Показать объявления, по которым сработал конкретный поиск (алерт этого watchlist). */
  watchlistId?: number;
  status?: ListingStatus;
  limit?: number;
  offset?: number;
}

export interface ListingsResponse {
  items: ListingDTO[];
  total: number;
  limit: number;
  offset: number;
  now: number;
}

export interface HourBucket {
  hourStart: number;
  count: number;
  deals: number;
}

export interface StatsDTO {
  now: number;
  ingestMode: "demo" | "olx";
  /** Канал уведомлений активен: Telegram настроен и внешние уведомления включены. */
  telegram: boolean;
  /** Telegram настроен для текущего режима (независимо от выключателя в настройках). */
  telegramConfigured: boolean;
  notificationsPending: number;
  listingsTotal: number;
  listings24h: number;
  deals24h: number;
  suspicious24h: number;
  alerts24h: number;
  watchlistsActive: number;
  /** Средний перехват после обновления OLX за 24 ч; null — нет пригодных замеров. */
  avgLatencySec: number | null;
  /** 95-й перцентиль перехвата после обновления OLX за 24 ч; null — нет пригодных замеров. */
  p95LatencySec: number | null;
  /** Сколько лотов за 24 ч дали пригодный замер перехвата (без backfill и query-лотов). */
  latencySampleCount: number;
  medianDiscountPct: number | null;
  bestDeal: { id: string; title: string; price: number; discountPct: number; city: string } | null;
  hourly: HourBucket[];
  verdicts24h: Record<string, number>;
  topModels: { modelName: string; count: number; deals: number }[];
  topCities: { city: string; count: number }[];
}

export interface WatchlistDTO {
  id: number;
  query: string;
  /** Название поиска; если не задано — совпадает с query. */
  name: string;
  parsed: ParsedQuery;
  active: boolean;
  /** Отправлять ли совпадения этого поиска во внешний канал (in-app алерты остаются всегда). */
  notify: boolean;
  /**
   * Порог скидки для этого поиска; null — без отдельного порога
   * (применяется только глобальный порог из настроек уведомлений).
   */
  minDiscountPct: number | null;
  createdAt: number;
  /** Пожизненный счётчик совпадений (включая удалённые ретеншном алерты). */
  matchesTotal: number;
  /** Сколько совпадений поиска доступно в ленте сейчас (по сохранённым алертам). */
  currentMatches: number;
  lastMatchAt: number | null;
}

export interface CreateWatchlistResponse {
  watchlist: WatchlistDTO;
  retroMatched: number;
  checked: number;
  /** Сколько совпадений дала немедленная проверка запроса (для обычных телефонных поисков — 0). */
  matched: number;
  /**
   * Поиск создан на паузе, потому что на бесплатном тарифе уже активен другой поиск.
   * Пользователь сам выбирает, какой поиск оставить активным.
   */
  pausedByLimit?: boolean;
}

export interface AlertDTO {
  id: number;
  listingId: string;
  watchlistId: number;
  watchlistQuery: string;
  /** Отображаемое название поиска (name или query, если название не задано). */
  watchlistName: string;
  createdAt: number;
  listing: ListingDTO;
}

export interface CoverageCityDTO {
  name: string;
  listings24h: number;
  deals24h: number;
  avgLatencySec: number | null;
  lastSweepAt: number | null;
}

export interface CrawlRunDTO {
  id: number;
  source: string;
  city: string | null;
  startedAt: number;
  durationMs: number;
  fetched: number;
  inserted: number;
  status: string;
  note: string | null;
}

export interface CoverageDTO {
  mode: "demo" | "olx";
  now: number;
  cities: CoverageCityDTO[];
  runs: CrawlRunDTO[];
  totals: {
    runs24h: number;
    blocked24h: number;
    /** Доля успешных обходов за 24 ч; null, если обходов ещё не было. */
    okRatePct: number | null;
    fetched24h: number;
    inserted24h: number;
  };
  /** Выгодные объявления текущего источника за 24 ч (не смешиваются с другим источником). */
  deals24h: number;
  /** Почасовая активность текущего источника за 24 ч. */
  hourly: HourBucket[];
  /** Средний перехват текущего источника за 24 ч; null, если объявлений нет. */
  avgLatencySec: number | null;
  /** Канал уведомлений активен: Telegram настроен и внешние уведомления включены. */
  telegram: boolean;
  telegramConfigured: boolean;
  notificationsPending: number;
  lastSweepAt: number | null;
}

export interface TickResponse {
  created: ListingDTO[];
  alerts: number;
}

/* ─────────── Статус работы: диагностика и обновления ─────────── */

export type DiagnosticStatus = "ok" | "warn" | "error" | "info";

export interface DiagnosticCheckDTO {
  id: string;
  title: string;
  status: DiagnosticStatus;
  summary: string;
  detail: string | null;
}

export interface DiagnosticsDTO {
  /** Итог: error — есть проблемы, warn — есть замечания, ok — всё в порядке. */
  status: "ok" | "warn" | "error";
  /** true, если нет ошибок (предупреждения допустимы). */
  ok: boolean;
  checkedAt: number;
  mode: "demo" | "olx";
  version: string;
  /** Канал сборки: public или personal. */
  channel: string;
  /** Режим доступа и включённые возможности (нейтральная модель beta/free/pro). */
  access: AccessStateDTO;
  uptimeSec: number;
  summary: string;
  checks: DiagnosticCheckDTO[];
  /** Готовый текстовый отчёт для кнопки «Скопировать отчёт». */
  report: string;
}

export interface FastModeDTO {
  /** Включён ли ускоренный режим сбора и отправки уведомлений. */
  enabled: boolean;
}

export interface WebUpdateStatusDTO {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  releaseName: string | null;
  publishedAt: string | null;
  releaseNotes: string | null;
  checkedAt: number | null;
  error: string | null;
  /** Веб-пульт не заменяет себя сам: обновление на сервере выполняется вручную. */
  canInstall: false;
  source: "github" | "cache" | "none";
}

export type DesktopUpdatePhase =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "verifying"
  | "preparing"
  | "ready"
  | "applying"
  | "error";

export interface UpdateLastResult {
  status: "success" | "rolled-back" | "failed";
  fromVersion: string;
  toVersion: string;
  at: number;
  message: string;
  backupKept?: boolean;
}

export interface DesktopUpdateState {
  phase: DesktopUpdatePhase;
  supported: boolean;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  publishedAt: string | null;
  assetName: string | null;
  receivedBytes: number;
  totalBytes: number;
  percent: number | null;
  canCheck: boolean;
  canDownload: boolean;
  canCancel: boolean;
  canApply: boolean;
  checkedAt: number | null;
  error: string | null;
  message: string | null;
  blockedReason: string | null;
  lastResult: UpdateLastResult | null;
}
