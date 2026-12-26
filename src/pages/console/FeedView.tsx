import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useOutletContext, useSearchParams } from "react-router-dom";
import { Bell, Flag, MapPin, Plus, RefreshCw, Search, Star, TriangleAlert, X } from "lucide-react";
import type { ListingDTO, ListingDetailDTO, Verdict } from "../../../shared/types";
import { api, type ListingSearch } from "../../lib/api";
import {
  cx,
  formatDateTime,
  formatDiscountToMarket,
  formatDurationMs,
  formatNumber,
  formatTenge,
  formatTimeSec,
  plural,
  timeAgo
} from "../../lib/format";
import { normalizePriceInput, priceParam, priceRangeError } from "../../lib/priceFilter";
import { STATUS_LABEL } from "../../lib/labels";
import { usePolling } from "../../lib/usePolling";
import { useMediaQuery, useNow } from "../../lib/useNow";
import { categoryLabel } from "../../lib/labels";
import { loadFeedPreferences, saveFeedPreferences } from "../../lib/feedPreferences";
import { openOlxListing } from "../../lib/olx";
import { isTelegramMiniApp } from "../../lib/telegram";
import { Led, RadarGlyph, Screw, VerdictBadge } from "../../components/ui";
import { Inspector } from "../../components/Inspector";
import { ListingReportDialog, type ListingReportTarget } from "../../components/ListingReportDialog";
import type { ConsoleOutletContext } from "./ConsoleLayout";

type SortKey = NonNullable<ListingSearch["sort"]>;

interface Filters {
  q: string;
  verdict: Verdict | "all";
  city: string;
  minPrice: string;
  maxPrice: string;
  sort: SortKey;
  alerted: boolean;
  favorite: boolean;
}

const DEFAULT_FILTERS: Filters = {
  q: "",
  verdict: "all",
  city: "",
  minPrice: "",
  maxPrice: "",
  sort: "caught",
  alerted: true,
  favorite: false
};

const PAGE = 30;

const VERDICT_TABS: { value: Verdict | "all"; label: string }[] = [
  { value: "all", label: "Все" },
  { value: "deal", label: "Выгодные" },
  { value: "suspicious", label: "Проверь" },
  { value: "fair", label: "По рынку" },
  { value: "overpriced", label: "Дорого" },
  { value: "unknown", label: "Без оценки" }
];

function ListSkeleton() {
  return (
    <div className="skeletons" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="skeleton">
          <span className="skeleton__rail" />
          <span className="skeleton__lines">
            <span />
            <span />
          </span>
          <span className="skeleton__price" />
        </div>
      ))}
    </div>
  );
}

export function FeedView() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = searchParams.get("id");
  const rawWatchlistId = searchParams.get("watchlistId");
  const parsedWatchlistId = rawWatchlistId != null && /^\d+$/.test(rawWatchlistId) ? Number(rawWatchlistId) : NaN;
  const watchlistId =
    Number.isSafeInteger(parsedWatchlistId) && parsedWatchlistId > 0 ? parsedWatchlistId : null;
  const isDesktop = useMediaQuery("(min-width: 1120px)");
  const now = useNow(1000);

  const [filters, setFilters] = useState<Filters>(() => ({
    ...DEFAULT_FILTERS,
    ...loadFeedPreferences()
  }));
  const [debouncedQ, setDebouncedQ] = useState("");

  // Город, сортировка и «По моим поискам» запоминаются между открытиями пульта.
  useEffect(() => {
    saveFeedPreferences({ city: filters.city, sort: filters.sort, alerted: filters.alerted });
  }, [filters.city, filters.sort, filters.alerted]);
  const [pagesLoaded, setPagesLoaded] = useState(1);
  const [watchlistLabel, setWatchlistLabel] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQ(filters.q.trim()), 250);
    return () => window.clearTimeout(t);
  }, [filters.q]);

  // Название поиска для плашки фильтра «Показать совпадения»
  useEffect(() => {
    if (watchlistId == null) {
      setWatchlistLabel(null);
      return;
    }
    let cancelled = false;
    api
      .watchlists()
      .then((res) => {
        if (cancelled) return;
        const found = res.items.find((w) => w.id === watchlistId);
        setWatchlistLabel(found ? found.name : null);
      })
      .catch(() => {
        if (!cancelled) setWatchlistLabel(null);
      });
    return () => {
      cancelled = true;
    };
  }, [watchlistId]);

  useEffect(() => {
    setPagesLoaded(1);
  }, [
    debouncedQ,
    filters.verdict,
    filters.city,
    filters.minPrice,
    filters.maxPrice,
    filters.sort,
    filters.alerted,
    filters.favorite,
    watchlistId
  ]);

  function setF<K extends keyof Filters>(key: K, value: Filters[K]) {
    setFilters((f) => ({ ...f, [key]: value }));
  }

  const minPrice = priceParam(filters.minPrice);
  const maxPrice = priceParam(filters.maxPrice);
  const priceError = priceRangeError(filters.minPrice, filters.maxPrice);
  const params: ListingSearch = {
    q: debouncedQ || undefined,
    verdict: filters.verdict,
    city: filters.city || undefined,
    minPrice,
    maxPrice,
    sort: filters.sort,
    alerted: filters.alerted || undefined,
    favorite: filters.favorite || undefined,
    watchlistId: watchlistId ?? undefined
  };
  const listParamsKey = JSON.stringify({ ...params, pagesLoaded });
  const showHiddenByAlerts = filters.alerted && watchlistId == null;
  const hiddenParamsKey = JSON.stringify({ ...params, alerted: undefined });

  // Подгружаем страницы с реальным offset/limit и склеиваем их без дублей;
  // при каждом опросе уже загруженные страницы обновляются целиком.
  const listings = usePolling(
    async (signal) => {
      const pages = await Promise.all(
        Array.from({ length: pagesLoaded }, (_, i) => api.listings({ ...params, limit: PAGE, offset: i * PAGE }, signal))
      );
      const seen = new Set<string>();
      const merged: ListingDTO[] = [];
      for (const page of pages) {
        for (const item of page.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
        }
      }
      const first = pages[0];
      return {
        items: merged,
        total: first?.total ?? 0,
        limit: PAGE * pagesLoaded,
        offset: 0,
        now: first?.now ?? Date.now()
      };
    },
    4000,
    [listParamsKey]
  );
  const { stats } = useOutletContext<ConsoleOutletContext>();
  const metaPoll = usePolling(api.meta, 120000, []);

  // Сколько лотов скрыто фильтром «По моим поискам»: тот же запрос без alerted,
  // чтобы UI мог честно показать разницу и предложить показать все объявления.
  const hiddenByAlerts = usePolling(
    async (signal) => {
      if (!showHiddenByAlerts || priceError) return null;
      const res = await api.listings({ ...params, alerted: undefined, limit: 1, offset: 0 }, signal);
      return res.total;
    },
    12000,
    [hiddenParamsKey, showHiddenByAlerts, priceError]
  );

  // Подсветка только что пришедших объявлений
  const prevIdsRef = useRef<Set<string> | null>(null);
  const prevKeyRef = useRef<string>("");
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    const data = listings.data;
    if (!data) return;
    const ids = new Set(data.items.map((i) => i.id));
    if (prevIdsRef.current && prevKeyRef.current === listParamsKey && filters.sort === "caught" && !debouncedQ) {
      const newly = data.items.filter((i) => !prevIdsRef.current!.has(i.id)).map((i) => i.id);
      if (newly.length > 0) {
        setFreshIds((prev) => {
          const next = new Set(prev);
          newly.forEach((id) => next.add(id));
          return next;
        });
        const t = window.setTimeout(() => {
          setFreshIds((prev) => {
            const next = new Set(prev);
            newly.forEach((id) => next.delete(id));
            return next;
          });
        }, 7000);
        timersRef.current.push(t);
      }
    }
    prevIdsRef.current = ids;
    prevKeyRef.current = listParamsKey;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listings.data, listParamsKey]);

  useEffect(
    () => () => {
      timersRef.current.forEach((t) => window.clearTimeout(t));
    },
    []
  );

  // На широком экране сразу открываем первый сигнал, чтобы пульт не пустовал
  const autoSelectedRef = useRef(false);
  useEffect(() => {
    if (!selectedId && isDesktop && listings.data && listings.data.items.length > 0 && !autoSelectedRef.current) {
      autoSelectedRef.current = true;
      const next = new URLSearchParams(searchParams);
      next.set("id", listings.data.items[0].id);
      setSearchParams(next, { replace: true });
    }
  }, [selectedId, isDesktop, listings.data, searchParams, setSearchParams]);

  const select = (id: string) => {
    const next = new URLSearchParams(searchParams);
    next.set("id", id);
    setSearchParams(next);
  };

  const clearSelection = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("id");
    setSearchParams(next);
  };

  // Детальная карточка выбранного объявления
  const [detail, setDetail] = useState<ListingDetailDTO | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const detailSeqRef = useRef(0);
  const patchSeqRef = useRef(new Map<string, number>());

  const nextPatchSeq = (id: string) => {
    const seq = (patchSeqRef.current.get(id) ?? 0) + 1;
    patchSeqRef.current.set(id, seq);
    return seq;
  };

  useEffect(() => {
    const reqSeq = ++detailSeqRef.current;
    if (!selectedId) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setDetailError(null);
    const patchSeqAtStart = patchSeqRef.current.get(selectedId) ?? 0;
    api
      .listing(selectedId)
      .then((d) => {
        if (cancelled || reqSeq !== detailSeqRef.current) return;
        // Если за время запроса карточку уже обновил PATCH, не затираем более свежий ответ
        if ((patchSeqRef.current.get(selectedId) ?? 0) !== patchSeqAtStart) return;
        setDetail(d);
      })
      .catch((e) => {
        if (cancelled || reqSeq !== detailSeqRef.current) return;
        setDetail(null);
        setDetailError(e instanceof Error ? e.message : "Сигнал не найден");
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const handlePatched = (updated: ListingDetailDTO) => {
    setDetail((prev) => {
      if (prev?.id === updated.id) return updated;
      return selectedIdRef.current === updated.id ? updated : prev;
    });
    listings.setData((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((it) =>
              it.id === updated.id ? { ...it, favorite: updated.favorite, status: updated.status } : it
            )
          }
        : prev
    );
  };

  const toggleFavorite = async (l: ListingDTO) => {
    const next = !l.favorite;
    const seq = nextPatchSeq(l.id);
    listings.setData((prev) =>
      prev
        ? { ...prev, items: prev.items.map((it) => (it.id === l.id ? { ...it, favorite: next } : it)) }
        : prev
    );
    setDetail((prev) => (prev && prev.id === l.id ? { ...prev, favorite: next } : prev));
    try {
      const updated = await api.patchListing(l.id, { favorite: next });
      // Более свежий клик по звёздочке уже отправил новый PATCH — старый ответ игнорируем
      if ((patchSeqRef.current.get(l.id) ?? 0) !== seq) return;
      handlePatched(updated);
    } catch {
      if ((patchSeqRef.current.get(l.id) ?? 0) !== seq) return;
      listings.refresh();
      if (selectedIdRef.current === l.id) {
        api
          .listing(l.id)
          .then((d) => {
            if (selectedIdRef.current === l.id && (patchSeqRef.current.get(l.id) ?? 0) === seq) {
              setDetail((prev) => (prev?.id === d.id ? d : prev));
            }
          })
          .catch(() => {});
      }
    }
  };

  const [ticking, setTicking] = useState(false);
  const [reportTarget, setReportTarget] = useState<ListingReportTarget | null>(null);
  const [reportedIds, setReportedIds] = useState<Set<string>>(() => new Set());
  const tick = async () => {
    setTicking(true);
    try {
      await api.demoTick(1);
      listings.refresh();
      stats.refresh();
    } catch {
      // ошибка тика не критична для интерфейса
    } finally {
      setTicking(false);
    }
  };

  const activeFilters =
    watchlistId != null ||
    filters.verdict !== "all" ||
    Boolean(filters.city) ||
    filters.minPrice !== "" ||
    filters.maxPrice !== "" ||
    filters.sort !== "caught" ||
    filters.alerted !== DEFAULT_FILTERS.alerted ||
    filters.favorite ||
    Boolean(filters.q.trim());
  const otherFiltersActive =
    filters.verdict !== "all" ||
    Boolean(filters.city) ||
    filters.minPrice !== "" ||
    filters.maxPrice !== "" ||
    filters.sort !== "caught" ||
    filters.alerted !== DEFAULT_FILTERS.alerted ||
    filters.favorite ||
    Boolean(filters.q.trim());

  const clearWatchlistFilter = () => {
    if (!searchParams.has("watchlistId")) return;
    const next = new URLSearchParams(searchParams);
    next.delete("watchlistId");
    setSearchParams(next, { replace: true });
  };

  const resetFilters = () => {
    setFilters(DEFAULT_FILTERS);
    setDebouncedQ("");
    clearWatchlistFilter();
  };

  const resetPriceFilter = () => {
    setFilters((f) => ({ ...f, minPrice: "", maxPrice: "" }));
  };

  const items = listings.data?.items ?? [];
  const total = listings.data?.total ?? 0;
  const hiddenCount =
    showHiddenByAlerts &&
    !priceError &&
    listings.data != null &&
    typeof hiddenByAlerts.data === "number"
      ? Math.max(0, hiddenByAlerts.data - total)
      : 0;
  const hasOlx = items.some((i) => i.source === "olx");
  const loadingMore = listings.data != null && listings.data.limit < pagesLoaded * PAGE;
  const showToolbar = isDesktop || !selectedId;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Навигация по ленте: ↑ / ↓ — выбор, Esc — сброс. Работает только когда фокус внутри списка,
  // чтобы не перехватывать клавиши у вкладок, полей и остальных кнопок.
  const onListKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest(".signals")) return;
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      const current = selectedId ? items.find((i) => i.id === selectedId) : null;
      if (current && current.source === "olx" && openOlxListing(current.url)) {
        e.preventDefault();
      }
      return;
    }
    if (e.key === "Escape" && selectedId) {
      e.preventDefault();
      clearSelection();
      return;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length > 0) {
      e.preventDefault();
      const idx = items.findIndex((i) => i.id === selectedId);
      const nextIdx =
        e.key === "ArrowDown"
          ? idx < 0
            ? 0
            : Math.min(items.length - 1, idx + 1)
          : idx < 0
            ? 0
            : Math.max(0, idx - 1);
      const nextItem = items[nextIdx];
      if (nextItem && nextItem.id !== selectedId) {
        const next = new URLSearchParams(searchParams);
        next.set("id", nextItem.id);
        setSearchParams(next, { replace: true });
      }
    }
  };

  // Клавиатурная навигация по вкладкам вердиктов: стрелки, Home, End; в Tab-порядке только активная вкладка
  const onVerdictTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const found = VERDICT_TABS.findIndex((t) => t.value === filters.verdict);
    const cur = found < 0 ? 0 : found;
    let next = cur;
    if (e.key === "ArrowRight") next = (cur + 1) % VERDICT_TABS.length;
    else if (e.key === "ArrowLeft") next = (cur - 1 + VERDICT_TABS.length) % VERDICT_TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = VERDICT_TABS.length - 1;
    else return;
    e.preventDefault();
    setF("verdict", VERDICT_TABS[next].value);
    tabRefs.current[next]?.focus();
  };

  const listBlock = (
    <section className="feed__list" id="feed-results" aria-label="Лента объявлений" onKeyDown={onListKeyDown}>
      <div className="feed__strip">
        <span className="mono-label">ЛЕНТА · НАЙДЕНО {listings.data ? total : "—"}</span>
        <span className="feed__strip-rule" aria-hidden="true" />
        <span className="mono-label">ПОКАЗАНО {items.length}</span>
        {hasOlx && (
          <span
            className="mono-label feed__strip-hint"
            title="Двойной клик по строке или Ctrl+Enter открывают объявление на OLX.kz"
          >
            2× КЛИК / CTRL+ENTER — ОТКРЫТЬ НА OLX
          </span>
        )}
      </div>

      {priceError && (
        <div className="notice notice--err feed__stale" role="alert">
          <TriangleAlert size={15} aria-hidden="true" />
          <span id="feed-price-error">{priceError}</span>
          <button type="button" className="btn btn--sm btn--ink" onClick={resetPriceFilter}>
            СБРОСИТЬ ЦЕНУ
          </button>
        </div>
      )}

      {showHiddenByAlerts && !priceError && hiddenCount > 0 && (
        <div className="filterbanner" role="status">
          <span className="filterbanner__icon" aria-hidden="true">
            <Bell size={13} />
          </span>
          <span className="filterbanner__text">
            Фильтр «По моим поискам» скрывает ещё <b>{formatNumber(hiddenCount)}</b>{" "}
            {plural(hiddenCount, ["объявление", "объявления", "объявлений"])}.
          </span>
          <button
            type="button"
            className="btn btn--sm btn--outline filterbanner__clear"
            onClick={() => setF("alerted", false)}
          >
            <X size={13} aria-hidden="true" /> Показать все
          </button>
        </div>
      )}

      {listings.loading && <ListSkeleton />}

      {listings.error && !listings.data && (
        <div className="statebox">
          <RadarGlyph size={96} />
          <h3>API НЕ ОТВЕЧАЕТ</h3>
          <p>{listings.error}</p>
          <button type="button" className="btn btn--sm btn--ink" onClick={listings.refresh}>
            <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
          </button>
        </div>
      )}

      {listings.error && listings.data && (
        <div className="notice notice--err feed__stale" role="status">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>
            Связь с API потеряна — показаны данные
            {listings.lastSuccessAt ? ` от ${formatTimeSec(listings.lastSuccessAt)}` : ""}. {listings.error}
          </span>
          <button type="button" className="btn btn--sm btn--ink" onClick={listings.refresh}>
            <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
          </button>
        </div>
      )}

      {listings.data && items.length === 0 && (
        <div className="statebox">
          <RadarGlyph size={96} />
          {priceError ? (
            <>
              <h3>ПРОВЕРЬТЕ ДИАПАЗОН ЦЕН</h3>
              <p>{priceError}</p>
              <button type="button" className="btn btn--sm btn--ink" onClick={resetPriceFilter}>
                СБРОСИТЬ ФИЛЬТР ЦЕНЫ
              </button>
            </>
          ) : watchlistId != null && !otherFiltersActive ? (
            <>
              <h3>ПО ЭТОМУ ПОИСКУ ПОКА ПУСТО</h3>
              <p>
                Совпадений для «{watchlistLabel ?? `поиск #${watchlistId}`}» пока нет. Пульт проверяет OLX
                автоматически — новые подходящие лоты появятся здесь.
              </p>
              <button type="button" className="btn btn--sm btn--ink" onClick={clearWatchlistFilter}>
                ПОКАЗАТЬ ВСЮ ЛЕНТУ
              </button>
            </>
          ) : (
            <>
              <h3>ПО ФИЛЬТРАМ ПУСТО</h3>
              <p>
                {hiddenCount > 0
                  ? `Среди активных поисков совпадений нет. Если отключить фильтр «По моим поискам», появится ещё ${formatNumber(hiddenCount)} ${plural(hiddenCount, ["объявление", "объявления", "объявлений"])}.`
                  : "Ни одно объявление не подошло. Ослабьте фильтры или сбросьте их."}
              </p>
              {hiddenCount > 0 && (
                <button type="button" className="btn btn--sm btn--ink" onClick={() => setF("alerted", false)}>
                  ПОКАЗАТЬ ВСЕ
                </button>
              )}
              {activeFilters && (
                <button type="button" className="btn btn--sm btn--ink" onClick={resetFilters}>
                  СБРОСИТЬ ФИЛЬТРЫ
                </button>
              )}
            </>
          )}
        </div>
      )}

      <div className="signals">
        {items.map((l) => {
          const isSelected = selectedId === l.id;
          const isFresh = freshIds.has(l.id);
          const alertN = l.alertCount;
          const hasDrop = l.previousPrice != null && l.previousPrice > l.price;
          const dropPct = hasDrop ? ((l.previousPrice! - l.price) / l.previousPrice!) * 100 : null;
          return (
            <article
              key={l.id}
              className={cx(
                "signal",
                `signal--${l.verdict}`,
                isSelected && "is-selected",
                isFresh && "signal--fresh"
              )}
            >
              <button
                type="button"
                className="signal__main"
                onClick={() => select(l.id)}
                onDoubleClick={(e) => {
                  if (l.source !== "olx") return;
                  e.preventDefault();
                  openOlxListing(l.url);
                }}
                title={l.source === "olx" ? "Двойной клик или Ctrl+Enter — открыть на OLX" : undefined}
                aria-pressed={isSelected}
                aria-label={`${l.title}, ${formatTenge(l.price)}, ${
                  l.verdict === "unknown" ? "без оценки" : formatDiscountToMarket(l.discountPct)
                }`}
              >
                <span className="signal__rail" aria-hidden="true" />
                <span className="signal__body">
                  <span className="signal__title">{l.title}</span>
                  <span className="signal__meta">
                    <span className="signal__meta-item">
                      <MapPin size={11} aria-hidden="true" /> {l.city}
                      {l.district ? ` · ${l.district}` : ""}
                    </span>
                    <span
                      className="signal__meta-item signal__meta-item--time"
                      title="Дата и время создания объявления"
                    >
                      {formatDateTime(l.postedAt)}
                    </span>
                    <span
                      className="signal__meta-item"
                      title="Возраст объявления на момент обнаружения"
                    >
                      возраст {formatDurationMs(l.latencyMs)}
                    </span>
                    {l.discoveryLatencyMs != null && (
                      <span
                        className="signal__meta-item"
                        title="Сколько прошло от обновления объявления на OLX до его обнаружения пультом"
                      >
                        после обновления OLX {formatDurationMs(l.discoveryLatencyMs)}
                      </span>
                    )}
                    {l.category && l.category !== "phones" && (
                      <span className="signal__cat">{categoryLabel(l.category)}</span>
                    )}
                    {l.status !== "new" && (
                      <span className={cx("tag", `tag--status-${l.status}`)}>{STATUS_LABEL[l.status]}</span>
                    )}
                    {alertN > 0 && (
                      <span className="signal__alert" title={`Совпало с поисками: ${alertN}`}>
                        <Bell size={11} aria-hidden="true" /> {alertN}
                      </span>
                    )}
                    {hasDrop && l.priceChangedAt != null && (
                      <span
                        className="signal__meta-item signal__meta-item--drop"
                        title="Когда продавец последний раз снижал цену"
                      >
                        ▼ {timeAgo(l.priceChangedAt, now)}
                      </span>
                    )}
                  </span>
                </span>
                <span className="signal__price">
                  {hasDrop && (
                    <span className="signal__price-old">
                      <s>{formatTenge(l.previousPrice)}</s>
                      {dropPct != null && (
                        <span className="signal__price-drop">−{dropPct.toFixed(1)}%</span>
                      )}
                    </span>
                  )}
                  <span className="signal__price-val">{formatTenge(l.price)}</span>
                  <span className="signal__price-sub">
                    {l.marketEstimate != null ? `рынок ${formatTenge(l.marketEstimate)}` : "без оценки"}
                  </span>
                </span>
                <span className="signal__verdict">
                  <VerdictBadge verdict={l.verdict} discountPct={l.discountPct} size="sm" />
                  {l.score != null && <span className="signal__score">СКОР {l.score}</span>}
                </span>
              </button>
              <div className="signal__side">
                <button
                  type="button"
                  className={cx("signal__fav", l.favorite && "is-on")}
                  aria-label={l.favorite ? "Убрать из избранного" : "В избранное"}
                  aria-pressed={l.favorite}
                  title={l.favorite ? "Убрать из избранного" : "В избранное"}
                  onClick={(e) => {
                    e.stopPropagation();
                    void toggleFavorite(l);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <Star size={14} fill={l.favorite ? "currentColor" : "none"} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={cx("signal__report", reportedIds.has(l.id) && "is-on")}
                  aria-label={
                    reportedIds.has(l.id)
                      ? "Жалоба на объявление отправлена — изменить"
                      : "Пожаловаться на объявление"
                  }
                  aria-haspopup="dialog"
                  title={reportedIds.has(l.id) ? "Жалоба отправлена — изменить" : "Пожаловаться"}
                  onClick={(e) => {
                    e.stopPropagation();
                    setReportTarget({ id: l.id, title: l.title });
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <Flag size={13} fill={reportedIds.has(l.id) ? "currentColor" : "none"} aria-hidden="true" />
                </button>
              </div>
              {isFresh && <span className="signal__fresh-mark mono-label">НОВЫЙ СИГНАЛ</span>}
            </article>
          );
        })}
      </div>

      {listings.data && items.length < total && (
        <div className="feed__more">
          <button
            type="button"
            className="btn btn--outline btn--block"
            onClick={() => setPagesLoaded((n) => n + 1)}
            disabled={loadingMore}
            aria-busy={loadingMore}
          >
            {loadingMore ? "ЗАГРУЗКА…" : `ПОКАЗАТЬ ЕЩЁ ${Math.min(PAGE, total - items.length)}`}
          </button>
        </div>
      )}
    </section>
  );

  const inspectorBlock = selectedId ? (
    detail && detail.id === selectedId ? (
      <div className="inspector panel">
        <Screw className="panel__screw panel__screw--tl" />
        <Screw className="panel__screw panel__screw--tr" />
        <Screw className="panel__screw panel__screw--bl" />
        <Screw className="panel__screw panel__screw--br" />
        <Inspector
          detail={detail}
          now={now}
          onBack={!isDesktop ? clearSelection : undefined}
          onPatched={handlePatched}
          onReport={() => setReportTarget({ id: detail.id, title: detail.title })}
          reported={reportedIds.has(detail.id)}
        />
      </div>
    ) : detailError ? (
      <div className="inspector panel inspector--empty">
        <RadarGlyph size={96} />
        <h3>СИГНАЛ НЕ НАЙДЕН</h3>
        <p>{detailError}</p>
        {!isDesktop && (
          <button type="button" className="btn btn--sm btn--ink" onClick={clearSelection}>
            К ЛЕНТЕ
          </button>
        )}
      </div>
    ) : (
      <div className="inspector panel inspector--empty">
        <span className="spinner" aria-hidden="true" />
        <p className="mono-label">ЗАГРУЗКА СИГНАЛА…</p>
      </div>
    )
  ) : (
    <div className="inspector panel inspector--empty">
      <Screw className="panel__screw panel__screw--tl" />
      <Screw className="panel__screw panel__screw--tr" />
      <RadarGlyph size={128} />
      <h3>СИГНАЛ НЕ ВЫБРАН</h3>
      <p>Нажмите на объявление в ленте, чтобы увидеть оценку рынка, риск-флаги и причины.</p>
      <p className="mono-label inspector__hint">
        ЛКМ ПО СТРОКЕ · ↑ ↓ ВЫБОР · ESC СБРОС · CTRL+ENTER / 2× КЛИК — ОТКРЫТЬ НА OLX
      </p>
    </div>
  );

  return (
    <div className="feed">
      {reportTarget && (
        <ListingReportDialog
          key={reportTarget.id}
          listing={reportTarget}
          onClose={() => setReportTarget(null)}
          onSubmitted={(report) => {
            setReportedIds((prev) => {
              const next = new Set(prev);
              next.add(report.listingId);
              return next;
            });
          }}
        />
      )}
      {showToolbar && (
        <div className="toolbar">
          <div className="toolbar__row toolbar__row--tabs">
            <div className="vtabs" role="tablist" aria-label="Фильтр по вердикту" onKeyDown={onVerdictTabKeyDown}>
              {VERDICT_TABS.map((t, i) => (
                <button
                  key={t.value}
                  ref={(el) => {
                    tabRefs.current[i] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={filters.verdict === t.value}
                  aria-controls="feed-results"
                  tabIndex={filters.verdict === t.value ? 0 : -1}
                  className={cx(
                    "vtab",
                    filters.verdict === t.value && "is-active",
                    t.value === "deal" && "vtab--deal",
                    t.value === "suspicious" && "vtab--suspicious"
                  )}
                  onClick={() => setF("verdict", t.value)}
                >
                  {t.value === "deal" && <span className="vtab__mark" aria-hidden="true" />}
                  {t.label}
                </button>
              ))}
            </div>
            <div className="toolbar__meta mono-label">
              <Led tone={listings.error ? "dim" : "red"} pulse={!listings.error} />{" "}
              {listings.error ? "НЕТ СВЯЗИ С API" : "ЛЕНТА ОБНОВЛЯЕТСЯ КАЖДЫЕ 4 С"}
            </div>
          </div>
          <div className="toolbar__row toolbar__row--controls">
            <label className="field field--search">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={filters.q}
                onChange={(e) => setF("q", e.target.value)}
                placeholder="Поиск по ленте: модель, город, продавец…"
                aria-label="Поиск по ленте"
              />
              {filters.q && (
                <button type="button" className="field__clear" aria-label="Очистить поиск" onClick={() => setF("q", "")}>
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </label>
            <label className="field field--price">
              <span className="field__label mono-label">ЦЕНА ОТ</span>
              <input
                type="text"
                inputMode="numeric"
                value={filters.minPrice}
                onChange={(e) => setF("minPrice", normalizePriceInput(e.target.value))}
                placeholder="0"
                aria-label="Минимальная цена, ₸"
                aria-invalid={priceError ? true : undefined}
                aria-describedby={priceError ? "feed-price-error" : undefined}
              />
            </label>
            <label className="field field--price">
              <span className="field__label mono-label">ДО</span>
              <input
                type="text"
                inputMode="numeric"
                value={filters.maxPrice}
                onChange={(e) => setF("maxPrice", normalizePriceInput(e.target.value))}
                placeholder="∞"
                aria-label="Максимальная цена, ₸"
                aria-invalid={priceError ? true : undefined}
                aria-describedby={priceError ? "feed-price-error" : undefined}
              />
            </label>
            <label className="field field--select">
              <span className="field__label mono-label">ГОРОД</span>
              <select value={filters.city} onChange={(e) => setF("city", e.target.value)} aria-label="Город">
                <option value="">Все города</option>
                {(metaPoll.data?.cities ?? []).map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field field--select">
              <span className="field__label mono-label">СОРТИРОВКА</span>
              <select
                value={filters.sort}
                onChange={(e) => setF("sort", e.target.value as SortKey)}
                aria-label="Сортировка"
              >
                <option value="caught">Сначала свежие</option>
                <option value="discount">Больше скидка</option>
                <option value="score">Выше скор</option>
                <option value="price_asc">Цена ↑</option>
                <option value="price_desc">Цена ↓</option>
              </select>
            </label>
            <button
              type="button"
              className={cx("togglebtn", filters.alerted && "is-on")}
              aria-pressed={filters.alerted}
              onClick={() => setF("alerted", !filters.alerted)}
            >
              <Bell size={13} aria-hidden="true" /> По моим поискам
            </button>
            <button
              type="button"
              className={cx("togglebtn", filters.favorite && "is-on")}
              aria-pressed={filters.favorite}
              onClick={() => setF("favorite", !filters.favorite)}
            >
              <Star size={13} fill={filters.favorite ? "currentColor" : "none"} aria-hidden="true" /> Избранное
            </button>
            {activeFilters && (
              <button type="button" className="toolbar__reset" onClick={resetFilters}>
                <X size={13} aria-hidden="true" /> СБРОС
              </button>
            )}
            {stats.data?.ingestMode === "demo" && !isTelegramMiniApp() && (
              <button
                type="button"
                className="btn btn--sm btn--ink toolbar__tick"
                onClick={() => void tick()}
                disabled={ticking}
                title="Демо: сгенерировать новое объявление прямо сейчас"
              >
                <Plus size={13} aria-hidden="true" /> {ticking ? "ГЕНЕРИРУЮ…" : "ВПРЫСНУТЬ ЛОТ"}
              </button>
            )}
          </div>
        </div>
      )}

      {showToolbar && watchlistId != null && (
        <div className="filterbanner" role="status">
          <span className="filterbanner__icon" aria-hidden="true">
            <Bell size={13} />
          </span>
          <span className="filterbanner__text">
            Совпадения поиска <b>«{watchlistLabel ?? `поиск #${watchlistId}`}»</b>
            {listings.data ? (
              <>
                {" "}
                · сейчас найдено <b>{total}</b>
              </>
            ) : null}
          </span>
          <button type="button" className="btn btn--sm btn--outline filterbanner__clear" onClick={clearWatchlistFilter}>
            <X size={13} aria-hidden="true" /> Вся лента
          </button>
        </div>
      )}

      {isDesktop ? (
        <div className="feed__grid">
          {listBlock}
          <aside className="feed__inspector" aria-label="Карточка сигнала">
            {inspectorBlock}
          </aside>
        </div>
      ) : selectedId ? (
        <div className="feed__mobile-detail">{inspectorBlock}</div>
      ) : (
        listBlock
      )}
    </div>
  );
}
