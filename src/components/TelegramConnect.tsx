import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { TelegramConnectionDTO } from "../../shared/telegram";
import { api } from "../lib/api";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";
import { useNow } from "../lib/useNow";
import { telegramErrorMessage, telegramPhase } from "../lib/telegramFeedback";

/** Сохраняет токен бота и, если чат ещё не привязан, создаёт ссылку для входа. */
export async function connectTelegramToken(token: string) {
  const configured = await api.telegramConfigure(token);
  if (configured.linked) return { linked: true as const, link: null };
  return { linked: false as const, link: await api.telegramLink() };
}

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/,
  /\.localhost$/,
  /\.local$/,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./
];

/**
 * Публичный HTTPS-origin этого пульта — им можно автоматически заполнить адрес Mini App.
 * Локальные и частные адреса (localhost, loopback, .local, 10.*, 127.*, 192.168.*,
 * 169.254.*, 172.16–31.*) для Mini App не подходят и возвращают пустую строку.
 */
export function publicHttpsOrigin(): string {
  if (typeof window === "undefined") return "";
  const location = window.location;
  if (!location || location.protocol !== "https:" || typeof location.origin !== "string") return "";
  let url: URL;
  try {
    url = new URL(location.origin);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" || url.username || url.password) return "";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "::1" || host === "0.0.0.0" || PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(host))) {
    return "";
  }
  return url.origin;
}

/** Ошибка указывает на недействительный сохранённый токен, который нужно заменить. */
function isTokenRejected(lastError: string | null): boolean {
  return lastError === "Не удалось расшифровать токен" || Boolean(lastError?.startsWith("401:"));
}

interface Props {
  status: TelegramConnectionDTO;
  refresh: () => void;
}

export function TelegramConnect({ status, refresh }: Props) {
  const [wizard, setWizard] = useState<"new" | "replace" | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [lastExpiresAt, setLastExpiresAt] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<"disconnect" | "remove" | null>(null);
  const [miniUrl, setMiniUrl] = useState(() => status.miniAppUrl ?? publicHttpsOrigin());
  const token = useRef<HTMLInputElement>(null);
  const now = useNow(1000);
  const { configured, username, pairing, provider, lastError, miniAppUrl } = status;
  const phase = telegramPhase(status, now, lastExpiresAt);
  const linked = phase === "connected" || phase === "legacy";
  const replace = wizard === "replace";
  const rejected = isTokenRejected(lastError);
  const suggestedMiniUrl = publicHttpsOrigin();

  useEffect(() => {
    if (!configured || linked) setLastExpiresAt(null);
    else if (pairing) setLastExpiresAt(pairing.expiresAt);
  }, [configured, linked, pairing?.expiresAt]);

  useEffect(() => {
    setMiniUrl(miniAppUrl ?? publicHttpsOrigin());
  }, [miniAppUrl]);

  if (isTelegramMiniApp()) return null;

  const seconds = Math.ceil((Math.max(pairing?.expiresAt ?? 0, lastExpiresAt ?? 0) - now) / 1000);
  const remaining = [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, "0")).join(":");

  const run = async (action: () => Promise<void>, failure: string | ((error: unknown) => string)) => {
    setBusy(true);
    setNote(null);
    try {
      await action();
    } catch (error) {
      setNote({ error: true, text: typeof failure === "string" ? failure : failure(error) });
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const linkChat = () => run(async () => {
    const link = await api.telegramLink();
    setLastExpiresAt(link.expiresAt);
    openExternalUrl(link.url);
  }, telegramErrorMessage("link"));

  const submitToken = () => run(async () => {
    const input = token.current;
    if (!input) return;
    const value = input.value.trim();
    if (!value) return;
    let outcome: Awaited<ReturnType<typeof connectTelegramToken>>;
    try {
      outcome = await connectTelegramToken(value);
    } catch {
      setNote({ error: true, text: telegramErrorMessage("configure") });
      return;
    }
    input.value = "";
    if (outcome.linked) {
      setWizard(null);
      setNote({ text: "Токен сохранён. Бот подключён." });
      return;
    }
    setLastExpiresAt(outcome.link.expiresAt);
    setWizard(null);
    setConfirm(null);
    openExternalUrl(outcome.link.url);
  }, telegramErrorMessage("link"));

  const openReplace = () => {
    setWizard("replace");
    setNote(null);
    setConfirm(null);
  };

  const openRemove = () => {
    setConfirm("remove");
    setWizard(null);
  };

  return (
    <fieldset className="tg-connect" disabled={busy} aria-label="Подключение Telegram">
      {provider === "personal" && lastError && (
        <div className="tg-connect__alert" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          <div className="tg-connect__alert-body">
            <p>{telegramErrorMessage("polling", lastError)}</p>
            {rejected && !wizard && (
              <div className="setactions">
                <button type="button" className="btn btn--primary btn--sm" onClick={openReplace}>
                  Заменить токен
                </button>
                <button type="button" className="btn btn--outline btn--sm" onClick={openRemove}>
                  Удалить бота с этого ПК
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {wizard ? (
        <form
          className="setfield"
          onSubmit={(event) => {
            event.preventDefault();
            void submitToken();
          }}
        >
          <strong>{replace ? "Замена токена бота" : "Как подключить Telegram"}</strong>
          {replace ? (
            <p className="setfield__hint">
              Получите новый токен у @BotFather: отправьте <code>/mybots</code>, выберите бота, затем{" "}
              <code>API Token</code> → <code>Revoke current token</code>. Вставьте его ниже — SWEEP проверит токен и,
              если чат ещё не привязан, откроет ссылку для входа.
            </p>
          ) : (
            <ol className="tg-connect__steps setfield__hint">
              <li>
                <strong>Создайте бота.</strong> Откройте @BotFather, нажмите «Запустить» и отправьте <code>/newbot</code>.
                Придумайте имя и свободное имя пользователя, которое заканчивается на <code>bot</code>.
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  onClick={() => openExternalUrl("https://t.me/BotFather")}
                >
                  Создать бота у @BotFather
                </button>
              </li>
              <li>
                <strong>Вставьте токен.</strong> Скопируйте токен из ответа @BotFather и вставьте его в поле ниже.
                Нажмите «Сохранить и зайти».
              </li>
              <li>
                <strong>Подтвердите вход.</strong> В открывшемся чате своего бота нажмите «Запустить» или «Старт».
                Вернитесь в SWEEP и дождитесь статуса «Подключено».
              </li>
            </ol>
          )}
          <label htmlFor="tg-token" className="mono-label">Токен бота</label>
          <input
            id="tg-token"
            aria-describedby="tg-token-hint"
            className="input input--sm"
            type="password"
            autoComplete="off"
            ref={token}
            required
          />
          <p id="tg-token-hint" className="setfield__hint">
            Токен даёт доступ к боту. Никому его не отправляйте. SWEEP сохранит его на этом ПК в зашифрованном виде.
          </p>
          <div className="setactions">
            <button className="btn btn--primary btn--sm">{replace ? "Сохранить новый токен" : "Сохранить и зайти"}</button>
            <button
              type="button"
              className="btn btn--outline btn--sm"
              onClick={() => {
                setWizard(null);
                setNote(null);
              }}
            >
              Отмена
            </button>
          </div>
        </form>
      ) : (
        <>
          {!linked && (
            <>
              {phase === "unconfigured" && (
                <div className="setfield">
                  <p className="setfield__hint">
                    <strong>Личный бот в Telegram</strong> присылает уведомления о ваших поисках с этого пульта.
                    Создайте его через @BotFather и один раз вставьте токен — отдельный сервер синхронизации не нужен.
                  </p>
                  <div className="setactions">
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => {
                        setWizard("new");
                        setNote(null);
                        setConfirm(null);
                      }}
                    >
                      Подключить бота
                    </button>
                  </div>
                  <p className="setfield__hint">
                    Дополнительный логин и пароль не нужны. Пока бот не настроен, сигналы видны в пульте.
                  </p>
                </div>
              )}
              {phase === "configured_not_linked" && (
                <div className="setfield">
                  <p className="setfield__hint">Бот уже настроен. Нажмите «Зайти», чтобы привязать личный чат.</p>
                  <div className="setactions">
                    <button type="button" className="btn btn--primary btn--sm" onClick={() => void linkChat()}>
                      Зайти
                    </button>
                  </div>
                </div>
              )}
              {phase === "waiting" && (
                <div className="setfield">
                  <strong role="status">Ожидаем подтверждение в Telegram</strong>
                  <p className="setfield__hint">
                    Нажмите «Запустить» в личном чате {username ? `@${username}` : "бота"}. Осталось {remaining}.
                  </p>
                  <p className="setfield__hint">Ссылка одноразовая. Не пересылайте её другим людям.</p>
                  <div className="setactions">
                    <button type="button" className="btn btn--primary btn--sm" onClick={() => void linkChat()}>
                      Получить новую ссылку
                    </button>
                    <span className="mono-note">Предыдущая ссылка перестанет действовать.</span>
                  </div>
                </div>
              )}
              {phase === "expired" && (
                <div className="setfield">
                  <p role="status" className="setfield__hint">
                    Срок действия ссылки истёк. Получите новую ссылку и снова нажмите «Запустить» в Telegram.
                  </p>
                  <div className="setactions">
                    <button type="button" className="btn btn--primary btn--sm" onClick={() => void linkChat()}>
                      Получить новую ссылку
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
          {linked && (
            <>
              <strong role="status">
                Подключено{username ? ` · @${username}` : " · режим совместимости"}
              </strong>
              {phase === "legacy" && (
                <p className="setfield__hint">
                  Подключён канал уведомлений. Для команд бота и мини-приложения требуется персональный бот.
                </p>
              )}
              <p className="setfield__hint">
                Нажмите «Проверить связь» и откройте чат бота на телефоне. Если сообщение пришло, подключение работает.
              </p>
              <div className="setactions">
                {username && (
                  <button
                    type="button"
                    className="btn btn--ink btn--sm"
                    onClick={() => openExternalUrl(`https://t.me/${username}`)}
                  >
                    Открыть бота
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  onClick={() => void run(async () => {
                    await api.testNotification();
                    setNote({ text: "Сообщение отправлено. Проверьте чат бота." });
                  }, (error) => telegramErrorMessage("test", error))}
                >
                  Проверить связь
                </button>
                <button type="button" className="btn btn--outline btn--sm" onClick={() => setConfirm("disconnect")}>
                  Отключить
                </button>
              </div>
              <details>
                <summary>Как получать уведомления на телефоне</summary>
                <ol className="tg-connect__steps setfield__hint">
                  <li>Откройте Telegram на телефоне с тем же аккаунтом.</li>
                  <li>Разрешите уведомления Telegram и включите звук и уведомления в чате бота.</li>
                  <li>В SWEEP включите «Внешние уведомления» и уведомления нужных поисков.</li>
                  <li>Выберите мгновенную доставку или дайджест.</li>
                  <li>Оставьте компьютер включённым и SWEEP запущенным. В трее мониторинг продолжится.</li>
                </ol>
              </details>
              {provider === "personal" && (
                <div className="tg-connect__mini" aria-label="Mini App на телефоне">
                  <strong>Mini App на телефоне</strong>
                  <p className="setfield__hint">
                    Откройте чат бота на телефоне и нажмите кнопку <b>«App»</b> под полем ввода — этот же пульт
                    откроется внутри Telegram.
                  </p>
                  <p className="setfield__hint">
                    Укажите публичный HTTPS-адрес пульта. Mini App работает с общей базой ПК: поиски, избранное, статусы
                    и правила уведомлений совпадают, отдельный сервер синхронизации не нужен.
                  </p>
                  <form
                    className="setfield"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const url = miniUrl.trim();
                      void run(async () => {
                        await api.telegramMiniApp(url || null);
                        setNote({ text: url ? "Адрес Mini App сохранён." : "Адрес Mini App удалён." });
                      }, "Не удалось сохранить адрес Mini App. Укажите HTTPS-адрес без параметров и данных входа.");
                    }}
                  >
                    <label className="mono-label" htmlFor="tg-mini-url">Публичный HTTPS-адрес пульта</label>
                    <input
                      id="tg-mini-url"
                      className="input input--sm"
                      name="url"
                      type="url"
                      inputMode="url"
                      autoComplete="url"
                      spellCheck={false}
                      placeholder="https://sweep.example.kz"
                      pattern="https://.+"
                      value={miniUrl}
                      onChange={(event) => setMiniUrl(event.target.value)}
                    />
                    <p className="setfield__hint">
                      {miniAppUrl
                        ? "Отправьте боту /app или нажмите «App» в чате. Перед удалением адреса закройте публичный доступ к пульту."
                        : suggestedMiniUrl
                          ? "Публичный HTTPS-адрес этого пульта подставлен автоматически."
                          : "Обычный локальный адрес не подходит: нужен публичный HTTPS-адрес этого пульта."}
                    </p>
                    <div className="setactions">
                      <button type="submit" className="btn btn--outline btn--sm">Сохранить адрес</button>
                      {miniAppUrl && (
                        <button
                          type="button"
                          className="btn btn--outline btn--sm"
                          onClick={() => void run(async () => {
                            await api.telegramMiniApp(null);
                            setMiniUrl(publicHttpsOrigin());
                            setNote({ text: "Адрес Mini App удалён." });
                          }, "Не удалось удалить адрес Mini App.")}
                        >
                          Удалить адрес
                        </button>
                      )}
                    </div>
                  </form>
                </div>
              )}
              {provider === "personal" && (
                <p className="setfield__hint">
                  В чате отправьте <code>/help</code>, чтобы увидеть команды бота.
                </p>
              )}
            </>
          )}
        </>
      )}

      {provider === "personal" && (
        <button type="button" className="tg-remove" onClick={openRemove}>
          Удалить бота с этого ПК
        </button>
      )}
      {confirm && (
        <div className="tg-connect__confirm" role="group" aria-label="Подтверждение действия">
          <span className="mono-note">
            {confirm === "remove"
              ? "Удалить бота с этого ПК? Сохранённый токен и привязка будут удалены, ожидающие сообщения пропущены."
              : "Отключить чат? Ожидающие сообщения будут пропущены."}
          </span>
          <div className="setactions">
            <button
              type="button"
              className="btn btn--ink btn--sm"
              onClick={() => void run(async () => {
                if (confirm === "remove") {
                  await api.telegramRemoveConfiguration();
                  setMiniUrl(publicHttpsOrigin());
                } else {
                  await api.telegramDisconnect();
                }
                setLastExpiresAt(null);
                setConfirm(null);
                setWizard(null);
              }, confirm === "remove" ? "Не удалось удалить бота с этого ПК." : "Не удалось отключить чат.")}
            >
              Подтвердить
            </button>
            <button type="button" className="btn btn--outline btn--sm" onClick={() => setConfirm(null)}>
              Отмена
            </button>
          </div>
        </div>
      )}
      {(busy || note) && (
        <p role={note?.error ? "alert" : "status"} className="setfield__hint">
          {busy ? "Выполняется…" : note?.text}
        </p>
      )}
    </fieldset>
  );
}
