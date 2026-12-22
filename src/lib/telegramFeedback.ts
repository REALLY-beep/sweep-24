import type { TelegramConnectionDTO } from "../../shared/telegram";

export function telegramPhase(
  status: Pick<TelegramConnectionDTO, "provider" | "configured" | "linked" | "pairing">,
  now: number,
  lastExpiresAt: number | null = null
) {
  if (status.provider === "legacy") return "legacy";
  if (!status.configured) return "unconfigured";
  if (status.linked) return "connected";
  const expiresAt = Math.max(status.pairing?.expiresAt ?? 0, lastExpiresAt ?? 0);
  if (!expiresAt) return "configured_not_linked";
  return expiresAt > now ? "waiting" : "expired";
}

export function telegramErrorMessage(stage: "configure" | "link" | "polling" | "test" | "mini", error?: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  switch (stage) {
    case "configure":
      return "Не удалось проверить или сохранить токен. Скопируйте его целиком из @BotFather, проверьте интернет и повторите в настольном приложении SWEEP.";
    case "link":
      return "Не удалось создать ссылку. Проверьте, не привязан ли бот к другому аккаунту, и обновите статус.";
    case "test":
      return /^Повторная проверка возможна через \d+ с$/.test(message) || error === 429
        ? "Повторную проверку можно отправить через 30 секунд."
        : "Не удалось отправить проверочное сообщение. Проверьте доступность канала.";
    case "mini":
      return error === 401
        ? "Сеанс завершён. Вернитесь в чат бота, отправьте /app и снова откройте пульт."
        : "Нет связи с пультом. Проверьте интернет и убедитесь, что компьютер с SWEEP включён.";
    case "polling":
      if (message === "Не удалось расшифровать токен")
        return "Не удалось прочитать сохранённый токен. Подключите бота заново на этом ПК.";
      if (message.startsWith("401:") || error === 401)
        return "Telegram отклонил токен. Проверьте его в @BotFather и заново настройте подключение.";
      if (message.startsWith("409:") || error === 409)
        return "Этот бот уже используется другим приложением. Остановите другой экземпляр бота или создайте отдельного бота для SWEEP.";
      if (message.startsWith("429:") || error === 429)
        return "Telegram временно ограничил запросы. SWEEP повторит попытку автоматически.";
      if (message === "Ошибка соединения с Telegram")
        return "Нет связи с Telegram. Проверьте интернет. SWEEP попробует снова.";
      return "Не удалось обновить состояние бота. Проверьте подключение к Telegram.";
  }
}
