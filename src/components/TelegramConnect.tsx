import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, ExternalLink, MonitorSmartphone, RefreshCw, TriangleAlert } from "lucide-react";
import {
  DEVICE_NAME_MAX,
  DEVICE_PAIR_LINK_PARAM,
  defaultDeviceName,
  devicePlatformLabel,
  type DevicePlatform
} from "../../shared/devices";
import {
  TELEGRAM_OFFICIAL_BOT_URL,
  TELEGRAM_OFFICIAL_BOT_USERNAME,
  type TelegramConnectionDTO
} from "../../shared/telegram";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/format";
import { qrSvgPath } from "../lib/qr";
import { telegramErrorMessage } from "../lib/telegramFeedback";
import {
  createSyncConnectController,
  currentDevicePlatform,
  type SyncConnectController,
  type SyncConnectState
} from "../lib/syncConnect";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";

const BOT_QR = qrSvgPath(TELEGRAM_OFFICIAL_BOT_URL);

/** Ищет #pair=CODE (или ?pair=CODE) в адресе страницы, чтобы подставить код из ссылки бота. */
function readPairFromLocation(): string {
  if (typeof window === "undefined") return "";
  try {
    const location = window.location;
    if (!location) return "";
    const hash = (location.hash ?? "").replace(/^#/, "");
    const fromHash = new URLSearchParams(hash).get(DEVICE_PAIR_LINK_PARAM);
    if (fromHash) return fromHash;
    const search = (location.search ?? "").replace(/^\?/, "");
    return new URLSearchParams(search).get(DEVICE_PAIR_LINK_PARAM) ?? "";
  } catch {
    return "";
  }
}

export interface TelegramConnectViewProps {
  state: SyncConnectState;
  connection: TelegramConnectionDTO;
  platform?: DevicePlatform;
  onRefreshSync: () => void;
  onUrlChange: (value: string) => void;
  onCodeChange: (value: string) => void;
  onDeviceNameChange: (value: string) => void;
  onPair: () => void;
  onRunSync: () => void;
  onUnlink: () => void;
  onOpenBot: () => void;
  onAskRemove?: () => void;
  onCancelRemove?: () => void;
  onConfirmRemove?: () => void;
  onTest?: () => void;
  testing?: boolean;
  confirmRemove?: boolean;
  channelBusy?: boolean;
  channelNote?: { text: string; error?: boolean } | null;
}

/** Представление блока Telegram без побочных эффектов — удобно для SSR и тестов. */
export function TelegramConnectView({
  state,
  connection,
  platform = "other",
  onRefreshSync,
  onUrlChange,
  onCodeChange,
  onDeviceNameChange,
  onPair,
  onRunSync,
  onUnlink,
  onOpenBot,
  onAskRemove,
  onCancelRemove,
  onConfirmRemove,
  onTest,
  testing = false,
  confirmRemove = false,
  channelBusy = false,
  channelNote = null
}: TelegramConnectViewProps) {
  const { status, loading, loaded, busy, note, codeDraft, urlDraft, nameDraft } = state;
  const linked = Boolean(status?.linked);
  const serverUrl = urlDraft ?? status?.serverUrl ?? "";
  const deviceName = nameDraft ?? status?.deviceName ?? defaultDeviceName(status?.platform ?? platform);
  const accountLabel = status?.accountUsername
    ? `@${status.accountUsername}`
    : status?.accountName ?? "Telegram-аккаунт";
  const channelRejected =
    connection.provider === "personal" &&
    (connection.lastError === "Не удалось расшифровать токен" || Boolean(connection.lastError?.startsWith("401:")));

  return (
    <fieldset className="tg-connect" aria-label="Подключение Telegram">
      <div className="tg-connect__bot">
        <div className="tg-connect__qr">
          <svg
            viewBox={`0 0 ${BOT_QR.size} ${BOT_QR.size}`}
            role="img"
            aria-label={`QR-код для открытия @${TELEGRAM_OFFICIAL_BOT_USERNAME}`}
            shapeRendering="crispEdges"
          >
            <rect width={BOT_QR.size} height={BOT_QR.size} fill="#fff" />
            <path d={BOT_QR.path} fill="#000" />
          </svg>
        </div>
        <div className="tg-connect__bot-body">
          <strong className="tg-connect__title">Бот @{TELEGRAM_OFFICIAL_BOT_USERNAME}</strong>
          <p className="setfield__hint">
            Отсканируйте QR-код камерой Telegram или откройте бота на телефоне кнопкой ниже. Токен вводить не нужно:
            бот уже работает на сервере синхронизации.
          </p>
          <ol className="tg-connect__steps setfield__hint">
            <li>
              Откройте бота @{TELEGRAM_OFFICIAL_BOT_USERNAME} и нажмите «Запустить».
            </li>
            <li>
              В главном меню выберите «💻 Подключенные устройства» → «➕ Подключить устройство».
            </li>
            <li>
              Получите код (или ссылку), укажите адрес сервера и код ниже — пульт подключится и начнёт обмениваться
              поисками, избранным, статусами и настройками уведомлений в обе стороны.
            </li>
          </ol>
          <div className="setactions">
            <button type="button" className="btn btn--primary btn--sm" onClick={onOpenBot}>
              <ExternalLink size={13} aria-hidden="true" /> Открыть бота в Telegram
            </button>
            <span className="mono-note">Один бот для всех устройств: @{TELEGRAM_OFFICIAL_BOT_USERNAME}</span>
          </div>
        </div>
      </div>

      <div className="tg-connect__sync" aria-label="Подключение этого устройства">
        <div className="sync-connect__head">
          <div className="sync-connect__heading">
            <span className="mono-label">ПОДКЛЮЧЕНИЕ ЭТОГО ПК</span>
            <strong className="sync-connect__title">Подключенные устройства</strong>
          </div>
          {linked && status && <span className="mono-label">РЕВИЗИЯ {status.revision}</span>}
        </div>

        {!status ? (
          <div className="setactions">
            {loading ? (
              <span className="mono-note" role="status">
                <span className="spinner spinner--sm" aria-hidden="true" />{" "}
                {loaded ? "Обновляю состояние синхронизации…" : "Загружаю состояние синхронизации…"}
              </span>
            ) : (
              <button type="button" className="btn btn--outline btn--sm" onClick={onRefreshSync}>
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
            <p className="setfield__hint">
              Получите код в боте @{TELEGRAM_OFFICIAL_BOT_USERNAME} → «Подключенные устройства» → «Подключить
              устройство» и введите его здесь. Если бот прислал ссылку, её можно вставить в поле «Код из бота» целиком.
            </p>
            <div className="tg-connect__fields">
              <label className="setfield" htmlFor="tg-sync-url">
                <span className="mono-label">АДРЕС СЕРВЕРА СИНХРОНИЗАЦИИ</span>
                <input
                  id="tg-sync-url"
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
                  HTTPS-адрес пульта на телефоне. Если вставить ссылку из бота, адрес возьмётся из неё.
                </span>
              </label>
              <label className="setfield" htmlFor="tg-pair-code">
                <span className="mono-label">КОД ИЗ БОТА</span>
                <input
                  id="tg-pair-code"
                  className="input input--sm mono"
                  type="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="ABCD-EFGH"
                  value={codeDraft ?? ""}
                  onChange={(event) => onCodeChange(event.target.value)}
                />
                <span className="setfield__hint">
                  8 символов, действует 10 минут. Можно вставить ссылку вида https://…/#pair=ABCD-EFGH.
                </span>
              </label>
              <label className="setfield" htmlFor="tg-device-name">
                <span className="mono-label">НАЗВАНИЕ УСТРОЙСТВА</span>
                <input
                  id="tg-device-name"
                  className="input input--sm"
                  type="text"
                  autoComplete="off"
                  maxLength={DEVICE_NAME_MAX}
                  placeholder={defaultDeviceName(status?.platform ?? platform)}
                  value={deviceName}
                  onChange={(event) => onDeviceNameChange(event.target.value)}
                />
                <span className="setfield__hint">
                  Так этот ПК появится в списке «Подключенные устройства» в боте.
                </span>
              </label>
            </div>
            <div className="setactions">
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={busy !== null}
                onClick={onPair}
              >
                {busy === "pair" ? (
                  <span className="spinner spinner--sm" aria-hidden="true" />
                ) : (
                  <MonitorSmartphone size={13} aria-hidden="true" />
                )}
                Подключить
              </button>
              <span className="mono-note">Код одноразовый. Не передавайте его другим людям.</span>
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

      {connection.provider === "personal" && connection.lastError && (
        <div className="tg-connect__alert" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <div className="tg-connect__alert-body">
            <p>Канал уведомлений на этом ПК: {connection.lastError}</p>
            {channelRejected && (
              <p>Сохранённый на этом ПК токен не подходит. Подключение по коду из бота работает независимо.</p>
            )}
          </div>
        </div>
      )}
      {connection.provider === "legacy" && (
        <p className="setfield__hint">
          Канал уведомлений на этом ПК работает в режиме совместимости. Подключение по коду из бота работает
          независимо от него.
        </p>
      )}

      {connection.provider === "personal" &&
        connection.configured &&
        connection.linked &&
        !connection.lastError &&
        onTest && (
          <div className="setactions">
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={testing || channelBusy}
              onClick={onTest}
            >
              {testing ? (
                <span className="spinner spinner--sm" aria-hidden="true" />
              ) : (
                <RefreshCw size={13} aria-hidden="true" />
              )}
              Проверить связь
            </button>
            <span className="mono-note">Тестовое сообщение в чат бота, не чаще раза в 30 с.</span>
          </div>
        )}
      {connection.provider === "personal" && onAskRemove && (
        <>
          {confirmRemove ? (
            <div className="tg-connect__confirm" role="group" aria-label="Подтверждение действия">
              <span className="mono-note">
                Удалить бота с этого ПК? Сохранённый токен и привязка будут удалены, ожидающие сообщения пропущены.
              </span>
              <div className="setactions">
                <button
                  type="button"
                  className="btn btn--ink btn--sm"
                  disabled={channelBusy}
                  onClick={onConfirmRemove}
                >
                  Подтвердить
                </button>
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  disabled={channelBusy}
                  onClick={onCancelRemove}
                >
                  Отмена
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="tg-remove" onClick={onAskRemove}>
              Удалить бота с этого ПК
            </button>
          )}
        </>
      )}
      {(channelBusy || channelNote) && (
        <p role={channelNote?.error ? "alert" : "status"} className="setfield__hint">
          {channelBusy ? "Выполняется…" : channelNote?.text}
        </p>
      )}
    </fieldset>
  );
}

interface Props {
  status: TelegramConnectionDTO;
  refresh: () => void;
}

/**
 * Настройки Telegram на ПК: QR и переход в существующего @sweep24_kz_bot, подключение
 * этого ПК по одноразовому коду из «Подключенных устройств» и статус синхронизации.
 */
export function TelegramConnect({ status, refresh }: Props) {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const controllerRef = useRef<SyncConnectController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSyncConnectController({
      platform: currentDevicePlatform(),
      onSynced: () => refreshRef.current()
    });
  }
  const controller = controllerRef.current;
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [channelBusy, setChannelBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [channelNote, setChannelNote] = useState<{ text: string; error?: boolean } | null>(null);
  const visible = !isTelegramMiniApp();

  useEffect(() => {
    if (!visible) return;
    controller.start();
    return () => controller.dispose();
  }, [controller, visible]);

  useEffect(() => {
    if (!visible) return;
    const deepCode = readPairFromLocation();
    if (deepCode) controller.setCode(deepCode);
  }, [controller, visible]);

  if (!visible) return null;

  const testChannel = async () => {
    setTesting(true);
    setChannelNote(null);
    try {
      await api.testNotification();
      setChannelNote({ text: "Сообщение отправлено. Проверьте чат бота." });
    } catch (error) {
      setChannelNote({ error: true, text: telegramErrorMessage("test", error) });
    } finally {
      setTesting(false);
    }
  };

  const removeChannel = async () => {
    setChannelBusy(true);
    setChannelNote(null);
    try {
      await api.telegramRemoveConfiguration();
      setConfirmRemove(false);
      setChannelNote({ text: "Сохранённый бот удалён с этого ПК." });
      refreshRef.current();
    } catch (error) {
      setChannelNote({
        error: true,
        text: error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "Не удалось удалить бота с этого ПК."
      });
    } finally {
      setChannelBusy(false);
    }
  };

  return (
    <TelegramConnectView
      state={state}
      connection={status}
      platform={controller.platform}
      onRefreshSync={controller.refresh}
      onUrlChange={controller.setUrl}
      onCodeChange={controller.setCode}
      onDeviceNameChange={controller.setDeviceName}
      onPair={() => void controller.pair()}
      onRunSync={() => void controller.runSync()}
      onUnlink={() => void controller.unlink()}
      onOpenBot={() => openExternalUrl(TELEGRAM_OFFICIAL_BOT_URL)}
      onAskRemove={() => {
        setConfirmRemove(true);
        setChannelNote(null);
      }}
      onCancelRemove={() => setConfirmRemove(false)}
      onConfirmRemove={() => void removeChannel()}
      onTest={() => void testChannel()}
      testing={testing}
      confirmRemove={confirmRemove}
      channelBusy={channelBusy}
      channelNote={channelNote}
    />
  );
}
