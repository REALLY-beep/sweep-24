import { TELEGRAM_OFFICIAL_BOT_URL, TELEGRAM_OFFICIAL_BOT_USERNAME } from "../../shared/telegram";
import type { TelegramConnectionDTO } from "../../shared/telegram";
import { isTelegramMiniApp, openExternalUrl } from "../lib/telegram";

interface Props {
  status: TelegramConnectionDTO;
  refresh: () => void;
  onImport: () => void;
  dirty: boolean;
}

export function TelegramConnect({ status, refresh, onImport, dirty }: Props) {
  void status;
  void refresh;
  void onImport;
  void dirty;
  if (isTelegramMiniApp()) return null;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)) {
    return <p className="setfield__hint">Откройте SWEEP через @{TELEGRAM_OFFICIAL_BOT_USERNAME} в Telegram.</p>;
  }

  return (
    <div className="tg-connect" aria-label="Бот SWEEP в Telegram">
      <div className="setfield">
        <strong>@{TELEGRAM_OFFICIAL_BOT_USERNAME} — бот SWEEP (24)</strong>
        <p className="setfield__hint">
          Мониторинг 24/7 и Mini App работают на сервере бота. На компьютере не нужно создавать бота,
          вводить токен или держать SWEEP открытым.
        </p>
        <div className="setactions">
          <button type="button" className="btn btn--primary btn--sm" onClick={() => openExternalUrl(`${TELEGRAM_OFFICIAL_BOT_URL}?start=app`)}>
            Открыть SWEEP в Telegram
          </button>
        </div>
        <p className="mono-note">Поиски и уведомления настраиваются в меню бота и Mini App. Свяжите этот пульт с аккаунтом в блоке «Синхронизация с Telegram» ниже — поиски, настройки и отметки объявлений будут общими.</p>
      </div>
    </div>
  );
}
