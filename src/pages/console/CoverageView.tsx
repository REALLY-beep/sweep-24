import { useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { Info, MapPin, Plus, RefreshCw, TriangleAlert } from "lucide-react";
import { api } from "../../lib/api";
import { isTelegramMiniApp } from "../../lib/telegram";
import { cx, formatClock, formatNumber, formatTime, formatTimeSec, plural, timeAgo } from "../../lib/format";
import { useNow } from "../../lib/useNow";
import { Led, RadarGlyph, Screw } from "../../components/ui";
import type { ConsoleOutletContext } from "./ConsoleLayout";

const RUN_STATUS: Record<string, { label: string; tone: "ok" | "warn" | "err" }> = {
  ok: { label: "ОК", tone: "ok" },
  blocked: { label: "БЛОК", tone: "err" },
  error: { label: "ОШИБКА", tone: "warn" }
};

/** Средний перехват после обновления OLX: секунды для быстрых замеров, минуты — для долгих */
function formatAvgLatency(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  return sec >= 90 ? `${(sec / 60).toFixed(1)} мин` : `${sec.toFixed(1)} с`;
}

export function CoverageView() {
  const now = useNow(1000);
  const { coverage } = useOutletContext<ConsoleOutletContext>();
  const [ticking, setTicking] = useState(false);
  const [tickNote, setTickNote] = useState<string | null>(null);

  const cov = coverage.data;
  // Почасовая активность, число выгодных и средний перехват приходят из coverage
  // уже отфильтрованными по текущему источнику (demo/olx), без глобального /stats.
  const hourly = cov?.hourly ?? [];
  const maxHour = Math.max(1, ...hourly.map((h) => h.count));
  const cities = cov?.cities ?? [];
  const maxCity = Math.max(1, ...cities.map((c) => c.listings24h));
  const totals = cov?.totals;

  const manualSweep = async () => {
    setTicking(true);
    setTickNote(null);
    try {
      const res = await api.demoTick(1);
      setTickNote(`Внеплановый обход выполнен: новых лотов ${res.created.length}, срабатываний ${res.alerts}.`);
      coverage.refresh();
    } catch (e) {
      setTickNote(e instanceof Error ? e.message : "Не удалось выполнить обход");
    } finally {
      setTicking(false);
    }
  };

  if (coverage.loading && !cov) {
    return (
      <div className="statebox">
        <span className="spinner" aria-hidden="true" />
        <p className="mono-label">ЗАГРУЗКА КАРТЫ ПОКРЫТИЯ…</p>
      </div>
    );
  }

  if (coverage.error && !cov) {
    return (
      <div className="statebox">
        <RadarGlyph size={96} />
        <h3>API НЕ ОТВЕЧАЕТ</h3>
        <p>{coverage.error}</p>
        <button type="button" className="btn btn--sm btn--ink" onClick={coverage.refresh}>
          <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
        </button>
      </div>
    );
  }

  if (!cov || !totals) return null;

  return (
    <div className="coverage">
      {coverage.error && (
        <div className="notice notice--err feed__stale" role="status">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>
            Связь с API потеряна — показаны данные покрытия
            {coverage.lastSuccessAt ? ` ${timeAgo(coverage.lastSuccessAt, now)}` : ""}. {coverage.error}
          </span>
          <button type="button" className="btn btn--sm btn--ink" onClick={coverage.refresh}>
            <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
          </button>
        </div>
      )}
      {/* Приборная панель обхода */}
      <section className="panel panel--screws coverage__summary" aria-label="Сводка обхода">
        <Screw className="panel__screw panel__screw--tl" />
        <Screw className="panel__screw panel__screw--tr" />
        <Screw className="panel__screw panel__screw--bl" />
        <Screw className="panel__screw panel__screw--br" />
        <div className="covstats">
          <div className="covstat">
            <span className="mono-label">ОБХОДОВ ЗА 24 Ч</span>
            <span className="screen__digits covstat__num">{formatNumber(totals.runs24h)}</span>
            <span className="covstat__note">
              {totals.okRatePct != null ? `успешных ${totals.okRatePct}%` : "статистики пока нет"}
            </span>
          </div>
          <div className="covstat">
            <span className="mono-label">ЗАБЛОКИРОВАНО</span>
            <span className={cx("screen__digits covstat__num", totals.blocked24h > 0 && "covstat__num--red")}>
              {formatNumber(totals.blocked24h)}
            </span>
            <span className="covstat__note">ответов 403 / 429</span>
          </div>
          <div className="covstat">
            <span className="mono-label">ПРОСМОТРЕНО ЛОТОВ</span>
            <span className="screen__digits covstat__num">{formatNumber(totals.fetched24h)}</span>
            <span className="covstat__note">органических объявлений до дедупликации</span>
          </div>
          <div className="covstat">
            <span className="mono-label">НОВЫХ В БАЗЕ</span>
            <span className="screen__digits covstat__num">{formatNumber(totals.inserted24h)}</span>
            <span className="covstat__note">из них выгодных {formatNumber(cov.deals24h)}</span>
          </div>
          <div className="covstat covstat--wide">
            <span className="mono-label">ПОСЛЕДНИЙ ОБХОД</span>
            <span className="covstat__clock mono">{cov.lastSweepAt ? formatTimeSec(cov.lastSweepAt) : "—"}</span>
            <span className="covstat__note">
              {cov.lastSweepAt ? `${timeAgo(cov.lastSweepAt, now)} · следующий по расписанию` : "ещё не выполнялся"}
            </span>
            {cov.mode === "demo" && !isTelegramMiniApp() && (
              <button type="button" className="btn btn--sm btn--ink covstat__btn" onClick={() => void manualSweep()} disabled={ticking}>
                <Plus size={13} aria-hidden="true" /> {ticking ? "ОБХОД…" : "ВНЕПЛАНОВЫЙ ОБХОД"}
              </button>
            )}
          </div>
        </div>
        {tickNote && <div className="notice notice--ok coverage__ticknote">{tickNote}</div>}
      </section>

      <div className="coverage__grid">
        {/* Активность по часам */}
        <section className="panel coverage__chart" aria-labelledby="chart-title">
          <div className="panel__head panel__head--bare">
            <div>
              <span className="mono-label">СЕКЦИЯ 03.1 / АКТИВНОСТЬ</span>
              <h2 id="chart-title" className="panel__title">
                Поток за 24 часа
              </h2>
            </div>
            <div className="chart__legend mono-label">
              <span className="chart__key chart__key--all" /> все лоты
              <span className="chart__key chart__key--deal" /> выгодные
            </div>
          </div>
          <div className="chart" role="img" aria-label="Гистограмма объявлений по часам за сутки">
            {hourly.map((h, i) => {
              const all = (h.count / maxHour) * 100;
              const deal = (h.deals / maxHour) * 100;
              const isNow = i === hourly.length - 1;
              return (
                <div key={h.hourStart} className={cx("chart__col", isNow && "is-now")} title={`${formatTime(h.hourStart)} — ${h.count} объявл., выгодных ${h.deals}`}>
                  <span className="chart__val mono">{h.count > 0 ? h.count : ""}</span>
                  <span className="chart__bar" style={{ height: `${Math.max(all, h.count > 0 ? 3 : 0)}%` }}>
                    {h.deals > 0 && <span className="chart__bar-deal" style={{ height: `${all > 0 ? Math.min(100, (deal / all) * 100) : 0}%` }} />}
                  </span>
                  <span className="chart__tick mono">{i % 3 === 0 || isNow ? formatTime(h.hourStart) : ""}</span>
                </div>
              );
            })}
          </div>
          <p className="chart__note mono-note">
            <Led tone="red" /> Сейчас {formatClock(now)} · в среднем{" "}
            {formatAvgLatency(cov.avgLatencySec)} от обновления OLX до обнаружения
          </p>
        </section>

        {/* Параметры источника */}
        <section className="panel coverage__source" aria-labelledby="source-title">
          <div className="panel__head panel__head--bare">
            <div>
              <span className="mono-label">СЕКЦИЯ 03.2 / ИСТОЧНИК</span>
              <h2 id="source-title" className="panel__title">
                Канал поступления
              </h2>
            </div>
          </div>
          <dl className="sourcelist">
            <div>
              <dt>Режим</dt>
              <dd>
                <Led tone={cov.mode === "olx" ? "ink" : "red"} />
                {cov.mode === "olx" ? "Лента OLX.kz — реальные объявления" : "Демо-генератор (синтетика)"}
              </dd>
            </div>
            <div>
              <dt>Телеграм-алерты</dt>
              <dd>
                <Led tone={cov.telegram ? "ink" : "dim"} />
                {cov.telegram
                  ? `Бот подключён${cov.notificationsPending > 0 ? ` · в очереди ${cov.notificationsPending}` : ""}`
                  : cov.telegramConfigured
                    ? "Настроен, уведомления выключены"
                    : "Настройки на ПК → Telegram → Зайти"}
                <Link to="/console/settings" className="setlink">
                  Настроить
                </Link>
              </dd>
            </div>
            <div>
              <dt>{cov.mode === "olx" ? "География ленты" : "Городов в обходе"}</dt>
              <dd>
                {cov.mode === "olx"
                  ? `${cities.length} городов в таблице · лента по всему Казахстану`
                  : `${cities.length} · весь Казахстан`}
              </dd>
            </div>
            <div>
              <dt>Последний сбой</dt>
              <dd>
                {totals.blocked24h > 0
                  ? `${totals.blocked24h} ${plural(totals.blocked24h, ["блокировка", "блокировки", "блокировок"])} за 24 ч`
                  : "не зафиксирован"}
              </dd>
            </div>
          </dl>
          <div className="sourcelist__note">
            <Info size={14} aria-hidden="true" />
            <p>
              {cov.mode === "demo"
                ? "Демо-стенд не обращается к olx.kz: объявления генерируются локально по рыночным приорам. Fast-режим ускоряет здесь только очередь уведомлений; интервалы ленты и текстовых поисков действуют в боевом режиме OLX.kz. Боевой режим включается в настольном приложении или переменной INGEST_MODE=olx."
                : "Пульт опрашивает публичную JSON-ленту OLX.kz каждые 25 с (в fast-режиме — каждые 12 с; в настольном приложении — через сетевой стек Chromium, без прокси). Fast-режим также ускоряет проверку очереди уведомлений в любом режиме. При 403/429 делает паузу и пишет событие в журнал ниже — без обхода капчи. При первом запуске приложение запрашивает первые две страницы ленты, чтобы подхватить свежие объявления; полный добор за 24 часа не гарантируется."}
            </p>
          </div>
        </section>
      </div>

      {/* Города */}
      <section className="panel coverage__cities" aria-labelledby="cities-title">
        <div className="panel__head panel__head--bare">
          <div>
            <span className="mono-label">СЕКЦИЯ 03.3 / ГЕОГРАФИЯ</span>
            <h2 id="cities-title" className="panel__title">
              20 городов Казахстана
            </h2>
          </div>
          <span className="mono-label">ДАННЫЕ ЗА 24 Ч · ШЫМКЕНТ ВКЛЮЧЁН</span>
        </div>
        <div className="tablewrap">
          <table className="dtable covtable">
            <thead>
              <tr>
                <th scope="col">№</th>
                <th scope="col">Город</th>
                <th scope="col">Объявлений 24 ч</th>
                <th scope="col" className="num">Выгодных</th>
                <th scope="col" className="num" title="Среднее время от обновления объявления на OLX до обнаружения пультом">
                  Ср. после обновления
                </th>
                <th scope="col">Последний обход</th>
                <th scope="col">Статус</th>
              </tr>
            </thead>
            <tbody>
              {cities.map((c, i) => {
                const fresh = c.lastSweepAt != null && now - c.lastSweepAt < 2 * 3600_000;
                return (
                  <tr key={c.name} className={c.name === "Шымкент" ? "covtable__row--hl" : undefined}>
                    <td className="mono covtable__idx">{String(i + 1).padStart(2, "0")}</td>
                    <td>
                      <span className="covtable__city">
                        <MapPin size={12} aria-hidden="true" /> {c.name}
                      </span>
                    </td>
                    <td>
                      <span className="covtable__bar">
                        <span className="covtable__bar-fill" style={{ width: `${Math.max(2, (c.listings24h / maxCity) * 100)}%` }} />
                        <span className="mono covtable__bar-val">{c.listings24h}</span>
                      </span>
                    </td>
                    <td className={cx("num mono", c.deals24h > 0 && "covtable__deals")}>{c.deals24h}</td>
                    <td className="num mono">{formatAvgLatency(c.avgLatencySec)}</td>
                    <td className="mono covtable__time">{c.lastSweepAt ? `${timeAgo(c.lastSweepAt, now)}` : "—"}</td>
                    <td>
                      <span className={cx("runstatus", fresh ? "runstatus--ok" : "runstatus--idle")}>
                        <Led tone={fresh ? "ink" : "dim"} square /> {fresh ? "В НОРМЕ" : "ПЛАНОВЫЙ"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {cov.mode === "olx" && (
          <div className="sourcelist__note">
            <Info size={14} aria-hidden="true" />
            <p>
              В таблице — 20 крупнейших городов из онтологии. Объявления из других населённых пунктов (Каскелен,
              Темиртау, Отеген батыра и др.) остаются в ленте со своим настоящим городом.
            </p>
          </div>
        )}
      </section>

      {/* Журнал обхода */}
      <section className="panel coverage__log" aria-labelledby="log-title">
        <div className="panel__head panel__head--bare">
          <div>
            <span className="mono-label">СЕКЦИЯ 03.4 / ЖУРНАЛ КРАУЛЕРА</span>
            <h2 id="log-title" className="panel__title">
              Последние обходы
            </h2>
          </div>
          <span className="mono-label">ПОКАЗАНЫ ПОСЛЕДНИЕ {cov.runs.length}</span>
        </div>
        {cov.runs.length === 0 ? (
          <p className="mono-note coverage__empty">Журнал пуст — обходы ещё не выполнялись.</p>
        ) : (
          <div className="tablewrap">
            <table className="dtable runtable">
              <thead>
                <tr>
                  <th scope="col">Время</th>
                  <th scope="col">Источник</th>
                  <th scope="col">Город</th>
                  <th scope="col" className="num">Длит.</th>
                  <th scope="col" className="num">Лотов</th>
                  <th scope="col" className="num">Новых</th>
                  <th scope="col">Статус</th>
                  <th scope="col">Примечание</th>
                </tr>
              </thead>
              <tbody>
                {cov.runs.map((r) => {
                  const st = RUN_STATUS[r.status] ?? { label: r.status.toUpperCase(), tone: "warn" as const };
                  return (
                    <tr key={r.id}>
                      <td className="mono">{formatTimeSec(r.startedAt)}</td>
                      <td className="mono">{r.source === "demo" ? "demo" : "olx.kz"}</td>
                      <td>{r.city ?? <span className="muted">— весь РК —</span>}</td>
                      <td className="num mono">{(r.durationMs / 1000).toFixed(1)} с</td>
                      <td className="num mono">{r.fetched}</td>
                      <td className="num mono">{r.inserted}</td>
                      <td>
                        <span className={cx("runstatus", `runstatus--${st.tone}`)}>
                          <Led tone={st.tone === "ok" ? "ink" : "red"} square /> {st.label}
                        </span>
                      </td>
                      <td className="runtable__note">{r.note ?? "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
