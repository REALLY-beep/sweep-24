import type { NotificationSettings } from "./notifications";
import type { ListingStatus } from "./types";

export const TELEGRAM_OFFICIAL_BOT_USERNAME = "sweep24_kz_bot";
export const TELEGRAM_OFFICIAL_BOT_URL = `https://t.me/${TELEGRAM_OFFICIAL_BOT_USERNAME}`;
/** Deep link: открывает бота и сразу присылает счёт Telegram Stars. */
export const TELEGRAM_OFFICIAL_BOT_STARS_URL = `${TELEGRAM_OFFICIAL_BOT_URL}?start=stars`;
export const TELEGRAM_PAIRING_TTL_MS = 10 * 60_000;
export const TELEGRAM_TRANSFER_MAX_BYTES = 1_048_576;
/** Допустимое опережение часов устройства при проверке auth_date (сек). */
export const TELEGRAM_MINI_AUTH_CLOCK_SKEW_SEC = 300;
/** Сессия Mini App, выданная после проверки initData; продлевается при каждом запросе. */
export const TELEGRAM_MINI_SESSION_TTL_SEC = 12 * 3600;
export const TELEGRAM_META = {
  provider: "telegram.provider", token: "telegram.token_cipher", botId: "telegram.bot_id",
  username: "telegram.username", owner: "telegram.owner_user_id", chat: "telegram.chat_id",
  hash: "telegram.link_hash", expires: "telegram.link_expires_at", linked: "telegram.linked_at",
  mini: "telegram.mini_app_url", offset: "telegram.offset:", error: "telegram.last_error",
  preview: "telegram.import_preview", input: "telegram.bot_input", screen: "telegram.screen_message"
} as const;

export interface TelegramPairingDTO {
  expiresAt: number;
}

export interface TelegramLinkDTO extends TelegramPairingDTO {
  url: string;
}

export interface TelegramConnectionDTO {
  provider: "personal" | "legacy" | "disabled";
  configured: boolean;
  linked: boolean;
  username: string | null;
  linkedAt: number | null;
  pairing: TelegramPairingDTO | null;
  miniAppUrl: string | null;
  lastError: string | null;
}

export interface TelegramTransferFile {
  format: "sweep-transfer";
  version: 1;
  exportedAt: number;
  mode: "demo" | "olx";
  watchlists: {
    query: string;
    name: string | null;
    active: boolean;
    notify: boolean;
    minDiscountPct: number | null;
  }[];
  notificationSettings: NotificationSettings;
  listingStates: { source: string; externalId: string; favorite: boolean; status: ListingStatus }[];
}
