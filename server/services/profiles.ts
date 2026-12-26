import { TELEGRAM_META as K } from "../../shared/telegram";
import { NOTIFICATION_LAST_DIGEST_META_KEY, NOTIFICATION_SETTINGS_META_KEY, NOTIFICATION_SETTINGS_UPDATED_META_KEY } from "../../shared/notifications";
import { getMeta, setMeta, type Db } from "../db";

/**
 * Локальный профиль-владелец. С ним работают API с компьютера и Telegram-владелец
 * (его Telegram id отображается в этот ключ, чтобы старые данные остались доступны).
 * Остальные пользователи получают собственный ключ — свой Telegram user_id.
 */
export const DEFAULT_PROFILE_ID = "default";

export interface TelegramProfile {
  userId: string;
  chatId: string;
  username: string | null;
  firstName: string | null;
  createdAt: number;
  lastSeenAt: number;
}

export interface ProfileInfo {
  chatId?: string | number | null;
  username?: string | null;
  firstName?: string | null;
}

export function isTelegramUserId(value: string): boolean {
  return /^[1-9]\d{0,15}$/.test(value);
}

/**
 * Ключ данных пользователя. Владелец Telegram и локальный пульт используют общий
 * профиль "default"; остальные — собственный числовой Telegram id.
 */
export function resolveUserId(db: Db, userId?: string | number | null): string {
  if (userId == null || userId === "") return DEFAULT_PROFILE_ID;
  const raw = String(userId).trim();
  if (!raw || raw === DEFAULT_PROFILE_ID) return DEFAULT_PROFILE_ID;
  const owner = getMeta(db, K.owner);
  return owner && raw === owner ? DEFAULT_PROFILE_ID : raw;
}

export function isDefaultUser(db: Db, userId?: string | number | null): boolean {
  return resolveUserId(db, userId) === DEFAULT_PROFILE_ID;
}

export function getUserProfile(db: Db, telegramUserId: string): TelegramProfile | null {
  if (!isTelegramUserId(telegramUserId)) return null;
  const row = db
    .prepare(
      `SELECT user_id AS userId, chat_id AS chatId, username, first_name AS firstName,
              created_at AS createdAt, last_seen_at AS lastSeenAt
       FROM user_profiles WHERE user_id = ?`
    )
    .get(telegramUserId) as TelegramProfile | undefined;
  return row ?? null;
}

/** Создаёт или обновляет профиль Telegram-пользователя (без привязки к ПК-приложению). */
export function ensureUserProfile(
  db: Db,
  telegramUserId: string,
  info: ProfileInfo = {},
  now: number = Date.now()
): TelegramProfile {
  if (!isTelegramUserId(telegramUserId)) throw new Error("Некорректный Telegram id");
  const chatId = info.chatId == null ? "" : String(info.chatId);
  // Бот работает только в личных чатах, где chat_id совпадает с user_id.
  if (chatId && chatId !== telegramUserId) throw new Error("Некорректный чат Telegram");
  const username = info.username?.trim() || null;
  const firstName = info.firstName?.trim() || null;
  db.prepare(
    `INSERT INTO user_profiles(user_id, chat_id, username, first_name, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       chat_id = COALESCE(NULLIF(excluded.chat_id, ''), user_profiles.chat_id),
       username = COALESCE(excluded.username, user_profiles.username),
       first_name = COALESCE(excluded.first_name, user_profiles.first_name),
       last_seen_at = MAX(user_profiles.last_seen_at, excluded.last_seen_at)`
  ).run(telegramUserId, chatId, username, firstName, now, now);
  return getUserProfile(db, telegramUserId)!;
}

/**
 * Если пользователь пользовался ботом до привязки как владелец, его данные
 * лежат под числовым id. При назначении владельцем переносим их в общий профиль "default".
 */
export function mergeUserIntoDefaultProfile(db: Db, telegramUserId: string): void {
  if (!isTelegramUserId(telegramUserId)) return;
  const settings = getMeta(db, `${NOTIFICATION_SETTINGS_META_KEY}:${telegramUserId}`);
  if (settings && !getMeta(db, NOTIFICATION_SETTINGS_META_KEY)) {
    setMeta(db, NOTIFICATION_SETTINGS_META_KEY, settings);
    const updatedAt = getMeta(db, `${NOTIFICATION_SETTINGS_UPDATED_META_KEY}:${telegramUserId}`);
    if (updatedAt !== null) setMeta(db, NOTIFICATION_SETTINGS_UPDATED_META_KEY, updatedAt);
  }
  const lastDigest = Number(getMeta(db, `${NOTIFICATION_LAST_DIGEST_META_KEY}:${telegramUserId}`));
  if (lastDigest > Number(getMeta(db, NOTIFICATION_LAST_DIGEST_META_KEY))) {
    setMeta(db, NOTIFICATION_LAST_DIGEST_META_KEY, String(lastDigest));
  }

  db.prepare("UPDATE watchlists SET user_id = ? WHERE user_id = ?").run(DEFAULT_PROFILE_ID, telegramUserId);
  // Для одного лота оставляем уже отправленную запись или ожидающую доставки.
  db.prepare(`DELETE FROM notifications AS owner WHERE owner.user_id = ? AND EXISTS (
    SELECT 1 FROM notifications incoming WHERE incoming.user_id = ? AND incoming.listing_id = owner.listing_id
      AND owner.status != 'sent' AND (incoming.status = 'sent' OR
        (incoming.status = 'pending' AND owner.status != 'pending'))
  )`).run(DEFAULT_PROFILE_ID, telegramUserId);
  db.prepare(`DELETE FROM notifications AS incoming WHERE incoming.user_id = ? AND EXISTS (
    SELECT 1 FROM notifications owner WHERE owner.user_id = ? AND owner.listing_id = incoming.listing_id
  )`).run(telegramUserId, DEFAULT_PROFILE_ID);
  db.prepare("UPDATE notifications SET user_id = ?, dedupe_key = listing_id WHERE user_id = ?")
    .run(DEFAULT_PROFILE_ID, telegramUserId);

  // Отметки объявлений переносим в legacy-колонки listings, удаляя персональные строки.
  const states = db
    .prepare("SELECT listing_id AS listingId, favorite, status, updated_at AS updatedAt FROM user_listing_states WHERE user_id = ?")
    .all(telegramUserId) as unknown as { listingId: string; favorite: number; status: string; updatedAt: number }[];
  const update = db.prepare("UPDATE listings SET favorite = ?, status = ?, state_updated_at = ? WHERE id = ?");
  for (const state of states) update.run(state.favorite, state.status, state.updatedAt, state.listingId);
  db.prepare("DELETE FROM user_listing_states WHERE user_id = ?").run(telegramUserId);
  db.prepare("DELETE FROM meta WHERE key IN (?, ?, ?, ?, ?, ?)").run(
    `${K.preview}:${telegramUserId}`, `${K.input}:${telegramUserId}`, `${K.screen}:${telegramUserId}`,
    `${NOTIFICATION_SETTINGS_META_KEY}:${telegramUserId}`, `${NOTIFICATION_LAST_DIGEST_META_KEY}:${telegramUserId}`,
    `${NOTIFICATION_SETTINGS_UPDATED_META_KEY}:${telegramUserId}`
  );
}

/** Все Telegram-пользователи, запускавшие бота (для диагностики и рассылок). */
export function listUserProfiles(db: Db): TelegramProfile[] {
  return db
    .prepare(
      `SELECT user_id AS userId, chat_id AS chatId, username, first_name AS firstName,
              created_at AS createdAt, last_seen_at AS lastSeenAt
       FROM user_profiles ORDER BY created_at ASC, user_id ASC`
    )
    .all() as unknown as TelegramProfile[];
}
