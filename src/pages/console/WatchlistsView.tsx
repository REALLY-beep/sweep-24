import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight, Bell, Check, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import type { ParsedQuery, WatchlistDTO } from "../../../shared/types";
import { api } from "../../lib/api";
import { cx, formatTenge, timeAgo } from "../../lib/format";
import { usePolling } from "../../lib/usePolling";
import { useNow } from "../../lib/useNow";
import { RadarGlyph, Screw, VerdictBadge } from "../../components/ui";

const EXAMPLES = [
  "айфон 13 pro до 250к Алматы не битый",
  "pixel 8 8a до 190к",
  "редми ноут 13 про 256 до 110к чек",
  "samsung s24 ultra до 370к",
  "айфон 15 пм 256 до 500к",
  "oneplus 12 до 240к"
];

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

export function WatchlistsView() {
  const now = useNow(1000);
  const navigate = useNavigate();

  const [query, setQuery] = useState("");
  const [parsed, setParsed] = useState<ParsedQuery | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [confirmDel, setConfirmDel] = useState<number | null>(null);
  // Правила внешних уведомлений нового поиска
  const [notifyNew, setNotifyNew] = useState(true);
  const [minDiscountNew, setMinDiscountNew] = useState("");
  // Черновики порогов для существующих поисков (id → строка поля)
  const [discountDrafts, setDiscountDrafts] = useState<Record<number, string>>({});
  const [ruleNotice, setRuleNotice] = useState<string | null>(null);

  const watchlists = usePolling(api.watchlists, 6000, []);
  const alerts = usePolling((signal) => api.alerts(6, signal), 5000, []);

  const cleanQuery = query.replace(/\s+/g, " ").trim();
  const previewFresh = parsed != null && previewFor === cleanQuery;

  // Живой разбор запроса: показываем, как пульт понял фразу, до сохранения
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

  const canSubmit = previewFresh && parsed?.meaningful === true && !parsing && !parseError && !submitting;

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit) return;
    let minDiscountPct: number | null = null;
    const rawDiscount = minDiscountNew.trim().replace(",", ".");
    if (rawDiscount !== "") {
      minDiscountPct = Number(rawDiscount);
      if (!Number.isFinite(minDiscountPct) || minDiscountPct < -100 || minDiscountPct > 100) {
        setNotice({ type: "err", text: "Порог скидки должен быть числом от −100 до 100 или пустым." });
        return;
      }
    }
    setSubmitting(true);
    setNotice(null);
    try {
      const res = await api.createWatchlist(cleanQuery, { notify: notifyNew, minDiscountPct });
      setNotice({
        type: "ok",
        text: `Поиск создан и поставлен на обход. Проверено ${res.checked} объявлений за 24 ч, совпадений: ${res.retroMatched}.`
      });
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
    watchlists.setData((prev) =>
      prev ? { items: prev.items.map((it) => (it.id === w.id ? { ...it, active: next } : it)) } : prev
    );
    try {
      await api.toggleWatchlist(w.id, next);
    } catch {
      watchlists.refresh();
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
    const draft = discountDrafts[w.id].trim().replace(",", ".");
    setRuleNotice(null);
    let next: number | null = null;
    if (draft !== "") {
      next = Number(draft);
      if (!Number.isFinite(next) || next < -100 || next > 100) {
        setRuleNotice("Порог скидки должен быть числом от −100 до 100 или пустым.");
        return;
      }
    }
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

  const remove = async (id: number) => {
    if (confirmDel !== id) {
      setConfirmDel(id);
      window.setTimeout(() => setConfirmDel((cur) => (cur === id ? null : cur)), 3200);
      return;
    }
    setConfirmDel(null);
    try {
      await api.deleteWatchlist(id);
      watchlists.setData((prev) => (prev ? { items: prev.items.filter((it) => it.id !== id) } : prev));
      alerts.refresh();
    } catch {
      watchlists.refresh();
    }
  };

  const tasks = watchlists.data?.items ?? [];

  return (
    <div className="watchlists">
      <div className="watchlists__grid">
        <section className="panel composer" aria-labelledby="composer-title">
          <Screw className="panel__screw panel__screw--tl" />
          <Screw className="panel__screw panel__screw--tr" />
          <Screw className="panel__screw panel__screw--bl" />
          <Screw className="panel__screw panel__screw--br" />

          <div className="panel__head">
            <div>
              <span className="mono-label">СЕКЦИЯ 02.1 / НОВОЕ ЗАДАНИЕ</span>
              <h2 id="composer-title" className="panel__title">
                Новый поиск
              </h2>
            </div>
            <span className="badge-outline mono-label">БЕЗ КОДА И СИНТАКСИСА</span>
          </div>

          <form onSubmit={(e) => void submit(e)} className="composer__form">
            <label className="mono-label composer__label" htmlFor="wl-query">
              НАПИШИТЕ СЛОВАМИ, КАК ОБЪЯСНИЛИ БЫ ДРУГУ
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
              placeholder="Например: айфон 13 pro до 250к Алматы не битый"
            />
            <div className="composer__examples">
              <span className="mono-label">ПРИМЕРЫ:</span>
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
              <div className="parse__head">
                <span className="mono-label">РАЗБОР ЗАПРОСА</span>
                <span
                  className={cx(
                    "parse__status mono-label",
                    previewFresh && parsed?.meaningful && "is-ok",
                    parseError && "is-err"
                  )}
                >
                  {parsing
                    ? "ЧИТАЮ…"
                    : parseError
                      ? "API НЕДОСТУПЕН"
                      : previewFresh
                        ? parsed?.meaningful
                          ? "РАСПОЗНАНО"
                          : "НЕ РАСПОЗНАНО"
                        : "ОЖИДАНИЕ"}
                </span>
              </div>
              {previewFresh && parsed && parsed.meaningful ? (
                <>
                  <div className="parse__summary">
                    <span className="parse__arrow" aria-hidden="true">
                      →
                    </span>
                    <span>{parsed.summary}</span>
                  </div>
                  <TokenChips tokens={parsed.tokens} />
                </>
              ) : previewFresh && parsed && !parsed.meaningful && cleanQuery.length >= 2 ? (
                <p className="parse__empty">
                  Пока не вижу модель, память или ключевые слова. Добавьте модель: «iphone 13», «pixel 8a»,
                  «redmi note 13 pro» — или слово вроде «чек».
                </p>
              ) : (
                <p className="parse__hint">Начните печатать — пульт покажет, как понял фразу, ещё до сохранения.</p>
              )}
            </div>

            <div className="rules">
              <div className="rules__row">
                <button
                  type="button"
                  role="switch"
                  aria-checked={notifyNew}
                  aria-label="Присылать совпадения нового поиска в Telegram"
                  className={cx("switch", notifyNew && "is-on")}
                  onClick={() => setNotifyNew((v) => !v)}
                >
                  <span className="switch__track">
                    <span className="switch__knob" />
                  </span>
                  <span className="switch__text">{notifyNew ? "В TELEGRAM" : "БЕЗ УВЕДОМЛЕНИЙ"}</span>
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
                    placeholder="из настроек"
                    value={minDiscountNew}
                    onChange={(e) => setMinDiscountNew(e.target.value)}
                  />
                </label>
              </div>
              <p className="mono-note">
                Колокольчик в ленте появляется всегда. Переключатель и порог управляют только внешними уведомлениями
                этого поиска. Пусто — действует общий порог из раздела «Настройки»; подозрительные лоты порог обходят.
              </p>
            </div>

            <div className="composer__foot">
              <button className="btn btn--primary" disabled={!canSubmit} type="submit">
                {submitting ? "СОЗДАЮ…" : "ПОСТАВИТЬ НА ОБХОД"}
              </button>
              <span className="mono-note">
                Поиск сразу проверит объявления за последние 24 часа и продолжит следить за новыми.
              </span>
            </div>

            {notice && (
              <div className={cx("notice", notice.type === "ok" ? "notice--ok" : "notice--err")} role="status">
                {notice.type === "ok" ? <Check size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
                <span>{notice.text}</span>
              </div>
            )}
          </form>
        </section>

        <section className="watchlists__tasks" aria-labelledby="tasks-title">
          <div className="panel__head panel__head--bare">
            <div>
              <span className="mono-label">СЕКЦИЯ 02.2 / АКТИВНЫЕ ЗАДАНИЯ</span>
              <h2 id="tasks-title" className="panel__title">
                На обходе <span className="panel__count">{tasks.filter((t) => t.active).length}</span>
              </h2>
            </div>
            <span className="mono-label">ВСЕГО {tasks.length} · ПАУЗА СОХРАНЯЕТСЯ</span>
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
              <p className="mono-label">ЗАГРУЗКА ЗАДАНИЙ…</p>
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
              <h3>ЗАДАНИЙ ПОКА НЕТ</h3>
              <p>Опишите первый поиск слева — например, «айфон 13 pro до 250к не битый».</p>
            </div>
          )}

          {ruleNotice && (
            <div className="notice notice--err" role="status">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>{ruleNotice}</span>
            </div>
          )}
          <div className="tasks">
            {tasks.map((w, idx) => (
              <article key={w.id} className={cx("task", !w.active && "task--paused")}>
                <div className="task__head">
                  <span className="mono-label">
                    ЗАДАНИЕ {String(idx + 1).padStart(2, "0")} · ID {w.id}
                  </span>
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
                      <span className="switch__text">{w.active ? "В ОБХОДЕ" : "ПАУЗА"}</span>
                    </button>
                    <button
                      type="button"
                      className={cx("delbtn", confirmDel === w.id && "is-confirm")}
                      onClick={() => void remove(w.id)}
                      aria-label={confirmDel === w.id ? "Подтвердить удаление поиска" : "Удалить поиск"}
                    >
                      {confirmDel === w.id ? "УДАЛИТЬ?" : <Trash2 size={14} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
                <div className="task__query">«{w.query}»</div>
                <TokenChips tokens={w.parsed.tokens.filter((t) => t.kind !== "unrecognized")} small />
                <div className="task__foot">
                  <span className="task__stat">
                    <b>{w.matchesTotal}</b> совпадений
                  </span>
                  <span className="task__stat">
                    последнее: {w.lastMatchAt ? timeAgo(w.lastMatchAt, now) : "ещё не было"}
                  </span>
                  <span className="task__stat">создан {new Date(w.createdAt).toLocaleDateString("ru-RU")}</span>
                </div>
                <div className="task__rules">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={w.notify}
                    aria-label={w.notify ? "Отключить внешние уведомления по этому поиску" : "Включить внешние уведомления по этому поиску"}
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
                      placeholder="из настроек"
                      value={discountDrafts[w.id] ?? (w.minDiscountPct == null ? "" : String(w.minDiscountPct))}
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
                </div>
              </article>
            ))}
          </div>
        </section>
      </div>

      <section className="panel alerts-panel" aria-labelledby="alerts-title">
        <div className="panel__head panel__head--bare">
          <div>
            <span className="mono-label">СЕКЦИЯ 02.3 / ЖУРНАЛ СРАБАТЫВАНИЙ</span>
            <h2 id="alerts-title" className="panel__title">
              Последние сигналы по поискам
            </h2>
          </div>
          <span className="mono-label">ПОКАЗАНЫ ПОСЛЕДНИЕ 6</span>
        </div>
        {alerts.error && alerts.data && (
          <div className="notice notice--err feed__stale" role="status">
            <TriangleAlert size={15} aria-hidden="true" />
            <span>
              Журнал сигналов не обновляется — показаны данные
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
              <button
                key={a.id}
                type="button"
                className="alertrow"
                onClick={() => navigate(`/console?id=${encodeURIComponent(a.listingId)}`)}
              >
                <span className="alertrow__time mono">{timeAgo(a.createdAt, now)}</span>
                <span className="alertrow__body">
                  <span className="alertrow__title">{a.listing.title}</span>
                  <span className="alertrow__query">
                    <Bell size={11} aria-hidden="true" /> «{a.watchlistQuery}»
                  </span>
                </span>
                <span className="alertrow__price">{formatTenge(a.listing.price)}</span>
                <VerdictBadge verdict={a.listing.verdict} discountPct={a.listing.discountPct} size="sm" />
                <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            ))}
          </div>
        ) : alerts.data ? (
          <p className="mono-note alerts-panel__empty">
            Пока ни одно объявление не совпало с поисками. Как только совпадёт — появится здесь и в ленте с колокольчиком.
          </p>
        ) : null}
      </section>
    </div>
  );
}
