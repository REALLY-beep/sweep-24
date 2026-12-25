import { useEffect, useRef, useSyncExternalStore } from "react";
import { Check, ExternalLink, MonitorSmartphone, RefreshCw, TriangleAlert } from "lucide-react";
import {
  DEVICE_NAME_MAX,
  defaultDeviceName,
  devicePlatformLabel,
  type DevicePlatform
} from "../../shared/devices";
import { TELEGRAM_OFFICIAL_BOT_USERNAME } from "../../shared/telegram";
import { formatDateTime } from "../lib/format";
import {
  createSyncConnectController,
  currentDevicePlatform,
  type SyncConnectController,
  type SyncConnectState
} from "../lib/syncConnect";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Панель синхронизации доступна только в локальном пульте и не показывается в Mini App. */
export function isLocalSyncConsole(): boolean {
  if (isTelegramMiniApp()) return false;
  return typeof window !== "undefined" && LOCAL_HOSTNAMES.has(window.location.hostname);
}

export interface SyncConnectViewProps {
  state: SyncConnectState;
  platform?: DevicePlatform;
  onRefresh: () => void;
  onUrlChange: (value: string) => void;
  onDeviceNameChange: (value: string) => void;
  onStartLink: () => void;
  onRunSync: () => void;
  onUnlink: () => void;
}

/** Представление блока синхронизации без побочных эффектов — удобно для SSR и тестов. */
export function SyncConnectView({
  state,
  platform = "other",
  onRefresh,
  onUrlChange,
  onDeviceNameChange,
  onStartLink,
  onRunSync,
  onUnlink
}: SyncConnectViewProps) {
  const { status, loading, loaded, busy, note, linkUrl, urlDraft, nameDraft } = state;
  const linked = Boolean(status?.linked);
  const pending = Boolean(status?.pending) && !linked;
  const serverUrl = urlDraft ?? status?.serverUrl ?? "";
  const deviceName = nameDraft ?? status?.deviceName ?? defaultDeviceName(status?.platform ?? platform);
  const accountLabel = status?.accountUsername
    ? `@${status.accountUsername}`
    : status?.accountName ?? "Telegram-аккаунт";

  return (
    <div className="sync-connect" aria-label="Синхронизация устройств с Telegram">
      <div className="sync-connect__head">
        <div className="sync-connect__heading">
          <span className="mono-label">СИНХРОНИЗАЦИЯ С TELEGRAM</span>
          <strong className="sync-connect__title">Устройства и пульт</strong>
        </div>
        {linked && status && (
          <span className="mono-label">РЕВИЗИЯ {status.revision}</span>
        )}
      </div>

      <p className="setfield__hint">
        Привяжите этот пульт к аккаунту @{TELEGRAM_OFFICIAL_BOT_USERNAME}: поиски, настройки уведомлений,
        избранное и статусы объявлений будут общими с Telegram. Каталог объявлений, история цен и очередь
        уведомлений остаются локальными для каждого сервера.
      </p>

      {!status ? (
        <div className="setactions">
          {loading ? (
            <span className="mono-note sync-connect__loading" role="status">
              <span className="spinner spinner--sm" aria-hidden="true" />{" "}
              {loaded ? "Обновляю состояние синхронизации…" : "Загружаю состояние синхронизации…"}
            </span>
          ) : (
            <button type="button" className="btn btn--outline btn--sm" onClick={onRefresh}>
              <RefreshCw size={13} aria-hidden="true" /> ПОВТОРИТЬ
            </button>
          )}
        </div>
      ) : linked ? (
        <>
          <dl className="sourcelist setlist">
            <div>
              <dt>Устройство</dt>
              <dd>
                {status.deviceName ?? "—"}
                {status.platform ? ` · ${devicePlatformLabel(status.platform)}` : ""}
              </dd>
            </div>
            <div>
              <dt>Аккаунт</dt>
              <dd>{accountLabel}</dd>
            </div>
            <div>
              <dt>Сервер</dt>
              <dd>{status.serverUrl ?? "—"}</dd>
            </div>
            <div>
              <dt>Привязано</dt>
              <dd>{status.linkedAt ? formatDateTime(status.linkedAt) : "—"}</dd>
            </div>
            <div>
              <dt>Последняя синхронизация</dt>
              <dd>{status.lastSyncAt ? formatDateTime(status.lastSyncAt) : "ещё не было"}</dd>
            </div>
          </dl>
          {status.lastError && (
            <p className="setfield__hint sync-connect__err" role="alert">
              Последняя ошибка: {status.lastError}
            </p>
          )}
          <div className="setactions">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy !== null}
              onClick={onRunSync}
            >
              {busy === "run" ? (
                <span className="spinner spinner--sm" aria-hidden="true" />
              ) : (
                <RefreshCw size={13} aria-hidden="true" />
              )}
              Синхронизировать
            </button>
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={busy !== null}
              onClick={onUnlink}
            >
              {busy === "unlink" && <span className="spinner spinner--sm" aria-hidden="true" />}
              Отвязать
            </button>
            <span className="mono-note">Автосинхронизация каждые 30 с. Сервер — источник истины.</span>
          </div>
        </>
      ) : (
        <>
          <div className="sync-connect__fields">
            <label className="setfield" htmlFor="sync-server-url">
              <span className="mono-label">АДРЕС СЕРВЕРА СИНХРОНИЗАЦИИ</span>
              <input
                id="sync-server-url"
                className="input input--sm mono"
                type="url"
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                placeholder="https://sweep.example.kz"
                value={serverUrl}
                onChange={(event) => onUrlChange(event.target.value)}
              />
              <span className="setfield__hint">
                Только origin: https:// или http:// для этого компьютера, без пути и параметров.
              </span>
            </label>
            <label className="setfield" htmlFor="sync-device-name">
              <span className="mono-label">НАЗВАНИЕ УСТРОЙСТВА</span>
              <input
                id="sync-device-name"
                className="input input--sm"
                type="text"
                autoComplete="off"
                maxLength={DEVICE_NAME_MAX}
                placeholder={defaultDeviceName(status.platform ?? platform)}
                value={deviceName}
                onChange={(event) => onDeviceNameChange(event.target.value)}
              />
              <span className="setfield__hint">
                Так устройство будет показано в списке «💻 Устройства» в боте и в команде /devices.
              </span>
            </label>
          </div>

          {pending && status.pending && (
            <div className="sync-connect__pending" role="status">
              <p className="setfield__hint">
                {linkUrl
                  ? `Ссылка готова. Откройте Telegram и подтвердите привязку в боте @${TELEGRAM_OFFICIAL_BOT_USERNAME} — пульт подключится автоматически.`
                  : `Заявка на привязку уже создана. Откройте Telegram и подтвердите привязку в боте @${TELEGRAM_OFFICIAL_BOT_USERNAME} или создайте новую ссылку.`}
                {" "}Ссылка действует до {formatDateTime(status.pending.expiresAt)}.
              </p>
              {linkUrl && (
                <a
                  className="btn btn--outline btn--sm sync-connect__link"
                  href={linkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={13} aria-hidden="true" /> Открыть ссылку в Telegram
                </a>
              )}
            </div>
          )}

          <div className="setactions">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy !== null}
              onClick={onStartLink}
            >
              {busy === "start" ? (
                <span className="spinner spinner--sm" aria-hidden="true" />
              ) : (
                <MonitorSmartphone size={13} aria-hidden="true" />
              )}
              {pending ? "Создать новую ссылку" : "Привязать устройство"}
            </button>
            <span className="mono-note">
              Подтверждение приходит в чат с ботом — привязывайте только свой пульт.
            </span>
          </div>
        </>
      )}

      {note && (
        <div
          className={note.type === "ok" ? "notice notice--ok" : "notice notice--err"}
          role={note.type === "err" ? "alert" : "status"}
        >
          {note.type === "ok" ? (
            <Check size={15} aria-hidden="true" />
          ) : (
            <TriangleAlert size={15} aria-hidden="true" />
          )}
          <span>{note.text}</span>
        </div>
      )}
    </div>
  );
}

interface SyncConnectProps {
  onSynced?: () => void;
}

/** Блок привязки пульта к Telegram-аккаунту и синхронизации (только локальный пульт). */
export function SyncConnect({ onSynced }: SyncConnectProps) {
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;
  const controllerRef = useRef<SyncConnectController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSyncConnectController({
      platform: currentDevicePlatform(),
      openUrl: openExternalUrl,
      onSynced: () => onSyncedRef.current?.()
    });
  }
  const controller = controllerRef.current;
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const visible = isLocalSyncConsole();

  useEffect(() => {
    if (!visible) return;
    controller.start();
    return () => controller.dispose();
  }, [controller, visible]);

  if (!visible) return null;
  return (
    <SyncConnectView
      state={state}
      platform={controller.platform}
      onRefresh={controller.refresh}
      onUrlChange={controller.setUrl}
      onDeviceNameChange={controller.setDeviceName}
      onStartLink={() => void controller.startLink()}
      onRunSync={() => void controller.runSync()}
      onUnlink={() => void controller.unlink()}
    />
  );
}
