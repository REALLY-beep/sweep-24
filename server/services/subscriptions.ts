/**
 * Подписка SWEEP (24): тариф, состояние доступа, активация/отзыв,
 * бесплатный лимит активных поисков, баны, напоминания и обслуживание.
 *
 * Источник истины по правам — таблица `subscriptions` и `user_bans`:
 * платный доступ активен только при `expires_at > now` и отсутствии бана.
 * Все проверки принимают Telegram id/scope и нормализуют его через `resolveUserId`.
 */
import { getMeta, setMeta, withTransaction, type Db } from "../db";
import {
  DAY_MS,
  FREE_MAX_ACTIVE_WATCHLISTS,
  SUBSCRIPTION_TARIFF_META_KEY,
  SUBSCRIPTION_TARIFF_UPDATED_META_KEY,
  mergeTariffSettings,
  normalizeTariffSettings,
  type SubscriptionFeaturesDTO,
  type SubscriptionInfoDTO,
  type SubscriptionPlan,
  type SubscriptionStateDTO,
  type TariffSettings,
  type UsdtInvoiceDTO
} from "../../shared/subscription";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { DEFAULT_PROFILE_ID, isTelegramUserId, resolveUserId } from "./profiles";
import { getSubscriptionMirror } from "./subscriptionMirror";
import { bumpSyncRevision } from "./syncRevision";

export interface SubscriptionRecord {
  userId: string;
  startedAt: number;
  expiresAt: number;
  lastPaymentId: number | null;
  updatedAt: number;
}

export interface UserBanRecord {
  userId: string;
  reason: string;
  bannedAt: number;
  bannedBy: string | null;
}

export interface TariffSaveResult {
  ok: true;
  settings: TariffSettings;
  changed: (keyof TariffSettings)[];
}

function rowsToSubscription(row: {
  user_id: string;
  started_at: number;
  expires_at: number;
  last_payment_id: number | null;
  updated_at: number;
}): SubscriptionRecord {
  return {
    userId: row.user_id,
    startedAt: Number(row.started_at),
    expiresAt: Number(row.expires_at),
    lastPaymentId: row.last_payment_id == null ? null : Number(row.last_payment_id),
    updatedAt: Number(row.updated_at)
  };
}

/** Telegram id владельца бота из meta или null, если ещё не настроен. */
export function getOwnerUserId(db: Db): string | null {
  const owner = getMeta(db, K.owner);
  return owner && isTelegramUserId(owner) ? owner : null;
}

/** Является ли Telegram-идентичность запроса владельцем (администратором). */
export function isAdminTelegramUser(db: Db, telegramUserId?: string | null): boolean {
  const owner = getOwnerUserId(db);
  return Boolean(owner && telegramUserId && owner === telegramUserId);
}

/** Telegram id для уведомлений/платежей по scope: владелец для `default`, иначе сам scope. */
export function telegramIdForScope(db: Db, userId?: string | number | null): string | null {
  const scope = resolveUserId(db, userId);
  if (scope === DEFAULT_PROFILE_ID) return getOwnerUserId(db);
  return isTelegramUserId(scope) ? scope : null;
}

/** Текущие настройки тарифа (повреждённый JSON заменяется дефолтами). */
export function getTariffSettings(db: Db): TariffSettings {
  const raw = getMeta(db, SUBSCRIPTION_TARIFF_META_KEY);
  if (!raw) return normalizeTariffSettings(null);
  try {
    return normalizeTariffSettings(JSON.parse(raw));
  } catch {
    return normalizeTariffSettings(null);
  }
}

export function getTariffUpdatedAt(db: Db): number | null {
  const raw = Number(getMeta(db, SUBSCRIPTION_TARIFF_UPDATED_META_KEY));
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null;
}

/**
 * Проверяет и сохраняет изменения тарифа. Неизвестные поля и неверные значения
 * отклоняются без записи; пустой по смыслу патч не меняет дату обновления.
 */
export function saveTariffSettings(
  db: Db,
  patch: unknown,
  now: number = Date.now()
): TariffSaveResult | { ok: false; error: string } {
  const current = getTariffSettings(db);
  const merged = mergeTariffSettings(current, patch);
  if (!merged.ok) return merged;
  const changed = (Object.keys(patch as Record<string, unknown>) as (keyof TariffSettings)[]).filter(
    (key) => merged.settings[key] !== current[key]
  );
  if (changed.length > 0) {
    const cancelUsdt = changed.some(
      (field) => field === "usdtAddress" || field === "usdtAmount" || field === "durationDays"
    );
    withTransaction(db, () => {
      setMeta(db, SUBSCRIPTION_TARIFF_META_KEY, JSON.stringify(merged.settings));
      setMeta(db, SUBSCRIPTION_TARIFF_UPDATED_META_KEY, String(Math.trunc(now)));
      if (cancelUsdt) {
        db.prepare(
          `UPDATE payments SET status = 'cancelled', updated_at = ?,
             note = COALESCE(note, 'Реквизиты или стоимость USDT изменились — создайте новый счёт')
           WHERE provider = 'usdt' AND status = 'pending'`
        ).run(Math.trunc(now));
      }
    });
  }
  return { ok: true, settings: merged.settings, changed };
}

/** Прямая запись тарифа (миграции/тесты); значения нормализуются. */
export function writeTariffSettings(db: Db, settings: Partial<TariffSettings>, now: number = Date.now()): TariffSettings {
  const next = normalizeTariffSettings({ ...getTariffSettings(db), ...settings });
  setMeta(db, SUBSCRIPTION_TARIFF_META_KEY, JSON.stringify(next));
  setMeta(db, SUBSCRIPTION_TARIFF_UPDATED_META_KEY, String(Math.trunc(now)));
  return next;
}

export function getSubscriptionRecord(db: Db, userId?: string | number | null): SubscriptionRecord | null {
  const scope = resolveUserId(db, userId);
  const row = db
    .prepare("SELECT user_id, started_at, expires_at, last_payment_id, updated_at FROM subscriptions WHERE user_id = ?")
    .get(scope) as
    | { user_id: string; started_at: number; expires_at: number; last_payment_id: number | null; updated_at: number }
    | undefined;
  return row ? rowsToSubscription(row) : null;
}

export function getUserBan(db: Db, userId?: string | number | null): UserBanRecord | null {
  const scope = resolveUserId(db, userId);
  const row = db
    .prepare("SELECT user_id, reason, banned_at, banned_by FROM user_bans WHERE user_id = ?")
    .get(scope) as { user_id: string; reason: string; banned_at: number; banned_by: string | null } | undefined;
  return row
    ? { userId: row.user_id, reason: row.reason, bannedAt: Number(row.banned_at), bannedBy: row.banned_by ?? null }
    : null;
}

/**
 * Активна ли платная подписка профиля прямо сейчас (с учётом бана и срока).
 *
 * Для `default` при привязанном к серверу пульте источник истины — зеркало
 * серверной подписки (см. `subscriptionMirror.ts`): оплата оформляется в
 * Telegram и хранится в базе сервера. Без зеркала используется локальная запись.
 */
export function isPaidActive(db: Db, userId?: string | number | null, now: number = Date.now()): boolean {
  const scope = resolveUserId(db, userId);
  if (scope === DEFAULT_PROFILE_ID) {
    const mirror = getSubscriptionMirror(db);
    if (mirror) {
      return !mirror.banned && mirror.expiresAt !== null && mirror.expiresAt > now;
    }
  }
  if (db.prepare("SELECT 1 AS x FROM user_bans WHERE user_id = ? LIMIT 1").get(scope)) return false;
  const row = db.prepare("SELECT expires_at FROM subscriptions WHERE user_id = ?").get(scope) as
    | { expires_at: number }
    | undefined;
  return Boolean(row && Number(row.expires_at) > now);
}

function subscriptionFeatures(paid: boolean): SubscriptionFeaturesDTO {
  return {
    unlimitedWatchlists: paid,
    sync: paid,
    telegramNotifications: paid,
    digest: paid,
    fastMode: paid
  };
}

function countWatchlists(db: Db, scope: string): { active: number; total: number } {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS active
       FROM watchlists WHERE user_id = ?`
    )
    .get(scope) as { total: number; active: number };
  return { active: Number(row.active), total: Number(row.total) };
}

/**
 * Полное состояние подписки профиля для витрины и проверок прав.
 * Для `default` с зеркалом серверной подписки срок, бан и тариф берутся из зеркала.
 */
export function getSubscriptionState(db: Db, userId?: string | number | null, now: number = Date.now()): SubscriptionStateDTO {
  const scope = resolveUserId(db, userId);
  const mirror = scope === DEFAULT_PROFILE_ID ? getSubscriptionMirror(db) : null;
  const ban = mirror ? null : getUserBan(db, scope);
  const sub = mirror ? null : getSubscriptionRecord(db, scope);
  const banned = mirror ? mirror.banned : Boolean(ban);
  const banReason = mirror ? mirror.banReason : (ban?.reason ?? null);
  const startedAt = mirror ? mirror.startedAt : (sub?.startedAt ?? null);
  const expiresAt = mirror ? mirror.expiresAt : (sub?.expiresAt ?? null);
  const paid = !banned && expiresAt !== null && expiresAt > now;
  const remainingMs = paid && expiresAt !== null ? Math.max(0, expiresAt - now) : 0;
  const daysLeft = paid ? Math.max(1, Math.ceil(remainingMs / DAY_MS)) : 0;
  const counts = countWatchlists(db, scope);
  const tariff = mirror ? mirror.tariff : getTariffSettings(db);
  const plan: SubscriptionPlan = paid ? "paid" : "free";
  return {
    plan,
    active: paid,
    banned,
    banReason,
    startedAt,
    expiresAt,
    remainingMs,
    daysLeft,
    price: {
      stars: tariff.starsAmount,
      kzt: tariff.kaspiAmountKzt,
      usdt: tariff.usdtAmount,
      durationDays: tariff.durationDays
    },
    tariff,
    limits: {
      maxActiveWatchlists: paid ? null : FREE_MAX_ACTIVE_WATCHLISTS,
      activeWatchlists: counts.active,
      totalWatchlists: counts.total
    },
    features: subscriptionFeatures(paid)
  };
}

export function getSubscriptionInfo(
  db: Db,
  userId?: string | number | null,
  opts: { isAdmin?: boolean; now?: number; usdtInvoice?: UsdtInvoiceDTO | null } = {}
): SubscriptionInfoDTO {
  return {
    ...getSubscriptionState(db, userId, opts.now),
    isAdmin: Boolean(opts.isAdmin),
    usdtInvoice: opts.usdtInvoice ?? null
  };
}

/** Текущий pending-счёт USDT профиля (самый свежий) или null. */
export function getPendingUsdtInvoice(
  db: Db,
  userId?: string | number | null
): UsdtInvoiceDTO | null {
  const scope = resolveUserId(db, userId);
  const row = db
    .prepare(
      `SELECT id, amount, days, invoice_payload, created_at FROM payments
       WHERE user_id = ? AND provider = 'usdt' AND status = 'pending' AND invoice_payload IS NOT NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(scope) as
    | { id: number; amount: number; days: number; invoice_payload: string; created_at: number }
    | undefined;
  if (!row) return null;
  const tariff = getTariffSettings(db);
  return {
    paymentId: Number(row.id),
    amount: Number(row.amount),
    currency: "USDT",
    days: Number(row.days),
    address: tariff.usdtAddress,
    memo: row.invoice_payload,
    createdAt: Number(row.created_at)
  };
}

/**
 * Продлевает подписку на `days` дней от max(now, текущий expires_at).
 * Возвращает границы периода; вызывающий код обычно в той же транзакции
 * помечает платёж одобренным.
 */
export function activateSubscription(
  db: Db,
  userId: string | number | null | undefined,
  days: number,
  opts: { paymentId?: number | null; now?: number } = {}
): { startedAt: number; expiresAt: number; previousExpiresAt: number | null; extended: boolean } {
  const scope = resolveUserId(db, userId);
  const now = opts.now ?? Date.now();
  const safeDays = Number.isFinite(days) ? Math.max(1, Math.floor(days)) : 0;
  if (safeDays <= 0) throw new Error("Некорректная длительность подписки");
  return withTransaction(db, () => {
    const existing = getSubscriptionRecord(db, scope);
    const extended = Boolean(existing && existing.expiresAt > now);
    const startedAt = extended && existing ? existing.startedAt : now;
    const expiresAt = (extended && existing ? existing.expiresAt : now) + safeDays * DAY_MS;
    db.prepare(
      `INSERT INTO subscriptions(user_id, started_at, expires_at, last_payment_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         started_at = excluded.started_at,
         expires_at = excluded.expires_at,
         last_payment_id = COALESCE(excluded.last_payment_id, subscriptions.last_payment_id),
         updated_at = excluded.updated_at`
    ).run(scope, startedAt, expiresAt, opts.paymentId ?? null, now);
    return { startedAt, expiresAt, previousExpiresAt: existing?.expiresAt ?? null, extended };
  });
}

/** Мгновенно завершает подписку (отзыв администратором); запись сохраняется для истории. */
export function expireSubscriptionNow(db: Db, userId?: string | number | null, now: number = Date.now()): boolean {
  const scope = resolveUserId(db, userId);
  const existing = getSubscriptionRecord(db, scope);
  if (!existing) return false;
  if (existing.expiresAt <= now) return false;
  db.prepare("UPDATE subscriptions SET expires_at = ?, updated_at = ? WHERE user_id = ?").run(now, now, scope);
  return true;
}

/** Переводит pending-уведомления пользователя в skipped (платный канал недоступен). */
export function skipPendingNotificationsForUser(
  db: Db,
  userId?: string | number | null,
  reason: string = "Требуется активная подписка SWEEP (24)"
): number {
  const scope = resolveUserId(db, userId);
  const res = db
    .prepare(
      `UPDATE notifications SET status = 'skipped', error = COALESCE(error, ?)
       WHERE user_id = ? AND status = 'pending'`
    )
    .run(reason.slice(0, 200), scope);
  return Number(res.changes);
}

export interface ReconcileResult {
  /** Бесплатный тариф (платный доступ не активен). */
  free: boolean;
  /** id поисков, поставленных на паузу из-за лимита. */
  pausedIds: number[];
}

/**
 * Приводит активные поиски профиля к лимиту бесплатного тарифа: сохраняет самый
 * новый активный поиск (created_at DESC, id DESC), остальные ставит на паузу.
 * Для платного профиля ничего не делает. Изменения отмечаются в ревизии синка.
 */
export function reconcileWatchlistLimit(
  db: Db,
  userId?: string | number | null,
  now: number = Date.now(),
  opts: { bumpRevision?: boolean } = {}
): ReconcileResult {
  const scope = resolveUserId(db, userId);
  if (isPaidActive(db, scope, now)) return { free: false, pausedIds: [] };
  const rows = db
    .prepare("SELECT id FROM watchlists WHERE user_id = ? AND active = 1 ORDER BY created_at DESC, id DESC")
    .all(scope) as unknown as { id: number }[];
  if (rows.length <= FREE_MAX_ACTIVE_WATCHLISTS) return { free: true, pausedIds: [] };
  const pausedIds = rows.slice(FREE_MAX_ACTIVE_WATCHLISTS).map((r) => Number(r.id));
  withTransaction(db, () => {
    const pause = db.prepare("UPDATE watchlists SET active = 0, updated_at = ? WHERE id = ? AND user_id = ? AND active = 1");
    let changed = 0;
    for (const id of pausedIds) changed += Number(pause.run(now, id, scope).changes);
    if (changed > 0 && opts.bumpRevision !== false) bumpSyncRevision(db, scope);
  });
  return { free: true, pausedIds };
}

/** Проходит по всем профилям с несколькими активными поисками и применяет лимит. */
export function reconcileAllWatchlistLimits(db: Db, now: number = Date.now()): number {
  const scopes = db
    .prepare("SELECT user_id FROM watchlists WHERE active = 1 GROUP BY user_id HAVING COUNT(*) > ?")
    .all(FREE_MAX_ACTIVE_WATCHLISTS) as unknown as { user_id: string }[];
  let paused = 0;
  for (const row of scopes) {
    paused += reconcileWatchlistLimit(db, row.user_id, now).pausedIds.length;
  }
  return paused;
}

/**
 * Периодическое обслуживание подписок: после истечения срока/бана отключает
 * платные каналы — лишние активные поиски ставятся на паузу, ожидающие
 * уведомления переводятся в skipped. Идемпотентно, вызывается на старте и по таймеру.
 */
export function runSubscriptionMaintenance(
  db: Db,
  now: number = Date.now()
): { pausedWatchlists: number; skippedNotifications: number } {
  const pausedWatchlists = reconcileAllWatchlistLimits(db, now);
  let skippedNotifications = 0;
  const pendingUsers = db
    .prepare("SELECT DISTINCT user_id FROM notifications WHERE status = 'pending'")
    .all() as unknown as { user_id: string }[];
  for (const row of pendingUsers) {
    if (isPaidActive(db, row.user_id, now)) continue;
    skippedNotifications += skipPendingNotificationsForUser(db, row.user_id);
  }
  return { pausedWatchlists, skippedNotifications };
}

/** Полное отключение платных функций профиля после отзыва/бана/истечения. */
export function enforceSubscriptionLimits(
  db: Db,
  userId?: string | number | null,
  now: number = Date.now()
): { pausedIds: number[]; skippedNotifications: number } {
  const scope = resolveUserId(db, userId);
  const reconcile = reconcileWatchlistLimit(db, scope, now);
  const skippedNotifications = isPaidActive(db, scope, now) ? 0 : skipPendingNotificationsForUser(db, scope);
  return { pausedIds: reconcile.pausedIds, skippedNotifications };
}

export interface BanUserOptions {
  reason?: string | null;
  bannedBy?: string | null;
  now?: number;
}

/** Бан профиля: отключает платный доступ, отменяет pending-платежи и применяет лимит free. */
export function banUser(
  db: Db,
  userId: string | number,
  opts: BanUserOptions = {}
): { userId: string; banned: boolean; pausedIds: number[]; skippedNotifications: number } {
  const scope = resolveUserId(db, userId);
  const now = opts.now ?? Date.now();
  const rawReason = typeof opts.reason === "string" ? opts.reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
  const reason = (rawReason || "Нарушение правил оплаты").slice(0, 300);
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO user_bans(user_id, reason, banned_at, banned_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         reason = excluded.reason,
         banned_at = CASE WHEN user_bans.banned_at > excluded.banned_at THEN user_bans.banned_at ELSE excluded.banned_at END,
         banned_by = COALESCE(excluded.banned_by, user_bans.banned_by)`
    ).run(scope, reason, Math.trunc(now), opts.bannedBy ?? null);
    db.prepare(
      "UPDATE payments SET status = 'cancelled', updated_at = ?, note = COALESCE(note, ?) WHERE user_id = ? AND status = 'pending'"
    ).run(Math.trunc(now), "Пользователь забанен", scope);
  });
  const enforced = enforceSubscriptionLimits(db, scope, now);
  return { userId: scope, banned: true, ...enforced };
}

export function unbanUser(db: Db, userId: string | number): boolean {
  const scope = resolveUserId(db, userId);
  const res = db.prepare("DELETE FROM user_bans WHERE user_id = ?").run(scope);
  return Number(res.changes) > 0;
}

export interface DueSubscriptionReminder {
  /** Ключ профиля (`default` для владельца/ПК или числовой Telegram id). */
  userId: string;
  /** Числовой Telegram id получателя сообщения. */
  telegramUserId: string;
  username: string | null;
  firstName: string | null;
  expiresAt: number;
  /** Сколько дней осталось (минимум 1). */
  daysLeft: number;
  periodEnd: number;
}

/**
 * Напоминания об окончании подписки: активные, не забаненные профили, которым
 * осталось не больше `reminderDaysBefore` дней и по этому периоду ещё не писали.
 */
export function getDueSubscriptionReminders(db: Db, now: number = Date.now()): DueSubscriptionReminder[] {
  const tariff = getTariffSettings(db);
  if (tariff.reminderDaysBefore <= 0) return [];
  const until = now + tariff.reminderDaysBefore * DAY_MS;
  const rows = db
    .prepare(
      `SELECT s.user_id AS userId, s.expires_at AS expiresAt
       FROM subscriptions s
       WHERE s.expires_at > ? AND s.expires_at <= ?
         AND NOT EXISTS (SELECT 1 FROM user_bans b WHERE b.user_id = s.user_id)
         AND NOT EXISTS (
           SELECT 1 FROM subscription_reminders r WHERE r.user_id = s.user_id AND r.period_end = s.expires_at
         )
       ORDER BY s.expires_at ASC, s.user_id ASC`
    )
    .all(now, until) as unknown as { userId: string; expiresAt: number }[];
  const out: DueSubscriptionReminder[] = [];
  for (const row of rows) {
    const telegramUserId = telegramIdForScope(db, row.userId);
    if (!telegramUserId) continue;
    const profile = db
      .prepare("SELECT username, first_name AS firstName FROM user_profiles WHERE user_id = ?")
      .get(telegramUserId) as { username: string | null; firstName: string | null } | undefined;
    const expiresAt = Number(row.expiresAt);
    out.push({
      userId: row.userId,
      telegramUserId,
      username: profile?.username ?? null,
      firstName: profile?.firstName ?? null,
      expiresAt,
      daysLeft: Math.max(1, Math.ceil((expiresAt - now) / DAY_MS)),
      periodEnd: expiresAt
    });
  }
  return out;
}

/** Отмечает, что напоминание по периоду `periodEnd` отправлено. */
export function markSubscriptionReminderSent(
  db: Db,
  userId: string | number,
  periodEnd: number,
  now: number = Date.now()
): void {
  const scope = resolveUserId(db, userId);
  db.prepare(
    "INSERT OR IGNORE INTO subscription_reminders(user_id, period_end, sent_at) VALUES (?, ?, ?)"
  ).run(scope, Math.trunc(periodEnd), Math.trunc(now));
}

/** Количество отправленных напоминаний (для статистики админки). */
export function countSubscriptionReminders(db: Db): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM subscription_reminders").get() as { n: number };
  return Number(row.n);
}
