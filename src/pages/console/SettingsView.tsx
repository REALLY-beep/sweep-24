import { useEffect, useRef, useState } from "react";
import { BellRing, Check, Monitor, RefreshCw, Save, TriangleAlert } from "lucide-react";
import { useOutletContext } from "react-router-dom";
import { TelegramConnect } from "../../components/TelegramConnect";
import { DataTransfer } from "../../components/DataTransfer";
import { SubscriptionPanel } from "../../components/SubscriptionPanel";
import { CITIES } from "../../../shared/cities";
import { isTelegramMiniApp } from "../../lib/telegram";
import {
  NOTIFICATION_LIMITS,
  mergeNotificationSettings,
  type NotificationFilter,
  type NotificationMode,
  type NotificationSettings,
  type NotificationSettingsPatch,
  type NotificationStateDTO
} from "../../../shared/notifications";
import { api } from "../../lib/api";
import { cx, formatDateTime, formatTimeSec, timeAgo } from "../../lib/format";
import { usePolling } from "../../lib/usePolling";
import { useNow } from "../../lib/useNow";
import { Led, Screw } from "../../components/ui";
import { getDesktopBridge, type DesktopPreferences } from "../../lib/desktop";
import type { ConsoleOutletContext } from "./ConsoleLayout";

interface FormState {
  enabled: boolean;
  mode: NotificationMode;
  digestMinutes: string;
  filter: NotificationFilter;
  minPrice: string;
  maxPrice: string;
  minDiscountPct: string;
  city: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
}

function toForm(settings: NotificationSettings): FormState {
  return {
    enabled: settings.enabled,
    mode: settings.mode,
    digestMinutes: String(settings.digestMinutes),
    filter: settings.filter,
    minPrice: settings.minPrice == null ? "" : String(settings.minPrice),
    maxPrice: settings.maxPrice == null ? "" : String(settings.maxPrice),
    minDiscountPct: settings.minDiscountPct == null ? "" : String(settings.minDiscountPct),
    city: settings.city ?? "",
    quietEnabled: settings.quietHours.enabled,
    quietStart: settings.quietHours.start,
    quietEnd: settings.quietHours.end
  };
}

/** Строка числа из поля ввода: пустая строка — null, мусор — NaN (его отклонит валидатор). */
function parseNumericField(raw: string): number | null {
  const trimmed = raw.trim().replace(",", ".");
  if (trimmed === "") return null;
  return Number(trimmed);
}

/** Убирает служебную обёртку Electron «Error invoking remote method …» из текста ошибки IPC. */
function ipcErrorMessage(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const message = err.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "").trim();
  return message || fallback;
}

function Toggle({
  checked,
  onChange,
  label,
  onText = "ВКЛ",
  offText = "ВЫКЛ",
  disabled = false,
  ariaLabel
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  onText?: string;
  offText?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel ?? label}
      disabled={disabled}
      className={cx("switch", checked && "is-on")}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__track">
        <span className="switch__knob" />
      </span>
      <span className="switch__text">{checked ? onText : offText}</span>
    </button>
  );
}

export function SettingsView() {
  const now = useNow(1000);
  const notifications = usePolling(api.notifications, 5000, []);
  const data = notifications.data;
  const settings = data?.settings ?? null;
  const status = data?.status ?? null;

  const fastMode = usePolling(api.fastMode, 5000, []);
  const fastEnabled = fastMode.data?.enabled ?? false;
  const sync = usePolling(api.syncStatus, 12000, []);
  const [fastBusy, setFastBusy] = useState(false);
  const [fastNote, setFastNote] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const toggleFastMode = async (next: boolean) => {
    if (fastBusy || !fastMode.data) return;
    setFastBusy(true);
    setFastNote(null);
    try {
      const saved = await api.updateFastMode(next);
      fastMode.setData(saved);
      setFastNote({
        type: "ok",
        text: saved.enabled
          ? "Fast-режим включён: в боевом режиме OLX.kz лента опрашивается каждые 12 с, текстовые поиски — коротким проходом каждые 15 с и полным обходом раз в 10 мин; очередь уведомлений проверяется каждые 2 с в любом режиме, включая демо."
          : "Fast-режим выключен: обычные интервалы опроса OLX и отправки уведомлений."
      });
    } catch (err) {
      setFastNote({ type: "err", text: err instanceof Error ? err.message : "Не удалось переключить fast-режим" });
    } finally {
      setFastBusy(false);
    }
  };

  const [form, setForm] = useState<FormState | null>(() => (settings ? toForm(settings) : null));
  const [dirty, setDirty] = useState(false);
  const lastSyncedRef = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const mini = isTelegramMiniApp();
  const { telegram, stats, watchlists, coverage } = useOutletContext<ConsoleOutletContext>();
  const connection = telegram.data;
  const demo = stats.data?.ingestMode === "demo";
  useEffect(() => {
    notifications.refresh();
  }, [connection?.linked, notifications.refresh]);

  // Подтягиваем настройки с сервера, пока пользователь не начал их править.
  useEffect(() => {
    if (!settings) return;
    const json = JSON.stringify(settings);
    if (!dirty && lastSyncedRef.current !== json) {
      lastSyncedRef.current = json;
      setForm(toForm(settings));
    }
  }, [settings, dirty]);

  const patchForm = (patch: Partial<FormState>) => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
    setDirty(true);
    if (saveNote) setSaveNote(null);
  };

  const save = async () => {
    if (!form || !settings || !data) return;
    const rawPatch = {
      enabled: form.enabled,
      mode: form.mode,
      digestMinutes: parseNumericField(form.digestMinutes),
      filter: form.filter,
      minPrice: parseNumericField(form.minPrice),
      maxPrice: parseNumericField(form.maxPrice),
      minDiscountPct: parseNumericField(form.minDiscountPct),
      city: form.city === "" ? null : form.city,
      quietHours: {
        enabled: form.quietEnabled,
        start: form.quietStart.trim(),
        end: form.quietEnd.trim()
      }
    };
    const checked = mergeNotificationSettings(settings, rawPatch);
    if (!checked.ok) {
      setSaveNote({ type: "err", text: checked.error });
      return;
    }
    setSaving(true);
    setSaveNote(null);
    try {
      const saved: NotificationStateDTO = await api.updateNotificationSettings(rawPatch as NotificationSettingsPatch);
      notifications.setData(saved);
      lastSyncedRef.current = JSON.stringify(saved.settings);
      setForm(toForm(saved.settings));
      setDirty(false);
      setSaveNote({ type: "ok", text: "Настройки уведомлений сохранены." });
    } catch (err) {
      setSaveNote({ type: "err", text: err instanceof Error ? err.message : "Не удалось сохранить настройки" });
    } finally {
      setSaving(false);
    }
  };

  const resetForm = () => {
    if (!settings) return;
    lastSyncedRef.current = JSON.stringify(settings);
    setForm(toForm(settings));
    setDirty(false);
    setSaveNote(null);
  };

  /* ─────────── Настольные настройки: фон и автозапуск ─────────── */

  const bridge = getDesktopBridge();
  const prefsApi = bridge?.preferences;
  const [prefs, setPrefs] = useState<DesktopPreferences | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [prefsNote, setPrefsNote] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [prefsBusy, setPrefsBusy] = useState(false);

  useEffect(() => {
    if (!prefsApi) return;
    let cancelled = false;
    prefsApi
      .get()
      .then((next) => {
        if (!cancelled) setPrefs(next);
      })
      .catch((err) => {
        if (!cancelled) {
          setPrefsError(ipcErrorMessage(err, "Не удалось прочитать настройки приложения"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [prefsApi]);

  const updatePrefs = async (patch: Partial<Pick<DesktopPreferences, "background" | "autostart">>) => {
    if (!prefsApi) return;
    setPrefsBusy(true);
    setPrefsNote(null);
    try {
      const next = await prefsApi.update(patch);
      setPrefs(next);
      if ("background" in patch) {
        setPrefsNote({
          type: "ok",
          text: next.background
            ? "Фоновый режим включён: кнопки «×» и «—» прячут окно в трей, а пульт продолжает опрос OLX, поиски и уведомления."
            : "Фоновый режим выключен: «×» завершает приложение, «—» сворачивает окно на панель задач."
        });
      } else if ("autostart" in patch) {
        setPrefsNote({
          type: "ok",
          text: next.autostart
            ? `Автозапуск включён: при входе в систему пульт стартует автоматически${
                next.background ? " скрытно в трей." : " с открытым окном."
              }`
            : "Автозапуск выключен."
        });
      }
    } catch (err) {
      setPrefsNote({ type: "err", text: ipcErrorMessage(err, "Не удалось изменить настройку") });
    } finally {
      setPrefsBusy(false);
    }
  };

  const syncLinked = Boolean(sync.data?.linked);
  // Локальный Telegram на ПК не настроен, но пульт привязан к серверу синхронизации:
  // уведомления отправляет сервер (телефон), а старая локальная очередь не используется.
  const serverChannel = Boolean(connection && !connection.configured && syncLinked);
  const activeChannel = Boolean(connection?.configured && connection.linked && status?.enabled);
  const channelLabel = !status || !connection
    ? "—"
    : !connection.configured
      ? serverChannel
        ? "Уведомления через сервер"
        : "Telegram не настроен"
      : !connection.linked
        ? "Ожидает входа"
      : !status.enabled
        ? "Уведомления выключены"
        : status.quietNow
          ? "Тихие часы — очередь ждёт"
          : "Канал активен";
  const channelTone: "ink" | "red" | "dim" = serverChannel
    ? "ink"
    : activeChannel
      ? (status && status.failed24h > 0 ? "red" : "ink")
      : "dim";

  const fastPanel = (
    <section className="panel setpanel" aria-labelledby="set-fast-title">
      <Screw className="panel__screw panel__screw--tl" />
      <Screw className="panel__screw panel__screw--tr" />
      <Screw className="panel__screw panel__screw--bl" />
      <Screw className="panel__screw panel__screw--br" />
      <div className="panel__head">
        <div>
          <span className="mono-label">СЕКЦИЯ 04.4 / СКОРОСТЬ</span>
          <h2 id="set-fast-title" className="panel__title">
            Fast-режим
          </h2>
        </div>
        <Toggle
          checked={fastEnabled}
          onChange={(next) => void toggleFastMode(next)}
          label="Fast-режим"
          onText="БЫСТРО"
          offText="ОБЫЧНО"
          disabled={fastBusy || !fastMode.data}
          ariaLabel="Включить или выключить fast-режим"
        />
      </div>
      <p className="setfield__hint">
        Ускоряет обнаружение и отправку. В боевом режиме OLX.kz телефонная лента опрашивается каждые 12 с вместо 25 с
        (телефоны), текстовые поиски — первая страница каждые 15 с плюс полный глубокий обход раз в 10 мин (обычно один
        проход раз в 5 мин). Очередь Telegram в любом режиме, включая демо, проверяется каждые 2 с вместо 30 с; в демо
        интервалы ленты и текстовых поисков не меняются. Пауза Retry-After, бэкофф при 403/429 и дедупликация
        сохраняются. Настройка общая для пульта и переключается на лету.
      </p>
      {fastMode.error && (
        <p className="setfield__hint" role="alert">
          Не удалось получить состояние fast-режима: {fastMode.error}
        </p>
      )}
      {fastNote && (
        <div className={cx("notice", fastNote.type === "ok" ? "notice--ok" : "notice--err")} role="status">
          {fastNote.type === "ok" ? <Check size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
          <span>{fastNote.text}</span>
        </div>
      )}
    </section>
  );

  const transferPanel = (
    <section className="panel setpanel setpanel--transfer" aria-labelledby="set-transfer-title">
      <Screw className="panel__screw panel__screw--tl" />
      <Screw className="panel__screw panel__screw--tr" />
      <Screw className="panel__screw panel__screw--bl" />
      <Screw className="panel__screw panel__screw--br" />
      <div className="panel__head">
        <div>
          <span className="mono-label">СЕКЦИЯ 04.5 / ПЕРЕНОС ДАННЫХ</span>
          <h2 id="set-transfer-title" className="panel__title">
            Перенос данных
          </h2>
        </div>
      </div>
      <DataTransfer
        dirty={dirty || saving}
        onImported={() => {
          setSaveNote(null);
          notifications.refresh();
          watchlists.refresh();
          stats.refresh();
          coverage.refresh();
        }}
      />
    </section>
  );

  return (
    <div className="settings">
      <SubscriptionPanel />

      {notifications.error && notifications.data && (
        <div className="notice notice--err feed__stale" role="status">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>
            Настройки уведомлений не обновляются — показаны данные
            {notifications.lastSuccessAt ? ` ${timeAgo(notifications.lastSuccessAt, now)}` : ""}. {notifications.error}
          </span>
          <button type="button" className="btn btn--sm btn--ink" onClick={notifications.refresh}>
            <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
          </button>
        </div>
      )}

      {notifications.loading && !data && (
        <div className="statebox">
          <span className="spinner" aria-hidden="true" />
          <p className="mono-label">ЗАГРУЗКА НАСТРОЕК…</p>
        </div>
      )}

      {notifications.error && !data && (
        <div className="statebox">
          <BellRing size={54} aria-hidden="true" />
          <h3>API НЕ ОТВЕЧАЕТ</h3>
          <p>{notifications.error}</p>
          <button type="button" className="btn btn--sm btn--ink" onClick={notifications.refresh}>
            ПОВТОРИТЬ
          </button>
        </div>
      )}

      <div className="settings__grid">
        <div className="settings__col">
          {/* ── Состояние канала ── */}
          {(connection || telegram.error) && (
            <section className="panel setpanel" aria-labelledby="set-channel-title">
              <Screw className="panel__screw panel__screw--tl" />
              <Screw className="panel__screw panel__screw--tr" />
              <Screw className="panel__screw panel__screw--bl" />
              <Screw className="panel__screw panel__screw--br" />
              <div className="panel__head">
                <div>
                  <span className="mono-label">СЕКЦИЯ 04.1 / КАНАЛ УВЕДОМЛЕНИЙ</span>
                  <h2 id="set-channel-title" className="panel__title">
                    Telegram и очередь
                  </h2>
                </div>
                <span className="mono-label">
                  ОБНОВЛЕНО {notifications.lastSuccessAt ? formatTimeSec(notifications.lastSuccessAt) : "—"}
                </span>
              </div>

              <div className="setstatus" role="status">
                <Led tone={channelTone} pulse={activeChannel && !status?.quietNow} />
                <span className="setstatus__text">{channelLabel}</span>
                {connection?.configured && status?.lastError && (
                  <span className="setstatus__err">Последняя ошибка: {status.lastError}</span>
                )}
              </div>

              {demo && status && !status.configured && (
                <p className="setfield__hint">В демо-режиме отправка сообщений в Telegram по умолчанию отключена.</p>
              )}
              {connection?.configured && connection.linked && status?.configured && settings && !settings.enabled && (
                <p className="setfield__hint">Бот подключён. Чтобы получать объявления, включите «Внешние уведомления» в разделе «Когда и как присылать» и сохраните изменения.</p>
              )}
              {telegram.error && <p role="alert" className="setfield__hint">{telegram.error}</p>}
              {!mini && connection && <TelegramConnect status={connection} refresh={telegram.refresh} />}
              {status && settings && (
                <dl className="sourcelist setlist">
                  <div>
                    <dt>Режим</dt>
                    <dd>
                      {settings.mode === "digest"
                        ? `Дайджест раз в ${settings.digestMinutes} мин`
                        : "Мгновенная отправка"}
                      {!settings.enabled && " · выключено"}
                    </dd>
                  </div>
                  {!serverChannel && (
                    <>
                      <div>
                        <dt>Очередь</dt>
                        <dd>
                          {status.pending} ждёт · {status.sent24h} отправлено за 24 ч · {status.failed24h} с ошибкой
                        </dd>
                      </div>
                      <div>
                        <dt>Последняя отправка</dt>
                        <dd>{status.lastSentAt ? formatDateTime(status.lastSentAt) : "ещё не было"}</dd>
                      </div>
                      <div>
                        <dt>Следующая попытка</dt>
                        <dd>
                          {status.pending === 0
                            ? "—"
                            : status.nextAttemptAt != null
                              ? formatDateTime(status.nextAttemptAt)
                              : "—"}
                        </dd>
                      </div>
                    </>
                  )}
                </dl>
              )}
              {serverChannel && (
                <p className="setfield__hint">
                  Локальная очередь на этом ПК не используется: Telegram-уведомления отправляет подключённый сервер
                  синхронизации. Правила ниже общие и синхронизируются с ним.
                </p>
              )}
            </section>
          )}

          {/* ── Настольное приложение: фон и автозапуск ── */}
          {data && status && form && settings && !mini && <section className="panel setpanel setpanel--desktop" aria-labelledby="set-desktop-title">
            <Screw className="panel__screw panel__screw--tl" />
            <Screw className="panel__screw panel__screw--tr" />
            <Screw className="panel__screw panel__screw--bl" />
            <Screw className="panel__screw panel__screw--br" />
            <div className="panel__head">
              <div>
                <span className="mono-label">СЕКЦИЯ 04.3 / НАСТОЛЬНОЕ ПРИЛОЖЕНИЕ</span>
                <h2 id="set-desktop-title" className="panel__title">
                  Фоновая работа и автозапуск
                </h2>
              </div>
              {bridge && prefsApi && prefs ? (
                <span className={cx("setdesktop-badge mono-label", prefs.background && "is-on")}>
                  <Led tone={prefs.background ? "ink" : "dim"} />
                  {prefs.background ? "ФОН ВКЛЮЧЁН" : "ФОН ВЫКЛЮЧЕН"}
                </span>
              ) : (
                <Monitor size={18} aria-hidden="true" />
              )}
            </div>

            {!bridge && (
              <div className="setdesktop-note">
                <p>
                  Фоновая работа в трее и автозапуск доступны в настольном приложении для Windows: там фоновый режим
                  включён по умолчанию, а «×» и «—» прячут окно в трей. Веб-версия на сервере работает круглосуточно и
                  без окна — эти настройки ей не нужны.
                </p>
              </div>
            )}

            {bridge && !prefsApi && (
              <div className="setdesktop-note">
                <p>
                  В этой версии настольного приложения ещё нет настроек фона. Обновите приложение до 0.7.1 или новее
                  через «Статус работы» → «Проверить обновления».
                </p>
              </div>
            )}

            {bridge && prefsApi && prefsError && (
              <div className="notice notice--err" role="alert">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{prefsError}</span>
              </div>
            )}

            {bridge && prefsApi && !prefs && !prefsError && (
              <p className="setdesktop-loading mono-label" role="status">
                <span className="spinner" aria-hidden="true" /> ЧИТАЕМ НАСТРОЙКИ ПРИЛОЖЕНИЯ…
              </p>
            )}

            {bridge && prefsApi && prefs && (
              <>
                <div className="setdesktop-state" role="status">
                  <span className="setdesktop-state__item">
                    <Led tone={prefs.background ? "ink" : "dim"} />
                    <span>
                      Фоновый режим: <b>{prefs.background ? "включён" : "выключен"}</b>
                      {prefs.background
                        ? " — «×» и «—» прячут окно в трей"
                        : " — «×» завершает приложение"}
                    </span>
                  </span>
                  <span className="setdesktop-state__item">
                    <Led tone={prefs.autostart ? "ink" : "dim"} />
                    <span>
                      Автозапуск: <b>{prefs.autostart ? "включён" : "выключен"}</b>
                      {prefs.autostart && prefs.background ? " — старт скрытно в трей" : ""}
                    </span>
                  </span>
                </div>
                <div className="setprefs">
                  <div className="setpref">
                    <div>
                      <span className="setpref__title">Оставаться в трее после закрытия и сворачивания</span>
                      <p className="setfield__hint">
                        Включено по умолчанию. Кнопки «×» и «—» прячут окно в системный трей: опрос OLX.kz, поиски и
                        уведомления продолжают работать. При первом скрытии пульт один раз покажет подсказку. Значок в
                        трее открывает окно обратно, пункт «Выход» полностью завершает приложение.
                      </p>
                    </div>
                    <Toggle
                      checked={prefs.background}
                      onChange={(next) => void updatePrefs({ background: next })}
                      label="Фоновый режим"
                      onText="В ТРЕЕ"
                      offText="ВЫКЛ"
                      disabled={prefsBusy}
                      ariaLabel="Оставаться в трее после закрытия окна"
                    />
                  </div>

                  <div className="setpref">
                    <div>
                      <span className="setpref__title">Запускать при входе в систему</span>
                      <p className="setfield__hint">
                        {!prefs.autostartSupported
                          ? "Автозапуск доступен только в собранной настольной версии приложения."
                          : prefs.background
                            ? "При входе в систему пульт запустится свёрнутым в трей и сразу начнёт следить за лентой."
                            : "При входе в систему пульт запустится как обычно — с открытым окном. Включите фоновый режим, чтобы стартовать скрытно в трей."}
                      </p>
                    </div>
                    <Toggle
                      checked={prefs.autostart}
                      onChange={(next) => void updatePrefs({ autostart: next })}
                      label="Автозапуск"
                      onText="ВКЛ"
                      offText="ВЫКЛ"
                      disabled={prefsBusy || !prefs.autostartSupported}
                      ariaLabel="Запускать приложение при входе в систему"
                    />
                  </div>
                </div>
                {prefs.background && !prefs.trayAvailable && (
                  <div className="notice notice--err" role="alert">
                    <TriangleAlert size={15} aria-hidden="true" />
                    <span>
                      Значок в системном трее сейчас недоступен, поэтому закрытие окна завершит приложение. Перезапустите
                      пульт и попробуйте включить фоновый режим снова.
                    </span>
                  </div>
                )}
                {prefsNote && (
                  <div className={cx("notice", prefsNote.type === "ok" ? "notice--ok" : "notice--err")} role="status">
                    {prefsNote.type === "ok" ? <Check size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
                    <span>{prefsNote.text}</span>
                  </div>
                )}
              </>
            )}
          </section>}
        </div>

        <div className="settings__col">
          {/* ── Правила уведомлений ── */}
          {data && status && form && settings && (
            <section className="panel setpanel" aria-labelledby="set-rules-title">
              <div className="panel__head">
                <div>
                  <span className="mono-label">СЕКЦИЯ 04.2 / ПРАВИЛА УВЕДОМЛЕНИЙ</span>
                  <h2 id="set-rules-title" className="panel__title">
                    Когда и как присылать
                  </h2>
                </div>
                <Toggle
                  checked={form.enabled}
                  onChange={(next) => patchForm({ enabled: next })}
                  label="Внешние уведомления"
                  onText="ВКЛЮЧЕНЫ"
                  offText="ВЫКЛЮЧЕНЫ"
                  ariaLabel="Включить или выключить внешние уведомления"
                />
              </div>

              <div className="setfields">
                <div className="setfield">
                  <span className="mono-label">РЕЖИМ ДОСТАВКИ</span>
                  <div className="setseg" role="group" aria-label="Режим доставки уведомлений">
                    <button
                      type="button"
                      className={cx("setseg__btn", form.mode === "instant" && "is-active")}
                      aria-pressed={form.mode === "instant"}
                      onClick={() => patchForm({ mode: "instant" })}
                    >
                      СРАЗУ
                    </button>
                    <button
                      type="button"
                      className={cx("setseg__btn", form.mode === "digest" && "is-active")}
                      aria-pressed={form.mode === "digest"}
                      onClick={() => patchForm({ mode: "digest" })}
                    >
                      ДАЙДЖЕСТ
                    </button>
                  </div>
                  <p className="setfield__hint">
                    {form.mode === "digest"
                      ? `Сигналы копятся в очереди и приходят одним сообщением раз в ${form.digestMinutes || "…"} мин (до ${NOTIFICATION_LIMITS.maxDigestItems} сигналов за раз).`
                      : "Каждое совпадение с поиском уходит отдельным сообщением, высокоприоритетные — первыми."}
                  </p>
                </div>

                <div className="setfield">
                  <span className="mono-label">КАКИЕ УВЕДОМЛЕНИЯ ПРИСЫЛАТЬ</span>
                  <div className="setseg" role="group" aria-label="Какие уведомления присылать">
                    <button
                      type="button"
                      className={cx("setseg__btn", form.filter === "all" && "is-active")}
                      aria-pressed={form.filter === "all"}
                      onClick={() => patchForm({ filter: "all" })}
                    >
                      ВСЕ
                    </button>
                    <button
                      type="button"
                      className={cx("setseg__btn", form.filter === "deals" && "is-active")}
                      aria-pressed={form.filter === "deals"}
                      onClick={() => patchForm({ filter: "deals" })}
                    >
                      ТОЛЬКО ВЫГОДНЫЕ
                    </button>
                  </div>
                  <p className="setfield__hint">
                    «Все» — любые новые совпадения с поисками. «Только выгодные» — лоты с вердиктом «выгодный» и предупреждения «проверь».
                  </p>
                </div>

                <div className="setfield">
                  <label className="mono-label" htmlFor="set-city">ГОРОД ДЛЯ УВЕДОМЛЕНИЙ</label>
                  <select
                    id="set-city"
                    className="input input--sm"
                    value={form.city}
                    onChange={(e) => patchForm({ city: e.target.value })}
                  >
                    <option value="">Все города</option>
                    {CITIES.map((city) => (
                      <option key={city.slug} value={city.name}>{city.name}</option>
                    ))}
                  </select>
                  <p className="setfield__hint">
                    Внешние уведомления в Telegram приходят только по выбранному городу. «Все города» — без ограничения; сигналы в пульте и поиски не меняются.
                  </p>
                </div>

                <div className="setrow">
                  <label className="setfield setfield--grow" htmlFor="set-digest">
                    <span className="mono-label">ИНТЕРВАЛ ДАЙДЖЕСТА, МИН</span>
                    <input
                      id="set-digest"
                      className="input input--sm mono"
                      type="number"
                      inputMode="numeric"
                      min={NOTIFICATION_LIMITS.digestMinutesMin}
                      max={NOTIFICATION_LIMITS.digestMinutesMax}
                      step={1}
                      value={form.digestMinutes}
                      disabled={form.mode !== "digest"}
                      onChange={(e) => patchForm({ digestMinutes: e.target.value })}
                    />
                    <span className="setfield__hint">
                      От {NOTIFICATION_LIMITS.digestMinutesMin} до {NOTIFICATION_LIMITS.digestMinutesMax} минут. Действует в режиме дайджеста.
                    </span>
                  </label>
                  <label className="setfield setfield--grow" htmlFor="set-discount">
                    <span className="mono-label">ПОРОГ СКИДКИ, %</span>
                    <input
                      id="set-discount"
                      className="input input--sm mono"
                      type="number"
                      inputMode="decimal"
                      step="0.5"
                      placeholder="без порога"
                      value={form.minDiscountPct}
                      onChange={(e) => patchForm({ minDiscountPct: e.target.value })}
                    />
                    <span className="setfield__hint">
                      Пусто — без порога. Подозрительные лоты приходят всегда: это риск, а не выгода.
                    </span>
                  </label>
                </div>

                <div className="setrow">
                  <label className="setfield setfield--grow" htmlFor="set-min-price">
                    <span className="mono-label">ЦЕНА ОТ, ₸</span>
                    <input
                      id="set-min-price"
                      className="input input--sm mono"
                      type="number"
                      inputMode="numeric"
                      min={NOTIFICATION_LIMITS.priceMin}
                      max={NOTIFICATION_LIMITS.priceMax}
                      step={1}
                      placeholder="без ограничения"
                      value={form.minPrice}
                      onChange={(e) => patchForm({ minPrice: e.target.value })}
                    />
                  </label>
                  <label className="setfield setfield--grow" htmlFor="set-max-price">
                    <span className="mono-label">ЦЕНА ДО, ₸</span>
                    <input
                      id="set-max-price"
                      className="input input--sm mono"
                      type="number"
                      inputMode="numeric"
                      min={NOTIFICATION_LIMITS.priceMin}
                      max={NOTIFICATION_LIMITS.priceMax}
                      step={1}
                      placeholder="без ограничения"
                      value={form.maxPrice}
                      onChange={(e) => patchForm({ maxPrice: e.target.value })}
                    />
                  </label>
                </div>
                <p className="setfield__hint">Пусто — без ограничения. Учитывается цена объявления в тенге, границы включительно.</p>

                <div className="setquiet">
                  <div className="setquiet__head">
                    <div>
                      <span className="mono-label">ТИХИЕ ЧАСЫ</span>
                      <p className="setfield__hint">Очередь ждёт окончания тихих часов и отправляется после них.</p>
                    </div>
                    <Toggle
                      checked={form.quietEnabled}
                      onChange={(next) => patchForm({ quietEnabled: next })}
                      label="Тихие часы"
                      onText="ВКЛ"
                      offText="ВЫКЛ"
                      ariaLabel="Включить или выключить тихие часы"
                    />
                  </div>
                  <div className="setrow">
                    <label className="setfield setfield--grow" htmlFor="set-quiet-start">
                      <span className="mono-label">НАЧАЛО</span>
                      <input
                        id="set-quiet-start"
                        className="input input--sm mono"
                        type="time"
                        value={form.quietStart}
                        onChange={(e) => patchForm({ quietStart: e.target.value })}
                      />
                    </label>
                    <label className="setfield setfield--grow" htmlFor="set-quiet-end">
                      <span className="mono-label">КОНЕЦ</span>
                      <input
                        id="set-quiet-end"
                        className="input input--sm mono"
                        type="time"
                        value={form.quietEnd}
                        onChange={(e) => patchForm({ quietEnd: e.target.value })}
                      />
                    </label>
                  </div>
                  <p className="setfield__hint">Время местное. Если конец раньше начала, тихие часы переходят через полночь — например, 23:00 → 08:00.</p>
                </div>
              </div>

              {saveNote && (
                <div className={cx("notice", saveNote.type === "ok" ? "notice--ok" : "notice--err")} role="status">
                  {saveNote.type === "ok" ? <Check size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
                  <span>{saveNote.text}</span>
                </div>
              )}

              <div className="setactions">
                <button type="button" className="btn btn--primary btn--sm" onClick={() => void save()} disabled={!dirty || saving}>
                  {saving ? <span className="spinner spinner--sm" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />}
                  {saving ? "СОХРАНЯЮ…" : "СОХРАНИТЬ"}
                </button>
                <button type="button" className="btn btn--outline btn--sm" onClick={resetForm} disabled={!dirty || saving}>
                  СБРОСИТЬ ИЗМЕНЕНИЯ
                </button>
                {dirty && <span className="mono-note">Есть несохранённые изменения</span>}
              </div>
            </section>
          )}
          {fastPanel}
          {transferPanel}
        </div>
      </div>
    </div>
  );
}
