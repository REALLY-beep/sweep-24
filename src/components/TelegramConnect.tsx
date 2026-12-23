import { useEffect, useRef, useState } from "react";
import {
  TELEGRAM_OFFICIAL_BOT_URL,
  TELEGRAM_OFFICIAL_BOT_USERNAME,
  TELEGRAM_TRANSFER_MAX_BYTES,
  type TelegramConnectionDTO,
  type TelegramTransferFile
} from "../../shared/telegram";
import { api, type TransferReport } from "../lib/api";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";
import { useNow } from "../lib/useNow";
import { telegramErrorMessage, telegramPhase } from "../lib/telegramFeedback";

interface Props {
  status: TelegramConnectionDTO;
  refresh: () => void;
  onImport: () => void;
  dirty: boolean;
}

export function TelegramConnect({ status, refresh, onImport, dirty }: Props) {
  const [wizard, setWizard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [lastExpiresAt, setLastExpiresAt] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<"disconnect" | "remove" | null>(null);
  const [preview, setPreview] = useState<{ file: TelegramTransferFile; report: TransferReport } | null>(null);
  const token = useRef<HTMLInputElement>(null);
  const now = useNow(1000);
  const { configured, username, pairing, provider } = status;
  const phase = telegramPhase(status, now, lastExpiresAt);
  const linked = phase === "connected" || phase === "legacy";
  useEffect(() => {
    if (!configured || linked) setLastExpiresAt(null);
    else if (pairing) setLastExpiresAt(pairing.expiresAt);
  }, [configured, linked, pairing?.expiresAt]);
  if (isTelegramMiniApp()) return null;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)) {
    return <p className="setfield__hint">Управление ботом доступно в локальном пульте на ПК.</p>;
  }

  const seconds = Math.ceil((Math.max(pairing?.expiresAt ?? 0, lastExpiresAt ?? 0) - now) / 1000);
  const remaining = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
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

  const enter = () => run(async () => {
    if (!configured) {
      const input = token.current;
      if (!input) return;
      const pending = api.telegramConfigure(input.value.trim());
      input.value = "";
      try {
        await pending;
      } catch {
        setNote({ error: true, text: telegramErrorMessage("configure") });
        return;
      }
      setWizard(false);
    }
    const link = await api.telegramLink();
    setLastExpiresAt(link.expiresAt);
    openExternalUrl(link.url);
  }, telegramErrorMessage("link"));

  const load = (source: File) => run(async () => {
    setPreview(null);
    if (source.size > TELEGRAM_TRANSFER_MAX_BYTES) {
      setNote({ error: true, text: "Файл больше 1 МиБ." });
      return;
    }
    const file: TelegramTransferFile = JSON.parse(await source.text());
    setPreview({ file, report: await api.telegramImportPreview(file) });
  }, "Не удалось проверить файл. Выберите JSON из SWEEP для текущего режима.");

  return (
    <fieldset className="tg-connect" disabled={busy} aria-label="Подключение Telegram">
      {!linked && (!wizard || configured) && (
        <div className="setfield">
          {phase === "unconfigured" && <>
            <p className="setfield__hint">
              <strong>@{TELEGRAM_OFFICIAL_BOT_USERNAME}</strong> — автономный бот SWEEP. Открывается по ссылке, без токена и @BotFather.
            </p>
            <div className="setactions">
              <button type="button" className="btn btn--primary btn--sm" onClick={() => openExternalUrl(TELEGRAM_OFFICIAL_BOT_URL)}>
                Открыть @{TELEGRAM_OFFICIAL_BOT_USERNAME}
              </button>
            </div>
            <p className="setfield__hint">Чтобы уведомления о ваших поисках приходили из этого пульта, понадобится личный бот. Настройка выполняется один раз.</p>
            <span className="mono-note">Дополнительный логин и пароль не нужны.</span>
          </>}
          {phase === "waiting" && <>
            <strong role="status">Ожидаем подтверждение в Telegram</strong>
            <p className="setfield__hint">Нажмите «Запустить» в личном чате {username ? `@${username}` : "бота"}. Осталось {remaining}.</p>
            <p className="setfield__hint">Ссылка одноразовая. Не пересылайте её другим людям.</p>
          </>}
          {phase === "expired" && <p role="status" className="setfield__hint">Срок действия ссылки истёк. Получите новую ссылку и снова нажмите «Запустить» в Telegram.</p>}
          {phase === "configured_not_linked" && <p className="setfield__hint">Бот уже настроен. Нажмите «Зайти», чтобы привязать личный чат.</p>}
          <div className="setactions">
            <button type="button" className="btn btn--primary btn--sm" onClick={() => configured ? void enter() : setWizard(true)}>
              {phase === "waiting" || phase === "expired" ? "Получить новую ссылку" : "Зайти"}
            </button>
            {phase === "waiting" && <span className="mono-note">Предыдущая ссылка перестанет действовать.</span>}
          </div>
        </div>
      )}
      {phase === "unconfigured" && wizard && (
        <form className="setfield" onSubmit={e => { e.preventDefault(); void enter(); }}>
          <strong>Как подключить Telegram</strong>
          <ol className="tg-connect__steps setfield__hint">
            <li><strong>Создайте бота.</strong> Откройте @BotFather, нажмите «Запустить» и отправьте <code>/newbot</code>. Придумайте имя и свободное имя пользователя, которое заканчивается на <code>bot</code>.
              <button className="btn btn--outline btn--sm" type="button" onClick={() => openExternalUrl("https://t.me/BotFather")}>
                Создать бота у @BotFather
              </button>
            </li>
            <li><strong>Вставьте токен.</strong> Скопируйте токен из ответа @BotFather и вставьте его в поле ниже. Нажмите «Сохранить и зайти».</li>
            <li><strong>Подтвердите вход.</strong> В открывшемся чате своего бота нажмите «Запустить» или «Старт». Вернитесь в SWEEP и дождитесь статуса «Подключено».</li>
          </ol>
          <label htmlFor="tg-token" className="mono-label">Токен бота</label>
          <input id="tg-token" aria-describedby="tg-token-hint" className="input input--sm" type="password" autoComplete="off" ref={token} required />
          <p id="tg-token-hint" className="setfield__hint">Токен даёт доступ к боту. Никому его не отправляйте. SWEEP сохранит его на этом ПК в зашифрованном виде.</p>
          <div className="setactions">
            <button className="btn btn--primary btn--sm">Сохранить и зайти</button>
            <button type="button" className="btn btn--outline btn--sm" onClick={() => setWizard(false)}>Отмена</button>
          </div>
        </form>
      )}
      {linked && (
        <>
          <strong role="status">Подключено{username ? ` · @${username}` : " · режим совместимости"}</strong>
          {phase === "legacy" && <p className="setfield__hint">Подключён канал уведомлений. Для команд бота и мини-приложения требуется персональный бот.</p>}
          <p className="setfield__hint">Нажмите «Проверить связь» и откройте чат бота на телефоне. Если сообщение пришло, подключение работает.</p>
          <div className="setactions">
            {username && <button className="btn btn--ink btn--sm" onClick={() => openExternalUrl(`https://t.me/${username}`)}>Открыть бота</button>}
            <button className="btn btn--outline btn--sm" onClick={() => void run(async () => {
              await api.testNotification();
              setNote({ text: "Сообщение отправлено. Проверьте чат бота." });
            }, error => telegramErrorMessage("test", error))}>Проверить связь</button>
            <button className="btn btn--outline btn--sm" onClick={() => setConfirm("disconnect")}>Отключить</button>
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
          {provider === "personal" && <p className="setfield__hint">В чате отправьте <code>/help</code>, чтобы увидеть команды бота.</p>}
          {provider === "personal" && (
            <details>
              <summary>Мини-приложение в Telegram · необязательно</summary>
              <form key={status.miniAppUrl} className="setfield" onSubmit={e => {
                e.preventDefault();
                const url = String(new FormData(e.currentTarget).get("url")).trim();
                void run(async () => {
                  await api.telegramMiniApp(url || null);
                  setNote({ text: url ? "Адрес сохранён." : "Адрес удалён." });
                }, "Укажите HTTPS-адрес без параметров, фрагмента и данных входа.");
              }}>
                <p className="setfield__hint">Бот и уведомления работают без мини-приложения. Mini App позволяет открыть сам пульт внутри Telegram.</p>
                <p className="setfield__hint">Для этого нужен защищённый публичный HTTPS-адрес вашего пульта. Обычный локальный адрес не подходит.</p>
                <label className="mono-label" htmlFor="tg-url">Публичный HTTPS-адрес пульта</label>
                <input id="tg-url" className="input input--sm" name="url" type="url" pattern="https://.+" defaultValue={status.miniAppUrl ?? ""} />
                {status.miniAppUrl && <>
                  <p className="setfield__hint">Отправьте боту /app и нажмите «Открыть пульт». Если сеанс закончится, откройте пульт через бота заново.</p>
                  <p className="setfield__hint">Перед удалением адреса закройте публичный доступ к пульту.</p>
                </>}
                <button className="btn btn--outline btn--sm">Сохранить адрес</button>
              </form>
            </details>
          )}
          <details>
            <summary>Перенос данных</summary>
            <div className="setfield">
              <button className="btn btn--outline btn--sm" onClick={() => void run(api.telegramExport, "Не удалось скачать файл.")}>Скачать файл</button>
              <label htmlFor="tg-file" className="setfield__hint">Загрузить JSON для предпросмотра · до 1 МиБ</label>
              <input id="tg-file" type="file" accept=".json,application/json" onChange={e => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void load(file);
              }} />
              {preview && <>
                <p className="setfield__hint">
                  Новых поисков: {preview.report.watchlistsAdded}, пропущено: {preview.report.watchlistsSkipped}.
                  Обновятся избранное и статусы лотов: {preview.report.listingStatesApplied}, пропущено: {preview.report.listingStatesSkipped}.
                  Правила уведомлений будут заменены. {dirty && "Сначала сохраните или сбросьте правки."}
                </p>
                <button disabled={dirty} className="btn btn--primary btn--sm" onClick={() => void run(async () => {
                  await api.telegramImport(preview.file);
                  setPreview(null);
                  onImport();
                  setNote({ text: "Данные перенесены." });
                }, "Не удалось перенести данные.")}>Подтвердить импорт</button>
                <button className="btn btn--outline btn--sm" onClick={() => setPreview(null)}>Отмена</button>
              </>}
            </div>
          </details>
        </>
      )}
      {provider === "personal" && <button className="tg-remove" onClick={() => setConfirm("remove")}>Удалить конфигурацию</button>}
      {confirm && <div className="setactions">
        <span className="mono-note">{confirm === "remove" ? "Удалить сохранённый токен и привязку?" : "Отключить чат?"} Ожидающие сообщения будут пропущены.</span>
        <button className="btn btn--ink btn--sm" onClick={() => void run(async () => {
          if (confirm === "remove") await api.telegramRemoveConfiguration();
          else await api.telegramDisconnect();
          setLastExpiresAt(null);
          setConfirm(null);
          setPreview(null);
        }, "Не удалось отключить бота.")}>Подтвердить</button>
        <button className="btn btn--outline btn--sm" onClick={() => setConfirm(null)}>Отмена</button>
      </div>}
      {(busy || note) && <p role={note?.error ? "alert" : "status"} className="setfield__hint">{busy ? "Выполняется…" : note?.text}</p>}
      {provider === "personal" && status.lastError && <p role="alert" className="setfield__hint">{telegramErrorMessage("polling", status.lastError)}</p>}
    </fieldset>
  );
}
