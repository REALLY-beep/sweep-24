import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Info,
  Power,
  RefreshCw,
  TriangleAlert,
  X
} from "lucide-react";
import type {
  DesktopUpdateState,
  DiagnosticCheckDTO,
  DiagnosticsDTO,
  WebUpdateStatusDTO
} from "../../shared/types";
import { api } from "../lib/api";
import { APP_VERSION, REPO_URL } from "../lib/build";
import { cx, formatDateTime, formatTimeSec } from "../lib/format";
import type { useDesktopUpdater } from "../lib/useDesktopUpdater";
import { VersionBadge } from "./VersionBadge";
import { Led, Screw } from "./ui";

type DesktopUpdater = ReturnType<typeof useDesktopUpdater>;
const RELEASES_PAGE = `${REPO_URL}/releases`;

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 МБ";
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} ГБ`;
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} МБ`;
}

function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 60) return `${Math.round(sec)} с`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} ч ${min % 60} мин`;
  return `${Math.floor(h / 24)} д ${h % 24} ч`;
}

const DIAG_STATUS: Record<DiagnosticCheckDTO["status"], { label: string; tone: "ink" | "red" | "dim"; square: boolean; pulse: boolean }> = {
  ok: { label: "ОК", tone: "ink", square: false, pulse: false },
  warn: { label: "ЗАМЕЧАНИЕ", tone: "red", square: true, pulse: false },
  error: { label: "ОШИБКА", tone: "red", square: false, pulse: true },
  info: { label: "ИНФО", tone: "dim", square: true, pulse: false }
};

const DIAG_SUMMARY: Record<DiagnosticsDTO["status"], { label: string; tone: "ink" | "red"; square: boolean; pulse: boolean }> = {
  ok: { label: "ВСЁ РАБОТАЕТ", tone: "ink", square: false, pulse: true },
  warn: { label: "ЕСТЬ ЗАМЕЧАНИЯ", tone: "red", square: true, pulse: false },
  error: { label: "ЕСТЬ ПРОБЛЕМЫ", tone: "red", square: false, pulse: true }
};

const PHASE_BUSY: DesktopUpdateState["phase"][] = ["checking", "downloading", "verifying", "preparing", "applying"];

function requestErrorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function StatusModal({
  open,
  onClose,
  desktop
}: {
  open: boolean;
  onClose: () => void;
  desktop: DesktopUpdater;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  // ── Диагностика ──
  const [diag, setDiag] = useState<DiagnosticsDTO | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const diagSeq = useRef(0);
  const [copied, setCopied] = useState<"idle" | "ok" | "err">("idle");
  const [logsNote, setLogsNote] = useState<string | null>(null);

  // ── Веб-версия: информация об обновлениях ──
  const [webUpdate, setWebUpdate] = useState<WebUpdateStatusDTO | null>(null);
  const [webError, setWebError] = useState<string | null>(null);
  const [webLoading, setWebLoading] = useState(false);
  const webSeq = useRef(0);

  const loadDiagnostics = useCallback(async () => {
    const my = ++diagSeq.current;
    setDiagLoading(true);
    setDiagError(null);
    try {
      const res = await api.diagnostics();
      if (my === diagSeq.current) setDiag(res);
    } catch (err) {
      if (my === diagSeq.current) {
        setDiagError(requestErrorText(err, "Не удалось выполнить диагностику."));
      }
    } finally {
      if (my === diagSeq.current) setDiagLoading(false);
    }
  }, []);

  const loadWebUpdate = useCallback(async (refresh: boolean) => {
    const my = ++webSeq.current;
    setWebLoading(true);
    setWebError(null);
    try {
      const res = await api.updates(refresh);
      if (my === webSeq.current) setWebUpdate(res);
    } catch (err) {
      if (my === webSeq.current) setWebError(requestErrorText(err, "Не удалось проверить обновления."));
    } finally {
      if (my === webSeq.current) setWebLoading(false);
    }
  }, []);

  const bridge = desktop.bridge;

  // Открытие: свежая локальная диагностика и (для веба) кэшированная проверка релиза.
  useEffect(() => {
    if (!open) return;
    setCopied("idle");
    setLogsNote(null);
    void loadDiagnostics();
    if (!bridge) void loadWebUpdate(false);
  }, [open, bridge, loadDiagnostics, loadWebUpdate]);

  // Фокус, прокрутка и возврат фокуса при закрытии — как в обучении.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTimer = window.setTimeout(() => panelRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      previous?.focus?.();
    };
  }, [open]);

  useEffect(
    () => () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  if (!open) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "Tab") {
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const copyReport = async () => {
    const text =
      diag?.report ??
      (diagError ? `SWEEP (24) — статус работы\nДиагностика недоступна: ${diagError}` : "SWEEP (24) — статус работы\nДиагностика ещё выполняется.");
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "true");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand("copy");
        document.body.removeChild(area);
      } catch {
        ok = false;
      }
    }
    setCopied(ok ? "ok" : "err");
    if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied("idle"), 2600);
  };

  const openLogs = async () => {
    if (!bridge?.openLogs) return;
    setLogsNote(null);
    try {
      const res = await bridge.openLogs();
      if (!res.ok) setLogsNote(res.error || "Не удалось открыть папку логов.");
    } catch {
      setLogsNote("Не удалось открыть папку логов.");
    }
  };

  const summary = diag ? DIAG_SUMMARY[diag.status] : null;
  const st = desktop.state;
  const desktopBusy = Boolean(st && PHASE_BUSY.includes(st.phase));
  const currentVersion = st?.currentVersion ?? APP_VERSION;

  /* ─────────── Блок обновлений: настольное приложение ─────────── */

  const renderLastResult = (state: DesktopUpdateState) => {
    const last = state.lastResult;
    if (!last) return null;
    const when = last.at > 0 ? ` · ${formatDateTime(last.at)}` : "";
    if (last.status === "success") {
      return (
        <p className="status__last status__last--ok">
          <Check size={13} aria-hidden="true" /> Предыдущее обновление {last.fromVersion} → {last.toVersion} установлено{when}.
          {last.backupKept ? " Резервная копия папки сохранена рядом с программой." : ""}
        </p>
      );
    }
    return (
      <div className="notice notice--err status__notice" role="status">
        <TriangleAlert size={15} aria-hidden="true" />
        <span>
          {last.message || `Обновление ${last.fromVersion} → ${last.toVersion} не установлено.`}
          {when}
        </span>
      </div>
    );
  };

  const renderDesktopPhase = (state: DesktopUpdateState) => {
    switch (state.phase) {
      case "checking":
        return (
          <p className="status__line" role="status">
            <span className="spinner" aria-hidden="true" /> Проверяем обновления на GitHub…
          </p>
        );
      case "idle":
        return (
          <p className="status__lead">
            {state.supported
              ? "Нажмите «Проверить обновления», чтобы узнать, есть ли новая версия."
              : "Автоматическая установка в этой сборке недоступна — проверьте релизы на GitHub."}
          </p>
        );
      case "up-to-date":
        return (
          <div className="status__result status__result--ok" role="status">
            <Check size={18} aria-hidden="true" />
            <div>
              <b>У вас последняя версия</b>
              <p>
                {state.message || `Версия ${currentVersion} — актуальна.`}
                {state.checkedAt ? ` Проверено в ${formatTimeSec(state.checkedAt)}.` : ""}
              </p>
            </div>
          </div>
        );
      case "available":
        return (
          <>
            <div className="status__result status__result--info" role="status">
              <Download size={18} aria-hidden="true" />
              <div>
                <b>Доступна версия {state.latestVersion}</b>
                <p>
                  {state.supported
                    ? "Новую версию можно скачать и установить прямо из пульта: приложение проверит контрольную сумму и сохранит все ваши данные."
                    : "Скачайте новую версию вручную с GitHub и распакуйте её в удобную папку."}
                </p>
              </div>
            </div>
            {state.releaseUrl && (
              <a className="status__link" href={state.releaseUrl} target="_blank" rel="noreferrer">
                Что нового в {state.latestVersion} на GitHub <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
            {state.releaseNotes && (
              <div className="status__notes" tabIndex={0} aria-label="Список изменений">
                {state.releaseNotes}
              </div>
            )}
            {state.supported && state.canDownload ? (
              <div className="status__actions">
                <button type="button" className="btn btn--primary btn--sm" onClick={desktop.actions.download}>
                  <Download size={13} aria-hidden="true" /> Скачать и подготовить
                </button>
              </div>
            ) : (
              <p className="status__hint">
                {state.message || "В релизе нет проверенного ZIP-архива для автообновления — скачайте вручную с GitHub."}
              </p>
            )}
            {state.supported && state.canDownload && (
              <p className="status__hint">
                Размер архива: {formatMb(state.totalBytes)}. Загрузка идёт с GitHub; установка начнётся только после вашего подтверждения.
              </p>
            )}
          </>
        );
      case "downloading": {
        const pct = state.percent ?? 0;
        return (
          <div className="status__download" role="status">
            <div className="status__progress-head">
              <span className="mono-label">{state.message || `Скачиваем обновление ${state.latestVersion}…`}</span>
              <span className="mono status__progress-pct">{state.percent != null ? `${pct.toFixed(1)}%` : "…"}</span>
            </div>
            <div
              className="status__progress"
              role="progressbar"
              aria-label="Прогресс загрузки обновления"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pct)}
            >
              <span style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
            </div>
            <p className="status__hint">
              Получено {formatMb(state.receivedBytes)} из {formatMb(state.totalBytes)}. Загрузку можно отменить — приложение продолжит работу как обычно.
            </p>
            {state.canCancel && (
              <div className="status__actions">
                <button type="button" className="btn btn--outline btn--sm" onClick={desktop.actions.cancel}>
                  <X size={13} aria-hidden="true" /> Отменить загрузку
                </button>
              </div>
            )}
          </div>
        );
      }
      case "verifying":
      case "preparing":
        return (
          <>
            <p className="status__line" role="status">
              <span className="spinner" aria-hidden="true" />
              {state.message || (state.phase === "verifying" ? "Проверяем контрольную сумму SHA-256…" : "Распаковываем и готовим обновление…")}
            </p>
            {state.phase === "preparing" && (
              <p className="status__hint">
                Архив распаковывается во временную папку рядом с программой. Ваши данные и текущая версия не изменяются.
              </p>
            )}
            {state.canCancel && (
              <div className="status__actions">
                <button type="button" className="btn btn--outline btn--sm" onClick={desktop.actions.cancel}>
                  <X size={13} aria-hidden="true" /> Отменить
                </button>
              </div>
            )}
          </>
        );
      case "ready":
        return (
          <>
            <div className="status__result status__result--ok" role="status">
              <Check size={18} aria-hidden="true" />
              <div>
                <b>Обновление {state.latestVersion} готово к установке</b>
                <p>
                  Приложение закроется и заменит свою папку на новую версию. Поиски, избранное, база данных и файл .env в{" "}
                  <code>%APPDATA%\SWEEP 24</code> останутся на месте.
                </p>
              </div>
            </div>
            {state.error && (
              <div className="notice notice--err status__notice" role="status">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{state.error}</span>
              </div>
            )}
            <ul className="status__points">
              <li>Перед заменой автоматически создаётся согласованная резервная копия базы данных.</li>
              <li>
                Если новая версия не запустится или не подтвердит работу за отведённое время, прежняя папка и база вернутся на место
                автоматически.
              </li>
              <li>Можно нажать «Позже»: подготовленное обновление сохранится и будет ждать следующего запуска.</li>
            </ul>
            {state.releaseUrl && (
              <a className="status__link" href={state.releaseUrl} target="_blank" rel="noreferrer">
                Что нового в {state.latestVersion} на GitHub <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
            <div className="status__actions">
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={desktop.actions.apply}
                disabled={!state.canApply}
              >
                <Power size={13} aria-hidden="true" /> Перезапустить и обновить
              </button>
              <button type="button" className="btn btn--outline btn--sm" onClick={onClose}>
                Позже
              </button>
            </div>
          </>
        );
      case "applying":
        return (
          <>
            <p className="status__line" role="status">
              <span className="spinner" aria-hidden="true" /> {state.message || "Перезапускаем приложение и устанавливаем обновление…"}
            </p>
            <p className="status__hint">
              Приложение закроется и снова откроется уже в новой версии. Если что-то пойдёт не так, прежняя версия восстановится
              автоматически — ничего нажимать не нужно.
            </p>
          </>
        );
      case "error":
        return (
          <>
            <div className="notice notice--err status__notice" role="alert">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>{state.error || state.message || "Не удалось проверить или подготовить обновление."}</span>
            </div>
            <div className="status__actions">
              {state.canCheck && (
                <button type="button" className="btn btn--outline btn--sm" onClick={desktop.actions.check}>
                  <RefreshCw size={13} aria-hidden="true" /> Повторить проверку
                </button>
              )}
              <a className="btn btn--outline btn--sm" href={state.releaseUrl || RELEASES_PAGE} target="_blank" rel="noreferrer">
                <ExternalLink size={13} aria-hidden="true" /> Открыть релизы на GitHub
              </a>
            </div>
          </>
        );
      default:
        return null;
    }
  };

  /* ─────────── Блок обновлений: веб-версия ─────────── */

  const renderWebUpdates = () => {
    const w = webUpdate;
    return (
      <>
        <div className="status__updhead">
          <div>
            <span className="mono-label">СЕКЦИЯ 02 / ОБНОВЛЕНИЯ</span>
            <h3 className="status__subtitle">Версия и обновления</h3>
          </div>
          <button
            type="button"
            className="btn btn--outline btn--sm"
            onClick={() => void loadWebUpdate(true)}
            disabled={webLoading}
          >
            <RefreshCw size={13} aria-hidden="true" /> {webLoading ? "Проверяем…" : "Проверить обновления"}
          </button>
        </div>
        <div className="status__verline">
          <span className="screen__digits status__ver">{APP_VERSION}</span>
          <span className="mono-label">ТЕКУЩАЯ ВЕРСИЯ · ВЕБ-ПУЛЬТ</span>
          {w?.latestVersion && w.updateAvailable && <span className="status__newver">→ {w.latestVersion}</span>}
        </div>

        {!w && webLoading && (
          <p className="status__line" role="status">
            <span className="spinner" aria-hidden="true" /> Проверяем последний релиз на GitHub…
          </p>
        )}
        {!w && webError && (
          <div className="notice notice--err status__notice" role="alert">
            <TriangleAlert size={15} aria-hidden="true" />
            <span>{webError}</span>
          </div>
        )}
        {w && w.error && (
          <div className="notice notice--err status__notice" role="status">
            <TriangleAlert size={15} aria-hidden="true" />
            <span>{w.error}</span>
          </div>
        )}
        {w && w.latestVersion && w.updateAvailable && (
          <div className="status__result status__result--info" role="status">
            <Download size={18} aria-hidden="true" />
            <div>
              <b>Доступна версия {w.latestVersion}</b>
              <p>На GitHub опубликован новый релиз SWEEP (24).</p>
            </div>
          </div>
        )}
        {w && w.latestVersion && !w.updateAvailable && (
          <div className="status__result status__result--ok" role="status">
            <Check size={18} aria-hidden="true" />
            <div>
              <b>У вас последняя версия</b>
              <p>
                Веб-пульт {w.currentVersion} совпадает с последним релизом на GitHub.
                {w.checkedAt ? ` Проверено в ${formatTimeSec(w.checkedAt)}.` : ""}
              </p>
            </div>
          </div>
        )}
        {w && !w.latestVersion && !w.error && (
          <p className="status__lead">Сведения о релизах GitHub сейчас недоступны.</p>
        )}
        {w?.releaseNotes && w.updateAvailable && (
          <>
            <a className="status__link" href={w.releaseUrl || RELEASES_PAGE} target="_blank" rel="noreferrer">
              Что нового в {w.latestVersion} на GitHub <ExternalLink size={12} aria-hidden="true" />
            </a>
            <div className="status__notes" tabIndex={0} aria-label="Список изменений">
              {w.releaseNotes}
            </div>
          </>
        )}
        <p className="status__hint">
          Веб-версия не заменяет себя сама: чтобы обновить пульт на сервере, скачайте новый релиз с GitHub или обновите исходники
          командой <code>git pull</code> и пересоберите (<code>npm ci &amp;&amp; npm run build</code>). База и поиски в папке данных
          сохраняются.
        </p>
        <div className="status__actions">
          <a className="btn btn--outline btn--sm" href={w?.releaseUrl || RELEASES_PAGE} target="_blank" rel="noreferrer">
            <ExternalLink size={13} aria-hidden="true" /> Релизы на GitHub
          </a>
          {w?.source === "cache" && <span className="status__hint status__hint--inline">Показаны кэшированные сведения</span>}
        </div>
      </>
    );
  };

  /* ─────────── Блок обновлений: настольное приложение ─────────── */

  const renderDesktopUpdates = (state: DesktopUpdateState | null) => {
    if (!state) {
      return (
        <>
          <div className="status__updhead">
            <div>
              <span className="mono-label">СЕКЦИЯ 02 / ОБНОВЛЕНИЯ</span>
              <h3 className="status__subtitle">Версия и обновления</h3>
            </div>
          </div>
          {desktop.ipcError ? (
            <div className="notice notice--err status__notice" role="alert">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>{desktop.ipcError}</span>
            </div>
          ) : (
            <p className="status__line" role="status">
              <span className="spinner" aria-hidden="true" /> Читаем состояние обновлятора…
            </p>
          )}
        </>
      );
    }

    return (
      <>
        <div className="status__updhead">
          <div>
            <span className="mono-label">СЕКЦИЯ 02 / ОБНОВЛЕНИЯ</span>
            <h3 className="status__subtitle">Версия и обновления</h3>
          </div>
          <button
            type="button"
            className="btn btn--outline btn--sm"
            onClick={desktop.actions.check}
            disabled={!state.canCheck || desktopBusy}
          >
            <RefreshCw size={13} aria-hidden="true" /> {state.phase === "checking" ? "Проверяем…" : "Проверить обновления"}
          </button>
        </div>

        <div className="status__verline">
          <span className="screen__digits status__ver">{currentVersion}</span>
          <span className="mono-label">ТЕКУЩАЯ ВЕРСИЯ · НАСТОЛЬНОЕ ПРИЛОЖЕНИЕ WINDOWS</span>
          {state.latestVersion && state.updateAvailable && <span className="status__newver">→ {state.latestVersion}</span>}
        </div>

        {!state.supported && (
          <div className="status__blocked" role="note">
            <Info size={15} aria-hidden="true" />
            <span>{state.blockedReason || "Автоматическое обновление в этой сборке недоступно — скачайте новую версию с GitHub вручную."}</span>
          </div>
        )}
        {renderLastResult(state)}
        {renderDesktopPhase(state)}
        {desktop.ipcError && (
          <p className="status__hint status__hint--err">
            <TriangleAlert size={12} aria-hidden="true" /> {desktop.ipcError}
          </p>
        )}
        {state.phase !== "error" && state.phase !== "available" && (
          <div className="status__actions status__actions--subtle">
            <a className="status__link" href={state.releaseUrl || RELEASES_PAGE} target="_blank" rel="noreferrer">
              Все релизы на GitHub <ExternalLink size={12} aria-hidden="true" />
            </a>
            {state.checkedAt && <span className="status__hint status__hint--inline">Проверено в {formatTimeSec(state.checkedAt)}</span>}
          </div>
        )}
        {state.phase === "up-to-date" && state.updateAvailable && (
          <p className="status__hint">Доступна более новая версия — нажмите «Проверить обновления».</p>
        )}
      </>
    );
  };

  return (
    <div
      className="onboarding status"
      role="presentation"
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="panel onboarding__panel status__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="status-title"
        tabIndex={-1}
      >
        <Screw className="panel__screw panel__screw--tl" />
        <Screw className="panel__screw panel__screw--tr" />
        <Screw className="panel__screw panel__screw--bl" />
        <Screw className="panel__screw panel__screw--br" />

        <header className="onboarding__head status__head">
          <div className="onboarding__heading">
            <span className="kicker-row">
              <span className="mono-label onboarding__kicker">СЕРВИС · САМОДИАГНОСТИКА И ОБНОВЛЕНИЯ</span>
              <VersionBadge size="sm" />
            </span>
            <h2 id="status-title" className="onboarding__title">
              <Info size={22} aria-hidden="true" />
              Статус работы
            </h2>
          </div>
          <button type="button" className="onboarding__close" onClick={onClose} aria-label="Закрыть статус работы" title="Закрыть">
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="status__body">
          {/* ── Секция 01: диагностика ── */}
          <section className="status__section" aria-labelledby="status-diag-title">
            <div className="status__sechead">
              <div>
                <span className="mono-label">СЕКЦИЯ 01 / ДИАГНОСТИКА</span>
                <h3 id="status-diag-title" className="status__subtitle">
                  Что происходит с пультом
                </h3>
              </div>
              <div className="status__secactions">
                <button type="button" className="btn btn--outline btn--sm" onClick={() => void loadDiagnostics()} disabled={diagLoading}>
                  <RefreshCw size={13} aria-hidden="true" /> {diagLoading ? "Проверяем…" : "Проверить снова"}
                </button>
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  onClick={() => void copyReport()}
                  disabled={!diag && !diagError && diagLoading}
                >
                  {copied === "ok" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  {copied === "ok" ? "Отчёт скопирован" : copied === "err" ? "Не удалось скопировать" : "Скопировать отчёт"}
                </button>
              </div>
            </div>

            {diag && summary && (
              <div className={cx("status__banner", `status__banner--${diag.status}`)} role="status">
                <span className="status__banner-label">
                  <Led tone={summary.tone} pulse={summary.pulse} square={summary.square} /> {summary.label}
                </span>
                <p className="status__banner-text">{diag.summary}</p>
                <div className="status__banner-meta mono-label">
                  <span>ПРОВЕРЕНО {formatTimeSec(diag.checkedAt)}</span>
                  <span>ДОСТУП {diag.access.label}</span>
                  <span>КАНАЛ {diag.channel.toUpperCase()}</span>
                  <span>ВЕРСИЯ {diag.version}</span>
                  <span>РЕЖИМ {diag.mode === "olx" ? "OLX.KZ" : "ДЕМО"}</span>
                  <span>АПТАЙМ {formatUptime(diag.uptimeSec)}</span>
                </div>
              </div>
            )}

            {diagError && (
              <div className="notice notice--err status__notice" role="alert">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>Не удалось получить диагностику от ядра пульта: {diagError}</span>
              </div>
            )}

            {!diag && !diagError && diagLoading && (
              <p className="status__line" role="status">
                <span className="spinner" aria-hidden="true" /> Проверяем ядро, базу данных, обход и накопитель…
              </p>
            )}

            {diag && (
              <ul className="status__checks" aria-label="Результаты проверок">
                {diag.checks.map((check) => {
                  const meta = DIAG_STATUS[check.status];
                  return (
                    <li key={check.id} className={cx("status__check", `status__check--${check.status}`)}>
                      <span className="status__checkstate mono-label">
                        <Led tone={meta.tone} pulse={meta.pulse} square={meta.square} /> {meta.label}
                      </span>
                      <div className="status__checkbody">
                        <div className="status__checkhead">
                          <span className="status__checktitle">{check.title}</span>
                          <span className="status__checksummary">{check.summary}</span>
                        </div>
                        {check.detail && <p className="status__checkdetail">{check.detail}</p>}
                        {check.id === "telegram" && <p className="status__checkdetail">
                          В трее мониторинг продолжается. При выключенном ПК локальный бот и мониторинг недоступны.
                        </p>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <p className="status__hint">
              Диагностика выполняется локально: она проверяет ядро, базу SQLite, журнал обходов и место на диске, не отправляя
              дополнительных запросов к OLX.kz.
            </p>
            <div className="status__actions">
              <Link to="/console/coverage" className="btn btn--outline btn--sm" onClick={onClose}>
                Покрытие и журнал обхода
              </Link>
              {bridge?.openLogs && (
                <button type="button" className="btn btn--outline btn--sm" onClick={() => void openLogs()}>
                  <FolderOpen size={13} aria-hidden="true" /> Открыть папку логов
                </button>
              )}
              {logsNote && <span className="status__hint status__hint--err">{logsNote}</span>}
            </div>
          </section>

          {/* ── Секция 02: обновления ── */}
          <section className="status__section status__section--updates" aria-label="Обновления">
            {bridge ? renderDesktopUpdates(st) : renderWebUpdates()}
          </section>
        </div>

        <footer className="onboarding__foot status__foot">
          <span className="mono-label status__footnote">
            {bridge ? "ДАННЫЕ: %APPDATA%\\SWEEP 24 · ОБНОВЛЯЕТСЯ ТОЛЬКО ПАПКА ПРОГРАММЫ" : "ВЕБ-ПУЛЬТ · УСТАНОВКА ОБНОВЛЕНИЙ ВРУЧНУЮ"}
            {diag ? ` · ДОСТУП ${diag.access.label} · КАНАЛ ${diag.channel.toUpperCase()} · ВЕРСИЯ ${diag.version}` : ""}
          </span>
          <button type="button" className="btn btn--outline btn--sm" onClick={onClose}>
            Закрыть
          </button>
        </footer>
      </div>
    </div>
  );
}
