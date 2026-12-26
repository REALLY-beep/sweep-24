import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useOutletContext } from "react-router-dom";
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  Check,
  ChevronDown,
  RefreshCw,
  Trash2,
  TriangleAlert,
  X
} from "lucide-react";
import type { AlertDTO, ParsedQuery, WatchlistDTO } from "../../../shared/types";
import { api } from "../../lib/api";
import { discountPctError, parseDiscountPct } from "../../lib/discount";
import { cx, formatPriceDropPct, formatTenge, timeAgo } from "../../lib/format";
import { usePolling } from "../../lib/usePolling";
import { useNow } from "../../lib/useNow";
import { RadarGlyph, Screw, VerdictBadge } from "../../components/ui";
import type { ConsoleOutletContext } from "./ConsoleLayout";

const EXAMPLES = [
  "ноутбук ASUS Vivobook 16 до 250к Алматы",
  "MacBook Air M2",
  "playstation 5",
  "айфон 13 pro 256 до 250к Алматы не битый",
  "pixel 8a до 190к Шымкент"
];

const STEPS = [
  {
    n: "01",
    title: "Опишите словами",
    text: "«Ноутбук ASUS Vivobook 16 до 250к» или «айфон 13 pro 256 Алматы» — без кода и синтаксиса."
  },
  {
    n: "02",
    title: "Проверьте, как понял пульт",
    text: "Строка «Понял так:» покажет товар, модель, бюджет, город и условия ещё до сохранения."
  },
  {
    n: "03",
    title: "Следите за совпадениями",
    text: "Поиск сразу проверит OLX, а новые подходящие лоты появятся в ленте и журнале."
  }
];

interface CreatedSearch {
  watchlistId: number;
  name: string;
  query: string;
  found: number;
  isQuery: boolean;
  /** Поиск создан на паузе: на бесплатном тарифе уже активен другой поиск. */
  pausedByLimit?: boolean;
}

function TokenChips({ tokens, small = false }: { tokens: ParsedQuery["tokens"]; small?: boolean }) {
  return (
    <div className="parse__tokens">
      {tokens.map((t, i) => (
        <span key={i} className={cx("ptoken", `ptoken--${t.kind}`, small && "ptoken--sm")}>
          <span className="ptoken__k">{t.label}</span>
          <span className="ptoken__v">{t.value}</span>
        </span>
      ))}
    </div>
  );
}

export function AlertRow({
  alert,
  now,
  onOpen
}: {
  alert: AlertDTO;
  now: number;
  onOpen: (listingId: string) => void;
}) {
  const listing = alert.listing;
  const dropPct = formatPriceDropPct(listing.price, listing.previousPrice);
  return (
    <button type="button" className="alertrow" onClick={() => onOpen(alert.listingId)}>
      <span className="alertrow__time mono">{timeAgo(alert.createdAt, now)}</span>
      <span className="alertrow__body">
        <span className="alertrow__title">{listing.title}</span>
        <span className="alertrow__query">
          <Bell size={11} aria-hidden="true" /> «{alert.watchlistName}»
        </span>
      </span>
      <span className="alertrow__price">
        {dropPct != null && (
          <span className="alertrow__price-old">
            <s>{formatTenge(listing.previousPrice)}</s>
            <span className="alertrow__price-drop">{dropPct}</span>
          </span>
        )}
        <span className="alertrow__price-val">{formatTenge(listing.price)}</span>
      </span>
      <VerdictBadge verdict={listing.verdict} discountPct={listing.discountPct} size="sm" />
      <ArrowUpRight size={14} aria-hidden="true" />
    </button>
  );
}

export function WatchlistsView() {
  const now = useNow(1000);
  const navigate = useNavigate();

  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [parsed, setParsed] = useState<ParsedQuery | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [created, setCreated] = useState<CreatedSearch | null>(null);
  // Удаление — только через отдельный диалог: случайный двойной клик по корзине
  // не должен подтверждать операцию. Первые 350 мс кнопка подтверждения заблокирована
  // (защита от «двойного» клика/ghost click в mini-app webview).
  const [pendingDelete, setPendingDelete] = useState<WatchlistDTO | null>(null);
  const [deleteReady, setDeleteReady] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const deleteBusyRef = useRef(false);
  const [undoDelete, setUndoDelete] = useState<{ item: WatchlistDTO } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  // Правила внешних уведомлений нового поиска (необязательный блок)
  const [notifyNew, setNotifyNew] = useState(true);
  const [minDiscountNew, setMinDiscountNew] = useState("");
  // Черновики порогов для существующих поисков (id → строка поля)
  const [discountDrafts, setDiscountDrafts] = useState<Record<number, string>>({});
  const [ruleNotice, setRuleNotice] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState<"pause" | "resume" | null>(null);
  const [bulkNotice, setBulkNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const { watchlists } = useOutletContext<ConsoleOutletContext>();
  const alerts = usePolling((signal) => api.alerts(6, signal), 5000, []);
  const notifications = usePolling(api.notifications, 30000, []);

  const notifSettings = notifications.data?.settings ?? null;
  const notifStatus = notifications.data?.status ?? null;
  const globalThreshold = notifSettings?.minDiscountPct ?? null;
  const notifSummary =
    notifications.error && !notifications.data
      ? "Настройки уведомлений недоступны"
      : !notifSettings || !notifStatus
        ? "Загружаем настройки уведомлений…"
        : !notifStatus.configured
          ? "Telegram не подключён — настройте в «Настройках»"
          : !notifSettings.enabled
            ? "Telegram-уведомления выключены в «Настройках»"
            : `Telegram включён · общий порог скидки: ${globalThreshold == null ? "без порога" : `${globalThreshold}%`}`;

  const cleanQuery = query.replace(/\s+/g, " ").trim();
  const cleanName = name.replace(/\s+/g, " ").trim();
  const previewFresh = parsed != null && previewFor === cleanQuery;

  // Живой разбор запроса: показываем «Понял так:» до сохранения
  useEffect(() => {
    const q = query.replace(/\s+/g, " ").trim();
    if (q.length < 2) {
      setParsed(null);
      setPreviewFor(null);
      setParsing(false);
      setParseError(false);
      return;
    }
    let cancelled = false;
    setParsing(true);
    setParseError(false);
    const t = window.setTimeout(() => {
      api
        .parse(q)
        .then((res) => {
          if (cancelled) return;
          setParsed(res.parsed);
          setPreviewFor(q);
          setParseError(false);
          setParsing(false);
        })
        .catch(() => {
          if (cancelled) return;
          setParsed(null);
          setPreviewFor(null);
          setParseError(true);
          setParsing(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [query]);

  const newDiscountError = discountPctError(minDiscountNew);
  const canSubmit =
    previewFresh &&
    parsed?.meaningful === true &&
    !parsing &&
    !parseError &&
    !submitting &&
    !newDiscountError &&
    cleanQuery.length >= 3;

  let disabledReason: string | null = null;
  if (!canSubmit) {
    if (submitting) disabledReason = "Создаём поиск…";
    else if (newDiscountError) disabledReason = newDiscountError;
    else if (cleanQuery.length < 3) disabledReason = "Введите хотя бы 3 символа — например, «ноутбук» или «айфон 13»";
    else if (parseError) disabledReason = "Разбор недоступен — проверьте связь с API и попробуйте ещё раз";
    else if (parsing || !previewFresh) disabledReason = "Проверяем запрос…";
    else if (parsed && !parsed.meaningful)
      disabledReason = "Не удалось понять запрос — напишите товар, модель или слово для поиска";
    else disabledReason = "Проверьте запрос";
  }

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit) return;
    const parsedDiscount = parseDiscountPct(minDiscountNew);
    if (!parsedDiscount.ok) {
      setNotice({ type: "err", text: parsedDiscount.error });
      return;
    }
    const minDiscountPct = parsedDiscount.value;
    const isQuery = Boolean(parsed && parsed.models.length === 0);
    setSubmitting(true);
    setNotice(null);
    setCreated(null);
    try {
      const res = await api.createWatchlist(cleanQuery, {
        name: cleanName || undefined,
        notify: notifyNew,
        minDiscountPct
      });
      const found = Number.isFinite(res.watchlist.currentMatches)
        ? res.watchlist.currentMatches
        : res.retroMatched + res.matched;
      setCreated({
        watchlistId: res.watchlist.id,
        name: res.watchlist.name,
        query: res.watchlist.query,
        found,
        isQuery,
        pausedByLimit: res.pausedByLimit === true
      });
      setName("");
      setQuery("");
      setParsed(null);
      setPreviewFor(null);
      setNotifyNew(true);
      setMinDiscountNew("");
      watchlists.refresh();
      alerts.refresh();
    } catch (err) {
      setNotice({ type: "err", text: err instanceof Error ? err.message : "Не удалось создать поиск" });
    } finally {
      setSubmitting(false);
    }
  };

  const toggle = async (w: WatchlistDTO) => {
    const next = !w.active;
    setRuleNotice(null);
    watchlists.setData((prev) =>
      prev ? { items: prev.items.map((it) => (it.id === w.id ? { ...it, active: next } : it)) } : prev
    );
    try {
      await api.toggleWatchlist(w.id, next);
      watchlists.refresh();
      alerts.refresh();
    } catch (err) {
      // 409 watchlist_limit: на бесплатном тарифе уже активен другой поиск.
      setRuleNotice(err instanceof Error ? err.message : "Не удалось переключить поиск");
      watchlists.refresh();
      alerts.refresh();
    }
  };

  const toggleNotify = async (w: WatchlistDTO) => {
    const next = !w.notify;
    setRuleNotice(null);
    watchlists.setData((prev) =>
      prev ? { items: prev.items.map((it) => (it.id === w.id ? { ...it, notify: next } : it)) } : prev
    );
    try {
      await api.patchWatchlist(w.id, { notify: next });
    } catch (err) {
      setRuleNotice(err instanceof Error ? err.message : "Не удалось изменить правило поиска");
      watchlists.refresh();
    }
  };

  const commitDiscount = async (w: WatchlistDTO) => {
    if (!(w.id in discountDrafts)) return;
    const parsedDiscount = parseDiscountPct(discountDrafts[w.id]);
    setRuleNotice(null);
    if (!parsedDiscount.ok) return;
    const next = parsedDiscount.value;
    if (next === w.minDiscountPct) {
      setDiscountDrafts((prev) => {
        const copy = { ...prev };
        delete copy[w.id];
        return copy;
      });
      return;
    }
    watchlists.setData((prev) =>
      prev ? { items: prev.items.map((it) => (it.id === w.id ? { ...it, minDiscountPct: next } : it)) } : prev
    );
    try {
      await api.patchWatchlist(w.id, { minDiscountPct: next });
      setDiscountDrafts((prev) => {
        const copy = { ...prev };
        delete copy[w.id];
        return copy;
      });
    } catch (err) {
      setRuleNotice(err instanceof Error ? err.message : "Не удалось сохранить порог скидки");
      setDiscountDrafts((prev) => {
        const copy = { ...prev };
        delete copy[w.id];
        return copy;
      });
      watchlists.refresh();
    }
  };

  // Открытый диалог: подтверждение становится активным с задержкой, чтобы двойной
  // клик по корзине не попал сразу в кнопку «УДАЛИТЬ ПОИСК».
  useEffect(() => {
    if (!pendingDelete) return;
    setDeleteReady(false);
    const timer = window.setTimeout(() => setDeleteReady(true), 350);
    return () => window.clearTimeout(timer);
  }, [pendingDelete]);

  // Баннер «Отменить» живёт 15 секунд после удаления.
  useEffect(() => {
    if (!undoDelete) return;
    const timer = window.setTimeout(() => setUndoDelete(null), 15_000);
    return () => window.clearTimeout(timer);
  }, [undoDelete]);

  const askDelete = (w: WatchlistDTO) => {
    if (deletingId !== null) return;
    setDeleteNotice(null);
    setPendingDelete(w);
  };

  const closeDeleteDialog = () => {
    if (deletingId !== null) return;
    setPendingDelete(null);
    setDeleteReady(false);
  };

  const confirmDelete = async () => {
    if (!pendingDelete || !deleteReady || deleteBusyRef.current) return;
    const target = pendingDelete;
    deleteBusyRef.current = true;
    setDeletingId(target.id);
    try {
      await api.deleteWatchlist(target.id);
      watchlists.setData((prev) => (prev ? { items: prev.items.filter((it) => it.id !== target.id) } : prev));
      if (created?.watchlistId === target.id) setCreated(null);
      setPendingDelete(null);
      setDeleteNotice(null);
      setUndoDelete({ item: target });
      alerts.refresh();
    } catch (err) {
      setPendingDelete(null);
      setDeleteNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось удалить поиск"
      });
      watchlists.refresh();
    } finally {
      deleteBusyRef.current = false;
      setDeletingId(null);
      setDeleteReady(false);
    }
  };

  const undoLastDelete = async () => {
    if (!undoDelete || undoBusy) return;
    const item = undoDelete.item;
    setUndoBusy(true);
    setDeleteNotice(null);
    try {
      const res = await api.createWatchlist(item.query, {
        name: item.name,
        notify: item.notify,
        minDiscountPct: item.minDiscountPct
      });
      let pausedByLimit = res.pausedByLimit === true;
      if (item.active && pausedByLimit) {
        // Возвращаем поиск в работу, если на бесплатном тарифе нет другого активного.
        try {
          await api.patchWatchlist(res.watchlist.id, { active: true });
          pausedByLimit = false;
        } catch {
          // Другой поиск уже активен — восстановленный остаётся на паузе.
        }
      }
      if (!item.active && !pausedByLimit) {
        try {
          await api.patchWatchlist(res.watchlist.id, { active: false });
        } catch {
          // Поиск уже восстановлен; если пауза не применилась, он просто останется активным.
        }
      }
      setUndoDelete(null);
      setDeleteNotice({
        type: "ok",
        text: pausedByLimit
          ? `Поиск «${item.name}» восстановлен на паузе: на бесплатном тарифе активен только один поиск.`
          : `Поиск «${item.name}» восстановлен.`
      });
      watchlists.refresh();
      alerts.refresh();
    } catch (err) {
      // Не теряем кнопку «ОТМЕНИТЬ» при сбое сети: перезапускаем её 15-секундный таймер.
      setUndoDelete({ item });
      setDeleteNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Не удалось восстановить поиск"
      });
    } finally {
      setUndoBusy(false);
    }
  };

  const showMatches = (watchlistId: number) => {
    navigate(`/console?watchlistId=${watchlistId}`);
  };

  const tasks = watchlists.data?.items ?? [];
  const activeTasks = tasks.filter((t) => t.active);
  const pausedTasks = tasks.filter((t) => !t.active);

  const bulkSetActive = async (target: boolean) => {
    const list = target ? pausedTasks : activeTasks;
    if (bulkBusy || list.length === 0) return;
    setBulkBusy(target ? "resume" : "pause");
    setBulkNotice(null);
    try {
      const results = await Promise.allSettled(list.map((w) => api.toggleWatchlist(w.id, target)));
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      const failed = failures.length;
      watchlists.refresh();
      alerts.refresh();
      if (failed > 0) {
        const first = failures[0]?.reason;
        setBulkNotice({
          type: "err",
          text:
            first instanceof Error
              ? `${first.message} Переключено ${list.length - failed} из ${list.length}.`
              : `Не удалось переключить ${failed} из ${list.length} поисков — список обновлён.`
        });
      } else {
        setBulkNotice({
          type: "ok",
          text: target ? `Возобновлено поисков: ${list.length}.` : `Поставлено на паузу: ${list.length}.`
        });
      }
    } finally {
      setBulkBusy(null);
    }
  };

  return (
    <div className="watchlists">
      <header className="searches-head">
        <div className="searches-head__title">
          <span className="mono-label">РАЗДЕЛ 02 / ПОИСКИ</span>
          <h2>Мои поиски</h2>
          <p>Опишите словами, что ищете: пульт проверит OLX и будет следить за новыми объявлениями.</p>
        </div>
        <ol className="searches-steps" aria-label="Как работает поиск">
          {STEPS.map((s) => (
            <li key={s.n} className="searches-step">
              <span className="searches-step__n mono" aria-hidden="true">
                {s.n}
              </span>
              <div>
                <strong>{s.title}</strong>
                <span>{s.text}</span>
              </div>
            </li>
          ))}
        </ol>
      </header>

      <div className="watchlists__grid">
        <section className="panel composer" aria-labelledby="composer-title">
          <Screw className="panel__screw panel__screw--tl" />
          <Screw className="panel__screw panel__screw--tr" />
          <Screw className="panel__screw panel__screw--bl" />
          <Screw className="panel__screw panel__screw--br" />

          <div className="panel__head">
            <div>
              <span className="mono-label">НОВЫЙ ПОИСК</span>
              <h2 id="composer-title" className="panel__title">
                Что ищете?
              </h2>
            </div>
            <span className="badge-outline mono-label">ПРОСТЫМИ СЛОВАМИ</span>
          </div>

          <form onSubmit={(e) => void submit(e)} className="composer__form">
            <label className="mono-label composer__label" htmlFor="wl-name">
              НАЗВАНИЕ ПОИСКА
            </label>
            <input
              id="wl-name"
              className="input"
              type="text"
              maxLength={80}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (notice) setNotice(null);
              }}
              placeholder="Например: iPhone 13 до 150к"
            />
            <label className="mono-label composer__label" htmlFor="wl-query">
              КЛЮЧЕВЫЕ СЛОВА
            </label>
            <textarea
              id="wl-query"
              className="input input--area"
              rows={3}
              maxLength={240}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (notice) setNotice(null);
              }}
              placeholder="Например: ноутбук ASUS Vivobook 16 до 250к Алматы"
            />
            <div className="composer__examples">
              <span className="mono-label">ПРИМЕРЫ — ТЕХНИКА И ТЕЛЕФОНЫ:</span>
              <div className="composer__chips">
                {EXAMPLES.map((ex) => (
                  <button
                    key={ex}
                    type="button"
                    className="chip-btn"
                    onClick={() => {
                      setQuery(ex);
                      setNotice(null);
                    }}
                  >
                    {ex}
                  </button>
                ))}
              </div>
            </div>

            <div className="parse" aria-live="polite">
              {previewFresh && parsed && parsed.meaningful ? (
                <>
                  <div className="parse__head">
                    <span className="parse__understood">Понял так:</span>
                    <span className="parse__status is-ok mono-label">РАСПОЗНАНО</span>
                  </div>
                  <div className="parse__summary">
                    <span className="parse__arrow" aria-hidden="true">
                      →
                    </span>
                    <span>{parsed.summary}</span>
                  </div>
                  <TokenChips tokens={parsed.tokens} />
                </>
              ) : previewFresh && parsed && !parsed.meaningful && cleanQuery.length >= 2 ? (
                <>
                  <div className="parse__head">
                    <span className="parse__understood">Понял так:</span>
                    <span className="parse__status is-err mono-label">НЕ РАСПОЗНАНО</span>
                  </div>
                  <p className="parse__empty">
                    Пока не понял запрос. Напишите товар словами — например, «ноутбук», «playstation 5» или
                    «айфон 13», — можно добавить бюджет, город и «не битый».
                  </p>
                </>
              ) : (
                <>
                  <div className="parse__head">
                    <span className="parse__understood">Понял так:</span>
                    <span
                      className={cx(
                        "parse__status mono-label",
                        parsing && "is-busy",
                        parseError && "is-err"
                      )}
                    >
                      {parseError ? "API НЕДОСТУПЕН" : parsing ? "ЧИТАЮ…" : "ОЖИДАНИЕ"}
                    </span>
                  </div>
                  <p className="parse__hint">
                    Начните печатать — здесь появится, как пульт понял запрос, ещё до сохранения.
                  </p>
                </>
              )}
            </div>

            <details className="composer__more">
              <summary>
                <Bell size={13} aria-hidden="true" />
                <span className="composer__more-title">Уведомления и порог скидки</span>
                <span className="composer__more-state">{notifSummary}</span>
                <ChevronDown size={14} aria-hidden="true" className="composer__more-chev" />
              </summary>
              <div className="composer__more-body">
                {notifStatus && !notifStatus.configured && (
                  <p className="composer__tg-warn">
                    <TriangleAlert size={13} aria-hidden="true" />
                    <span>
                      Telegram не подключён — уведомления в чат приходить не будут. Подключите бота в{" "}
                      <Link to="/console/settings">Настройках</Link>.
                    </span>
                  </p>
                )}
                {notifStatus?.configured && notifSettings && !notifSettings.enabled && (
                  <p className="composer__tg-warn">
                    <TriangleAlert size={13} aria-hidden="true" />
                    <span>
                      Внешние уведомления выключены в <Link to="/console/settings">Настройках</Link> — включите их,
                      чтобы получать совпадения в Telegram.
                    </span>
                  </p>
                )}
                <div className="rules">
                  <div className="rules__row">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={notifyNew}
                      aria-label="Присылать совпадения этого поиска в Telegram"
                      className={cx("switch", notifyNew && "is-on")}
                      onClick={() => setNotifyNew((v) => !v)}
                    >
                      <span className="switch__track">
                        <span className="switch__knob" />
                      </span>
                      <span className="switch__text">{notifyNew ? "ПРИСЫЛАТЬ В TELEGRAM" : "БЕЗ УВЕДОМЛЕНИЙ"}</span>
                    </button>
                    <label className="rules__field" htmlFor="wl-new-discount">
                      <span className="mono-label">ПОРОГ СКИДКИ, %</span>
                      <input
                        id="wl-new-discount"
                        className="input input--sm mono"
                        type="number"
                        inputMode="decimal"
                        step="0.5"
                        min={-100}
                        max={100}
                        placeholder={globalThreshold == null ? "без порога" : `из настроек: ${globalThreshold}%`}
                        value={minDiscountNew}
                        aria-invalid={newDiscountError ? true : undefined}
                        aria-describedby={newDiscountError ? "wl-new-discount-error" : undefined}
                        onChange={(e) => setMinDiscountNew(e.target.value)}
                      />
                      {newDiscountError && (
                        <span id="wl-new-discount-error" className="field-error" role="alert">
                          {newDiscountError}
                        </span>
                      )}
                    </label>
                  </div>
                  <p className="mono-note">
                    Колокольчик в ленте появляется всегда. Переключатель и порог управляют только Telegram-уведомлениями
                    этого поиска. Пусто — действует общий порог из «Настроек»
                    {globalThreshold != null ? ` (${globalThreshold}%)` : " (без порога)"}. Подозрительные лоты порог
                    обходят. Отрицательный порог, например −10%, пропускает и лоты дороже рынка до 10%.
                  </p>
                </div>
              </div>
            </details>

            <div className="composer__foot">
              <button className="btn btn--primary" disabled={!canSubmit} type="submit" aria-describedby="wl-submit-reason">
                {submitting ? "СОЗДАЁМ…" : "СОЗДАТЬ ПОИСК"}
              </button>
              <span id="wl-submit-reason" className="mono-note" role="status">
                {canSubmit
                  ? "Сразу проверим OLX и покажем, сколько совпадений нашлось. Дальше поиск будет следить сам."
                  : disabledReason}
              </span>
            </div>

            {notice && (
              <div className={cx("notice", notice.type === "ok" ? "notice--ok" : "notice--err")} role="status">
                {notice.type === "ok" ? <Check size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
                <span>{notice.text}</span>
              </div>
            )}

            {created && (
              <div className="created" role="status">
                <span className="created__icon" aria-hidden="true">
                  <Check size={15} />
                </span>
                <div className="created__body">
                  <strong>
                    {created.pausedByLimit
                      ? "Поиск создан на паузе"
                      : `Поиск создан · найдено ${created.found}`}
                  </strong>
                  <span className="created__query">«{created.name}»</span>
                  {created.name !== created.query && (
                    <span className="created__hint">Ключевые слова: «{created.query}»</span>
                  )}
                  {created.pausedByLimit ? (
                    <span className="created__hint">
                      На бесплатном тарифе активен только один поиск. Включите этот поиск в списке справа
                      (текущий встанет на паузу) или оформите подписку SWEEP (24) в «Настройках».
                    </span>
                  ) : (
                    <span className="created__hint">
                      {created.isQuery
                        ? "Совпадения из проверки OLX уже в ленте; дальше пульт будет следить за новыми объявлениями."
                        : "Проверены объявления за 24 часа; новые совпадения появятся в ленте автоматически."}
                    </span>
                  )}
                </div>
                {!created.pausedByLimit && (
                  <button
                    type="button"
                    className="btn btn--sm btn--primary created__go"
                    onClick={() => showMatches(created.watchlistId)}
                  >
                    Показать совпадения <ArrowRight size={13} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className="created__close"
                  onClick={() => setCreated(null)}
                  aria-label="Скрыть сообщение о создании поиска"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
          </form>
        </section>

        <section className="watchlists__tasks" aria-labelledby="tasks-title">
          <div className="panel__head panel__head--bare">
            <div>
              <span className="mono-label">МОИ ПОИСКИ</span>
              <h2 id="tasks-title" className="panel__title">
                Сейчас следят <span className="panel__count">{tasks.filter((t) => t.active).length}</span>
              </h2>
            </div>
            <div className="watchlists__head-actions">
              <span className="mono-label">ВСЕГО {tasks.length} · ПАУЗА СОХРАНЯЕТСЯ</span>
              <div className="watchlists__bulk">
                <button
                  type="button"
                  className="btn btn--sm btn--ink"
                  onClick={() => void bulkSetActive(false)}
                  disabled={bulkBusy !== null || activeTasks.length === 0}
                >
                  {bulkBusy === "pause" ? "СТАВИМ НА ПАУЗУ…" : "ПОСТАВИТЬ ВСЕ НА ПАУЗУ"}
                </button>
                <button
                  type="button"
                  className="btn btn--sm btn--ink"
                  onClick={() => void bulkSetActive(true)}
                  disabled={bulkBusy !== null || pausedTasks.length === 0}
                >
                  {bulkBusy === "resume" ? "ВОЗОБНОВЛЯЕМ…" : "ВОЗОБНОВИТЬ ВСЕ"}
                </button>
              </div>
            </div>
          </div>

          {watchlists.error && watchlists.data && (
            <div className="notice notice--err feed__stale" role="status">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>
                Список поисков не обновляется — показаны данные
                {watchlists.lastSuccessAt ? ` ${timeAgo(watchlists.lastSuccessAt, now)}` : ""}. {watchlists.error}
              </span>
              <button type="button" className="btn btn--sm btn--ink" onClick={watchlists.refresh}>
                <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
              </button>
            </div>
          )}
          {watchlists.loading && (
            <div className="statebox statebox--inline">
              <span className="spinner" aria-hidden="true" />
              <p className="mono-label">ЗАГРУЗКА ПОИСКОВ…</p>
            </div>
          )}
          {watchlists.error && !watchlists.data && (
            <div className="statebox statebox--inline">
              <h3>API НЕ ОТВЕЧАЕТ</h3>
              <p>{watchlists.error}</p>
              <button type="button" className="btn btn--sm btn--ink" onClick={watchlists.refresh}>
                ПОВТОРИТЬ
              </button>
            </div>
          )}
          {watchlists.data && tasks.length === 0 && (
            <div className="statebox statebox--inline">
              <RadarGlyph size={88} />
              <h3>ПОИСКОВ ПОКА НЕТ</h3>
              <p>Опишите первый поиск слева — например, «ноутбук ASUS Vivobook 16 до 250к» или «айфон 13 pro 256 Алматы».</p>
            </div>
          )}

          {ruleNotice && (
            <div className="notice notice--err" role="status">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>{ruleNotice}</span>
            </div>
          )}
          {bulkNotice && (
            <div
              className={cx("notice", bulkNotice.type === "ok" ? "notice--ok" : "notice--err")}
              role="status"
            >
              {bulkNotice.type === "ok" ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <TriangleAlert size={15} aria-hidden="true" />
              )}
              <span>{bulkNotice.text}</span>
            </div>
          )}
          {deleteNotice && (
            <div className={cx("notice", deleteNotice.type === "ok" ? "notice--ok" : "notice--err")} role="status">
              {deleteNotice.type === "ok" ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <TriangleAlert size={15} aria-hidden="true" />
              )}
              <span>{deleteNotice.text}</span>
            </div>
          )}
          {undoDelete && (
            <div className="notice notice--ok notice--undo" role="status">
              <Check size={15} aria-hidden="true" />
              <span>Поиск «{undoDelete.item.name}» удалён.</span>
              <button
                type="button"
                className="btn btn--sm btn--outline"
                onClick={() => void undoLastDelete()}
                disabled={undoBusy}
              >
                {undoBusy ? "ВОССТАНАВЛИВАЕМ…" : "ОТМЕНИТЬ"}
              </button>
            </div>
          )}
          <div className="tasks">
            {tasks.map((w) => {
              const isCreated = created?.watchlistId === w.id;
              const discountError = w.id in discountDrafts ? discountPctError(discountDrafts[w.id]) : null;
              return (
                <article
                  key={w.id}
                  className={cx("task", !w.active && "task--paused", isCreated && "task--created")}
                >
                  {isCreated && <span className="task__new mono-label">НОВЫЙ ПОИСК</span>}
                  <div className="task__head">
                    <div className="task__query">«{w.name}»</div>
                    <div className="task__controls">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={w.active}
                        aria-label={w.active ? "Поставить поиск на паузу" : "Возобновить поиск"}
                        className={cx("switch", w.active && "is-on")}
                        onClick={() => void toggle(w)}
                      >
                        <span className="switch__track">
                          <span className="switch__knob" />
                        </span>
                        <span className="switch__text">{w.active ? "СЛЕДИТ" : "ПАУЗА"}</span>
                      </button>
                      <button
                        type="button"
                        className="delbtn"
                        onClick={() => askDelete(w)}
                        aria-label={`Удалить поиск «${w.name}»`}
                        title="Удалить поиск"
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  {w.name !== w.query && (
                    <p className="task__meaning">Ключевые слова: {w.query}</p>
                  )}
                  <p className="task__meaning">Понял так: {w.parsed.summary}</p>
                  <div className="task__foot">
                    <button
                      type="button"
                      className="task__found"
                      onClick={() => showMatches(w.id)}
                      title="Показать совпадения этого поиска в ленте"
                      aria-label={`Показать в ленте совпадения поиска «${w.name}»: сейчас найдено ${w.currentMatches}`}
                    >
                      Сейчас найдено: <b>{w.currentMatches}</b>
                      <ArrowRight size={12} aria-hidden="true" />
                    </button>
                    <span className="task__stat">
                      последнее: {w.lastMatchAt ? timeAgo(w.lastMatchAt, now) : "ещё не было"}
                    </span>
                    <span className="task__stat">создан {new Date(w.createdAt).toLocaleDateString("ru-RU")}</span>
                  </div>
                  <details className="task__rules-details">
                    <summary>
                      <Bell size={12} aria-hidden="true" />
                      <span className="task__rules-title">Правила уведомлений</span>
                      <span className="task__rules-state">
                        {w.notify ? "Telegram вкл" : "Telegram выкл"}
                        {w.minDiscountPct != null ? ` · порог ${w.minDiscountPct}%` : " · порог из настроек"}
                      </span>
                      <ChevronDown size={13} aria-hidden="true" className="task__rules-chev" />
                    </summary>
                    <div className="task__rules">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={w.notify}
                        aria-label={
                          w.notify
                            ? "Отключить внешние уведомления по этому поиску"
                            : "Включить внешние уведомления по этому поиску"
                        }
                        className={cx("rule-toggle", w.notify && "is-on")}
                        onClick={() => void toggleNotify(w)}
                      >
                        <Bell size={12} aria-hidden="true" />
                        {w.notify ? "УВЕДОМЛЯТЬ" : "БЕЗ УВЕДОМЛЕНИЙ"}
                      </button>
                      <label className="task__threshold" htmlFor={`wl-discount-${w.id}`}>
                        <span className="mono-label">ПОРОГ СКИДКИ, %</span>
                        <input
                          id={`wl-discount-${w.id}`}
                          className="input input--sm mono"
                          type="number"
                          inputMode="decimal"
                          step="0.5"
                          min={-100}
                          max={100}
                          placeholder={globalThreshold == null ? "без порога" : `из настроек: ${globalThreshold}%`}
                          value={discountDrafts[w.id] ?? (w.minDiscountPct == null ? "" : String(w.minDiscountPct))}
                          aria-invalid={discountError ? true : undefined}
                          aria-describedby={discountError ? `wl-discount-${w.id}-error` : undefined}
                          onChange={(e) =>
                            setDiscountDrafts((prev) => ({ ...prev, [w.id]: e.target.value }))
                          }
                          onBlur={() => void commitDiscount(w)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              e.currentTarget.blur();
                            } else if (e.key === "Escape") {
                              setDiscountDrafts((prev) => {
                                const copy = { ...prev };
                                delete copy[w.id];
                                return copy;
                              });
                            }
                          }}
                        />
                      </label>
                      {discountError && (
                        <span id={`wl-discount-${w.id}-error`} className="field-error task__threshold-error" role="alert">
                          {discountError}
                        </span>
                      )}
                    </div>
                    <p className="task__rules-note mono-note">
                      Колокольчик в ленте появляется всегда. Переключатель и порог управляют только Telegram; пусто —
                      общий порог из «Настроек»
                      {globalThreshold != null ? ` (${globalThreshold}%)` : " (без порога)"}. Подозрительные лоты порог
                      обходят. Отрицательный порог, например −10%, пропускает и лоты дороже рынка до 10%.
                    </p>
                  </details>
                </article>
              );
            })}
          </div>
        </section>
      </div>

      <section className="panel alerts-panel" aria-labelledby="alerts-title">
        <div className="panel__head panel__head--bare">
          <div>
            <span className="mono-label">ЖУРНАЛ СОВПАДЕНИЙ</span>
            <h2 id="alerts-title" className="panel__title">
              Последние совпадения
            </h2>
          </div>
          <span className="mono-label">ПОКАЗАНЫ ПОСЛЕДНИЕ 6</span>
        </div>
        {alerts.error && alerts.data && (
          <div className="notice notice--err feed__stale" role="status">
            <TriangleAlert size={15} aria-hidden="true" />
            <span>
              Журнал совпадений не обновляется — показаны данные
              {alerts.lastSuccessAt ? ` ${timeAgo(alerts.lastSuccessAt, now)}` : ""}. {alerts.error}
            </span>
            <button type="button" className="btn btn--sm btn--ink" onClick={alerts.refresh}>
              <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
            </button>
          </div>
        )}
        {alerts.loading && !alerts.data && (
          <div className="statebox statebox--inline">
            <span className="spinner" aria-hidden="true" />
            <p className="mono-label">ЗАГРУЗКА ЖУРНАЛА…</p>
          </div>
        )}
        {alerts.error && !alerts.data && (
          <div className="statebox statebox--inline">
            <h3>API НЕ ОТВЕЧАЕТ</h3>
            <p>{alerts.error}</p>
            <button type="button" className="btn btn--sm btn--ink" onClick={alerts.refresh}>
              <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
            </button>
          </div>
        )}
        {alerts.data && alerts.data.items.length > 0 ? (
          <div className="alerts-feed">
            {alerts.data.items.map((a) => (
              <AlertRow
                key={a.id}
                alert={a}
                now={now}
                onOpen={(listingId) => navigate(`/console?id=${encodeURIComponent(listingId)}`)}
              />
            ))}
          </div>
        ) : alerts.data ? (
          <p className="mono-note alerts-panel__empty">
            Пока ни одно объявление не совпало с поисками. Как только совпадёт — появится здесь и в ленте с
            колокольчиком.
          </p>
        ) : null}
      </section>

      {pendingDelete && (
        <ConfirmDeleteDialog
          watchlist={pendingDelete}
          ready={deleteReady}
          busy={deletingId === pendingDelete.id}
          onCancel={closeDeleteDialog}
          onConfirm={() => void confirmDelete()}
        />
      )}
    </div>
  );
}

/**
 * Модальное подтверждение удаления поиска. Отдельная кнопка подтверждения и
 * задержка готовности защищают от случайного двойного клика по корзине.
 */
export function ConfirmDeleteDialog({
  watchlist,
  ready,
  busy,
  onCancel,
  onConfirm
}: {
  watchlist: Pick<WatchlistDTO, "name" | "query">;
  ready: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  return (
    <div
      className="onboarding confirm-delete"
      role="presentation"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          onCancel();
        }
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="panel onboarding__panel confirm-delete__panel"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-delete-title"
        aria-describedby="confirm-delete-desc"
      >
        <Screw className="panel__screw panel__screw--tl" />
        <Screw className="panel__screw panel__screw--tr" />
        <Screw className="panel__screw panel__screw--bl" />
        <Screw className="panel__screw panel__screw--br" />
        <header className="confirm-delete__head">
          <span className="mono-label">УДАЛЕНИЕ ПОИСКА</span>
          <h2 id="confirm-delete-title" className="confirm-delete__title">
            Удалить поиск «{watchlist.name}»?
          </h2>
        </header>
        <div className="confirm-delete__body">
          <p id="confirm-delete-desc">
            Поиск и его совпадения исчезнут на всех устройствах. Если удалите случайно, сразу после этого можно нажать
            «Отменить».
          </p>
          {watchlist.name !== watchlist.query && (
            <p className="confirm-delete__query">
              Ключевые слова: <code>{watchlist.query}</code>
            </p>
          )}
        </div>
        <div className="confirm-delete__actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn btn--ink"
            onClick={onCancel}
            disabled={busy}
          >
            ОТМЕНА
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={onConfirm}
            disabled={!ready || busy}
          >
            {busy ? "УДАЛЯЕМ…" : "УДАЛИТЬ ПОИСК"}
          </button>
        </div>
      </div>
    </div>
  );
}
