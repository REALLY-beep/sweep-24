import { useEffect, useState } from "react";
import { isTelegramMiniApp } from "../../lib/telegram";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { Activity, ArrowLeft, BellRing, CircleHelp, FileText, ListFilter, Map as MapIcon, ShieldCheck } from "lucide-react";
import { api } from "../../lib/api";
import { APP_VERSION, BUILD_CHANNEL_LABEL, IS_PERSONAL_BUILD } from "../../lib/build";
import { hasSeenOnboarding } from "../../lib/onboarding";
import { usePolling } from "../../lib/usePolling";
import { useNow } from "../../lib/useNow";
import { cx, formatClock, formatDate } from "../../lib/format";
import { Barcode, Brand, Led } from "../../components/ui";
import { VersionBadge } from "../../components/VersionBadge";
import { ThemeToggle } from "../../components/ThemeToggle";
import { Onboarding } from "../../components/Onboarding";
import { StatusModal } from "../../components/StatusModal";
import { useDesktopUpdater } from "../../lib/useDesktopUpdater";
import type { CoverageDTO, StatsDTO, WatchlistDTO } from "../../../shared/types";
import type { TelegramConnectionDTO } from "../../../shared/telegram";

export interface ConsoleOutletContext {
  telegram: ReturnType<typeof usePolling<TelegramConnectionDTO>>;
  stats: ReturnType<typeof usePolling<StatsDTO>>;
  watchlists: ReturnType<typeof usePolling<{ items: WatchlistDTO[] }>>;
  coverage: ReturnType<typeof usePolling<CoverageDTO>>;
  openOnboarding?: () => void;
  openStatus?: () => void;
}

const NAV = [
  { to: "/console", end: true, index: "01", label: "Сигнал", icon: Activity, key: "feed" },
  { to: "/console/watchlists", end: false, index: "02", label: "Мои поиски", icon: ListFilter, key: "watchlists" },
  { to: "/console/coverage", end: false, index: "03", label: "Покрытие", icon: MapIcon, key: "coverage" },
  { to: "/console/settings", end: false, index: "04", label: "Настройки", icon: BellRing, key: "settings" },
  { to: "/console/manual", end: false, index: "05", label: "Паспорт", icon: FileText, key: "manual" }
] as const;

const TITLES: Record<string, { index: string; title: string; sub: string }> = {
  feed: {
    index: "РАЗДЕЛ 01 / СИГНАЛ",
    title: "Лента перехвата",
    sub: "Свежие объявления, оценка выгоды и риски"
  },
  watchlists: {
    index: "РАЗДЕЛ 02 / ПОИСКИ",
    title: "Мои поиски",
    sub: "Что ищете — словами: телефоны, ноутбуки и любые товары OLX"
  },
  coverage: {
    index: "РАЗДЕЛ 03 / ПОКРЫТИЕ",
    title: "Покрытие и журнал обхода",
    sub: "20 городов Казахстана · состояние краулера"
  },
  settings: {
    index: "РАЗДЕЛ 04 / НАСТРОЙКИ",
    title: "Уведомления и фон",
    sub: "Telegram, очередь, тихие часы, дайджест, трей и автозапуск"
  },
  manual: {
    index: "РАЗДЕЛ 05 / ПАСПОРТ",
    title: "Паспорт изделия SWEEP-24",
    sub: "Как устроен пульт, что он умеет и чего не делает"
  }
};

export function ConsoleLayout() {
  const location = useLocation();
  const now = useNow(1000);
  const mini = isTelegramMiniApp();
  const [tourOpen, setTourOpen] = useState(() => !mini && !hasSeenOnboarding());
  const [statusOpen, setStatusOpen] = useState(false);
  const desktop = useDesktopUpdater();
  const key =
    NAV.find((n) => (n.end ? location.pathname === n.to : location.pathname.startsWith(n.to)))?.key ?? "feed";
  const statsPoll = usePolling(api.stats, 6000, []);
  const [pairing, setPairing] = useState(false);
  const telegram = usePolling(api.telegramStatus, pairing ? 3500 : 12000);
  useEffect(() => {
    setPairing(Boolean(telegram.data?.pairing));
  }, [telegram.data]);
  useEffect(() => {
    window.addEventListener("focus", telegram.refresh);
    return () => window.removeEventListener("focus", telegram.refresh);
  }, [telegram.refresh]);
  const watchlistsPoll = usePolling(api.watchlists, 9000, []);
  // На странице покрытия журнал нужен чаще; в остальных разделах достаточно 12 секунд.
  const coveragePoll = usePolling(api.coverage, key === "coverage" ? 5000 : 12000, []);
  // Статус подписки в каркасе: тариф в системной плате и ссылка «Админка» владельцу.
  const subscriptionPoll = usePolling(api.subscription, 15000, []);
  const subscription = subscriptionPoll.data;
  const isAdmin = subscription?.isAdmin === true;
  const subscriptionLabel = !subscription
    ? "—"
    : subscription.banned
      ? "ЗАБЛОКИРОВАНА"
      : subscription.plan === "paid"
        ? `ПЛАТНЫЙ · ${subscription.daysLeft} ДН.`
        : "БЕСПЛАТНЫЙ";
  const { data: stats, error: statsError, lastSuccessAt: statsAt } = statsPoll;
  const { data: watchlists, error: watchlistsError } = watchlistsPoll;
  const { data: coverage, error: coverageError } = coveragePoll;

  const meta = TITLES[key];
  const wlCount = watchlists?.items.filter((w) => w.active).length ?? 0;
  const pendingCount = stats?.notificationsPending ?? 0;
  const ingestMode = stats?.ingestMode;
  const telegramLabel = !telegram.data || !stats ? "—"
    : !telegram.data.configured ? "НЕ НАСТРОЕН"
    : !telegram.data.linked ? "ОЖИДАЕТ ВХОДА"
    : stats.telegram ? "ПОДКЛЮЧЁН" : "ВЫКЛЮЧЕН";

  // Связь с API и состояние ingest — разные вещи: API может отвечать, пока источник
  // блокирует запросы, и наоборот. Показываем их отдельно и не держим «В ЭФИРЕ» при сбоях.
  const apiError = statsError ?? watchlistsError ?? coverageError;
  const statsStale = statsAt != null && now - statsAt > 18_000;
  let apiState: "connecting" | "online" | "stale" | "offline";
  if (!stats) apiState = apiError ? "offline" : "connecting";
  else if (apiError || statsStale) apiState = "stale";
  else apiState = "online";

  type IngestState = "unknown" | "ok" | "blocked" | "error" | "silent" | "idle";
  const latestRun = coverage?.runs[0] ?? null;
  let ingestState: IngestState = "unknown";
  if (coverage && !coverageError) {
    if (latestRun?.status === "blocked") ingestState = "blocked";
    else if (latestRun?.status === "error") ingestState = "error";
    else if (coverage.lastSweepAt == null) ingestState = "idle";
    else if (now - coverage.lastSweepAt > 120_000) ingestState = "silent";
    else ingestState = "ok";
  }

  let headerChip: { text: string; tone: "red" | "dim"; pulse: boolean };
  if (apiState === "offline") headerChip = { text: "API НЕ ОТВЕЧАЕТ", tone: "dim", pulse: false };
  else if (apiState === "stale") headerChip = { text: "ДАННЫЕ УСТАРЕЛИ", tone: "dim", pulse: false };
  else if (apiState === "connecting") headerChip = { text: "ПОДКЛЮЧЕНИЕ…", tone: "dim", pulse: false };
  else if (ingestState === "blocked") headerChip = { text: "ИСТОЧНИК: БЛОК", tone: "red", pulse: false };
  else if (ingestState === "error") headerChip = { text: "ИСТОЧНИК: СБОЙ", tone: "red", pulse: false };
  else if (ingestState === "silent") headerChip = { text: "ИСТОЧНИК: ТИШИНА", tone: "dim", pulse: false };
  else if (ingestState === "idle") headerChip = { text: "ОЖИДАНИЕ ОБХОДА", tone: "dim", pulse: false };
  else headerChip = { text: "В ЭФИРЕ", tone: "red", pulse: true };

  const updateBadge = desktop.state?.updateAvailable === true;
  const apiStateLabel =
    apiState === "online"
      ? "ОНЛАЙН"
      : apiState === "stale"
        ? "УСТАРЕЛО"
        : apiState === "offline"
          ? "НЕТ СВЯЗИ"
          : "ПОДКЛЮЧЕНИЕ…";
  const apiLedTone: "ink" | "red" | "dim" =
    apiState === "online" ? "ink" : apiState === "offline" || apiState === "stale" ? "red" : "dim";
  const ingestStateLabel =
    ingestState === "ok"
      ? "ОК"
      : ingestState === "blocked"
        ? "БЛОК 403/429"
        : ingestState === "error"
          ? "ОШИБКА"
          : ingestState === "silent"
            ? "ТИШИНА"
            : ingestState === "idle"
              ? "НЕ БЫЛО"
              : "—";
  const ingestLedTone: "ink" | "red" | "dim" =
    ingestState === "ok" ? "ink" : ingestState === "blocked" || ingestState === "error" ? "red" : "dim";
  const ingestNote =
    ingestState === "blocked"
      ? "Последний обход источника заблокирован (403/429) — адаптер повторит попытку позже. Журнал — в разделе «Покрытие»."
      : ingestState === "error"
        ? "Последний обход источника завершился ошибкой — подробности в разделе «Покрытие»."
        : ingestState === "silent" && coverage?.lastSweepAt != null
          ? `Успешных обходов источника не было ${Math.max(1, Math.round((now - coverage.lastSweepAt) / 60000))} мин — проверьте журнал в разделе «Покрытие».`
          : null;

  return (
    <div className={cx("console", mini && "console--mini")}>
      {mini ? (
        <nav className="mini-nav" aria-label="Разделы пульта">
          {NAV.map(n => (
            <NavLink key={n.to} to={n.to} end={n.end}>
              <n.icon size={19} aria-hidden="true" />
              {n.key === "watchlists" ? "Поиски" : n.label}
            </NavLink>
          ))}
          {isAdmin && (
            <NavLink to="/admin">
              <ShieldCheck size={19} aria-hidden="true" />
              Админ
            </NavLink>
          )}
        </nav>
      ) : <aside className="sidebar">
        <div className="sidebar__brand">
          <Brand to="/" />
        </div>
        <div className="sidebar__tag mono-label">
          <span>
            МОДЕЛЬ SWEEP-24{IS_PERSONAL_BUILD && " · PERSONAL BUILD"} · {BUILD_CHANNEL_LABEL} {APP_VERSION}
          </span>
          <VersionBadge size="sm" />
        </div>

        <nav className="nav" aria-label="Разделы пульта">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) => cx("nav__item", isActive && "is-active")}
            >
              <span className="nav__index">{n.index}</span>
              <n.icon size={15} strokeWidth={1.8} aria-hidden="true" />
              <span className="nav__label">{n.label}</span>
              {n.key === "watchlists" && wlCount > 0 && <span className="nav__count">{wlCount}</span>}
              {n.key === "settings" && pendingCount > 0 && <span className="nav__count">{pendingCount}</span>}
              {n.key === "feed" && (
                <span className="nav__live">
                  <Led tone={headerChip.tone} pulse={headerChip.pulse} />
                </span>
              )}
            </NavLink>
          ))}
          {isAdmin && (
            <NavLink
              to="/admin"
              className={({ isActive }) => cx("nav__item", isActive && "is-active")}
            >
              <span className="nav__index">06</span>
              <ShieldCheck size={15} strokeWidth={1.8} aria-hidden="true" />
              <span className="nav__label">Админка</span>
            </NavLink>
          )}
        </nav>

        <div className="sidebar__spacer" />

        <div className="sysplate">
          <div className="sysplate__head">
            <span className="mono-label">СОСТОЯНИЕ СИСТЕМЫ</span>
            <Barcode />
          </div>
          <dl className="sysplate__rows">
            <div>
              <dt>СВЯЗЬ С API</dt>
              <dd>
                <Led tone={apiLedTone} /> {apiStateLabel}
              </dd>
            </div>
            <div>
              <dt>ЭФИР</dt>
              <dd>
                {ingestMode === "olx" ? "ЛЕНТА OLX.KZ" : ingestMode === "demo" ? "ДЕМО-ПОТОК" : "ПОДКЛЮЧЕНИЕ…"}
              </dd>
            </div>
            <div>
              <dt>ОБХОД</dt>
              <dd>
                <Led tone={ingestLedTone} square /> {ingestStateLabel}
              </dd>
            </div>
            <div>
              <dt>ОБНОВЛЕНО</dt>
              <dd>{statsAt ? formatClock(statsAt) : "—"}</dd>
            </div>
            <div>
              <dt>ОБЪЯВЛЕНИЙ 24Ч</dt>
              <dd>{stats?.listings24h ?? "—"}</dd>
            </div>
            <div>
              <dt>АЛЕРТОВ 24Ч</dt>
              <dd>{stats?.alerts24h ?? "—"}</dd>
            </div>
            <div>
              <dt>ПОИСКОВ</dt>
              <dd>{stats?.watchlistsActive ?? "—"} АКТИВНЫХ</dd>
            </div>
            <div>
              <dt>ПОДПИСКА</dt>
              <dd>{subscriptionLabel}</dd>
            </div>
            <div>
              <dt>TELEGRAM</dt>
              <dd>
                {telegramLabel}
                {pendingCount > 0 ? ` · ОЧЕРЕДЬ ${pendingCount}` : ""}
              </dd>
            </div>
          </dl>
          <p className="sysplate__note">
            {apiState === "offline"
              ? "Нет связи с ядром пульта. Проверьте, что сервер запущен и порт доступен."
              : apiState === "stale"
                ? `Последний успешный ответ API был в ${statsAt ? formatClock(statsAt) : "—"}. Показаны устаревшие данные.`
                : ingestMode === "olx"
                  ? "Боевой режим: реальные объявления OLX.kz. Демо-режим включается строкой INGEST_MODE=demo в .env."
                  : ingestMode === "demo"
                    ? "Демо-стенд: объявления синтетические, к OLX.kz запросов нет. Боевой режим — в настольном приложении или INGEST_MODE=olx в .env."
                    : "Подключение к ядру…"}
          </p>
          {apiState === "online" && ingestNote && <p className="sysplate__note sysplate__note--warn">{ingestNote}</p>}
        </div>

        <Link to="/" className="sidebar__back">
          <ArrowLeft size={13} aria-hidden="true" /> НА ГЛАВНУЮ
        </Link>
      </aside>}

      <div className="console-main">
        <header className="topbar">
          <div className="topbar__title">
            <span className="kicker-row">
              <span className="mono-label topbar__index">{meta.index}</span>
              <VersionBadge size="sm" />
            </span>
            <h1>{mini && key === "settings" ? "Уведомления" : meta.title}</h1>
            <p className="topbar__sub">{meta.sub}</p>
          </div>
          <div className="topbar__status">
            {!mini && <button
              type="button"
              className="topbar__statusbtn"
              onClick={() => setStatusOpen(true)}
              aria-label={`Статус работы: ${headerChip.text}${updateBadge ? ", есть новое обновление" : ""}`}
              title="Статус работы: диагностика, обновления и состояние эфира"
            >
              <Led tone={headerChip.tone} pulse={headerChip.pulse} />
              <span className="topbar__statusbtn-text">
                <span className="topbar__statusbtn-label">СТАТУС РАБОТЫ</span>
                <span className="topbar__statusbtn-live">{headerChip.text}</span>
              </span>
              {updateBadge && (
                <span className="topbar__update-badge" aria-hidden="true">
                  новое обновление
                </span>
              )}
            </button>}
            <ThemeToggle className="topbar__theme" />
            {!mini && <button
              type="button"
              className="topbar__help"
              onClick={() => setTourOpen(true)}
              aria-label="Открыть обучение по работе с пультом"
              title="Мини-обучение: как пользоваться пультом"
            >
              <CircleHelp size={15} aria-hidden="true" />
              <span>ОБУЧЕНИЕ</span>
            </button>}
            <div className="topbar__chip topbar__chip--clock">
              <span>{formatClock(now)}</span>
              <small>{formatDate(now)}</small>
            </div>
          </div>
        </header>

        <main className="console-content">
          <Outlet context={{
            telegram,
            stats: statsPoll,
            watchlists: watchlistsPoll,
            coverage: coveragePoll,
            openOnboarding: mini ? undefined : () => setTourOpen(true),
            openStatus: mini ? undefined : () => setStatusOpen(true)
          } satisfies ConsoleOutletContext} />
        </main>

        <footer className="console-foot mono-label">
          <span>
            SWEEP (24) · SWEEP-24 · {BUILD_CHANNEL_LABEL} · {APP_VERSION} <VersionBadge size="sm" />
          </span>
          <span>
            ИСТОЧНИК:{" "}
            {ingestMode === "olx"
              ? "ЛЕНТА OLX.KZ (JSON API)"
              : ingestMode === "demo"
                ? "СИНТЕТИЧЕСКИЙ DEMO-ПОТОК"
                : "ПОДКЛЮЧЕНИЕ…"}
          </span>
          <span>НЕ ЯВЛЯЕТСЯ ОФИЦИАЛЬНЫМ ПРОДУКТОМ OLX.KZ</span>
        </footer>
      </div>

      {!mini && <Onboarding open={tourOpen} ingestMode={ingestMode} onClose={() => setTourOpen(false)} />}
      {!mini && <StatusModal open={statusOpen} onClose={() => setStatusOpen(false)} desktop={desktop} />}
    </div>
  );
}
