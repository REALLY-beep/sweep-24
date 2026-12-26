import type { Db } from "../db";
import { getMeta, setMeta, withTransaction } from "../db";
import {
  NOTIFICATION_LAST_DIGEST_META_KEY,
  NOTIFICATION_LIMITS,
  NOTIFICATION_RETRY_DELAYS_MS,
  NOTIFICATION_SETTINGS_META_KEY,
  NOTIFICATION_SETTINGS_UPDATED_META_KEY,
  isQuietHours,
  mergeNotificationSettings,
  notificationPriority,
  parseNotificationSettings,
  passesCity,
  passesDiscountThreshold,
  passesNotificationFilter,
  passesPriceRange,
  type NotificationPriority,
  type NotificationSettings,
  type NotificationStateDTO,
  type NotificationStatusDTO
} from "../../shared/notifications";
import {
  buildListingReportNotificationMarkup,
  formatAlertMessage,
  formatDigestLine,
  formatPriceDropDigestLine,
  formatPriceDropMessage,
  formatTestMessage,
  listingReportMenuCallback,
  sendTelegramMessage,
  resolveTelegramTarget,
  type TelegramInlineKeyboard,
  type TelegramMode,
  type TelegramSendResult
} from "../domain/telegram";
import type { SecretCipher } from "./telegramConnection";
import { isDefaultUser, resolveUserId } from "./profiles";
import { isPaidActive, skipPendingNotificationsForUser } from "./subscriptions";

const DAY = 24 * 3600 * 1000;

function settingsKey(db: Db, userId?: string | number | null): string {
  const scope = resolveUserId(db, userId);
  return isDefaultUser(db, scope) ? NOTIFICATION_SETTINGS_META_KEY : `${NOTIFICATION_SETTINGS_META_KEY}:${scope}`;
}

function lastDigestKey(db: Db, userId?: string | number | null): string {
  const scope = resolveUserId(db, userId);
  return isDefaultUser(db, scope) ? NOTIFICATION_LAST_DIGEST_META_KEY : `${NOTIFICATION_LAST_DIGEST_META_KEY}:${scope}`;
}

export interface NotificationRow {
  id: number;
  user_id: string;
  dedupe_key: string;
  listing_id: string;
  kind: string;
  priority: number;
  status: string;
  attempts: number;
  next_attempt_at: number;
  created_at: number;
  sent_at: number | null;
  text: string;
  digest_line: string;
  error: string | null;
  watchlist_ids: string;
  discount_pct: number | null;
  source: string;
}

export interface ListingNotificationSnapshot {
  id: string;
  title: string;
  price: number;
  city: string;
  discountPct: number | null;
  verdict: string;
  score: number | null;
  url: string;
  source: string;
}

function cloneDefaults(): NotificationSettings {
  return parseNotificationSettings(null);
}

/** Текущие настройки уведомлений пользователя; повреждённый JSON заменяется дефолтами. */
export function getNotificationSettings(db: Db, userId?: string | number | null): NotificationSettings {
  const raw = getMeta(db, settingsKey(db, userId));
  if (!raw) return cloneDefaults();
  try {
    return parseNotificationSettings(JSON.parse(raw));
  } catch {
    return cloneDefaults();
  }
}

function settingsUpdatedAtKey(db: Db, userId?: string | number | null): string {
  const scope = resolveUserId(db, userId);
  return isDefaultUser(db, scope)
    ? NOTIFICATION_SETTINGS_UPDATED_META_KEY
    : `${NOTIFICATION_SETTINGS_UPDATED_META_KEY}:${scope}`;
}

/** Время последнего сохранения настроек уведомлений (0 — ни разу не сохранялись). */
export function getNotificationSettingsUpdatedAt(db: Db, userId?: string | number | null): number {
  const raw = Number(getMeta(db, settingsUpdatedAtKey(db, userId)));
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

export function saveNotificationSettings(
  db: Db,
  settings: NotificationSettings,
  userId?: string | number | null,
  updatedAt: number = Date.now()
): void {
  setMeta(db, settingsKey(db, userId), JSON.stringify(settings));
  const stamp = Number.isFinite(updatedAt) && updatedAt >= 0 ? Math.trunc(updatedAt) : Date.now();
  setMeta(db, settingsUpdatedAtKey(db, userId), String(stamp));
}

export function patchNotificationSettings(
  db: Db,
  patch: unknown,
  userId?: string | number | null,
  now: number = Date.now()
): { ok: true; settings: NotificationSettings } | { ok: false; error: string } {
  const current = getNotificationSettings(db, userId);
  const merged = mergeNotificationSettings(current, patch);
  if (!merged.ok) return merged;
  saveNotificationSettings(db, merged.settings, userId, now);
  return merged;
}

export function getNotificationStatus(
  db: Db,
  mode: TelegramMode,
  now: number = Date.now(),
  secretCipher?: SecretCipher,
  userId?: string | number | null
): NotificationStatusDTO {
  const scope = resolveUserId(db, userId);
  const settings = getNotificationSettings(db, scope);
  const count = (sql: string, ...args: (string | number)[]): number =>
    Number((db.prepare(sql).get(...args) as { n: number }).n);
  const configured = !!resolveTelegramTarget(db, mode, secretCipher, scope);
  // Очередь и её ошибки относятся только к локально настроенному каналу:
  // после отключения или удаления бота старые failed-записи не должны висеть в статусе.
  const pending = count("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND status = 'pending'", scope);
  const sent24h = count(
    "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND status = 'sent' AND sent_at >= ?",
    scope,
    now - DAY
  );
  const failed24h = configured
    ? count(
        "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND status = 'failed' AND created_at >= ?",
        scope,
        now - DAY
      )
    : 0;
  const lastSent = db
    .prepare("SELECT MAX(sent_at) AS value FROM notifications WHERE user_id = ? AND status = 'sent'")
    .get(scope) as { value: number | null };
  const nextAttempt = db
    .prepare("SELECT MIN(next_attempt_at) AS value FROM notifications WHERE user_id = ? AND status = 'pending'")
    .get(scope) as { value: number | null };
  const lastError = configured
    ? (db
        .prepare("SELECT error FROM notifications WHERE user_id = ? AND error IS NOT NULL ORDER BY id DESC LIMIT 1")
        .get(scope) as { error: string } | undefined)
    : undefined;
  return {
    configured,
    enabled: settings.enabled && configured,
    mode: settings.mode,
    quietNow: isQuietHours(settings.quietHours, now),
    pending,
    sent24h,
    failed24h,
    lastSentAt: lastSent.value == null ? null : Number(lastSent.value),
    nextAttemptAt: nextAttempt.value == null ? null : Number(nextAttempt.value),
    lastError: lastError?.error ?? null
  };
}

export function getNotificationState(
  db: Db,
  mode: TelegramMode,
  now: number = Date.now(),
  userId?: string | number | null
): NotificationStateDTO {
  return {
    settings: getNotificationSettings(db, userId),
    status: getNotificationStatus(db, mode, now, undefined, userId)
  };
}

function mergeIds(raw: string, add: number[]): number[] {
  const out = new Set<number>();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      for (const value of parsed) {
        if (typeof value === "number" && Number.isInteger(value) && value > 0) out.add(value);
      }
    }
  } catch {
    // повреждённый список заменяем новым
  }
  for (const id of add) out.add(id);
  return [...out].sort((a, b) => a - b);
}

interface QualifiedListingNotification {
  scope: string;
  demo: boolean;
  priority: NotificationPriority;
  watchlistIds: number[];
}

/**
 * Общая проверка права пользователя на внешнее уведомление по лоту:
 * включённый канал, Telegram-получатель, глобальные порог/фильтр/диапазон цены/город,
 * а также активные правила конкретных поисков (notify и личный порог скидки).
 */
function qualifyListingNotification(
  db: Db,
  listing: ListingNotificationSnapshot,
  watchlistIds: number[],
  secretCipher: SecretCipher | undefined,
  userId: string | number | null | undefined,
  now: number
): QualifiedListingNotification | null {
  if (watchlistIds.length === 0) return null;
  const scope = resolveUserId(db, userId);
  if (!isPaidActive(db, scope, now)) return null;
  const settings = getNotificationSettings(db, scope);
  if (!settings.enabled) return null;
  const demo = listing.source === "demo";
  if (!resolveTelegramTarget(db, demo ? "demo" : "olx", secretCipher, scope)) return null;
  if (!passesDiscountThreshold(listing.discountPct, settings.minDiscountPct, listing.verdict)) return null;
  if (!passesNotificationFilter(listing.verdict, settings.filter)) return null;
  if (!passesPriceRange(listing.price, settings.minPrice, settings.maxPrice)) return null;
  if (!passesCity(listing.city, settings.city)) return null;

  const placeholders = watchlistIds.map(() => "?").join(",");
  const rules = db
    .prepare(`SELECT id, notify, min_discount_pct FROM watchlists WHERE id IN (${placeholders}) AND user_id = ?`)
    .all(...watchlistIds, scope) as unknown as { id: number; notify: number; min_discount_pct: number | null }[];
  const qualified = rules
    .filter(
      (rule) =>
        Number(rule.notify) !== 0 &&
        passesDiscountThreshold(listing.discountPct, rule.min_discount_pct, listing.verdict)
    )
    .map((rule) => rule.id);
  if (qualified.length === 0) return null;
  return { scope, demo, priority: notificationPriority(listing), watchlistIds: qualified };
}

/**
 * Ставит сигнал в очередь. Одно объявление — одна запись (dedupe_key = listing.id).
 * Если второй поиск сработал по тому же лоту, пока уведомление ещё не отправлено,
 * список поисков объединяется; отправленное повторно не дублируется.
 */
export function enqueueListingNotification(
  db: Db,
  listing: ListingNotificationSnapshot,
  watchlistIds: number[],
  now: number = Date.now(),
  secretCipher?: SecretCipher,
  userId?: string | number | null
): boolean {
  const qualified = qualifyListingNotification(db, listing, watchlistIds, secretCipher, userId, now);
  if (!qualified) return false;
  const { scope, demo, priority } = qualified;
  const text = formatAlertMessage(
    {
      title: listing.title,
      price: listing.price,
      city: listing.city,
      discountPct: listing.discountPct,
      verdict: listing.verdict,
      url: listing.url,
      score: listing.score
    },
    { demo }
  );
  const digestLine = formatDigestLine(
    {
      title: listing.title,
      price: listing.price,
      city: listing.city,
      discountPct: listing.discountPct,
      verdict: listing.verdict,
      url: listing.url
    },
    { demo }
  );

  const dedupeKey = isDefaultUser(db, scope) ? listing.id : `${scope}:${listing.id}`;
  return withTransaction(db, () => {
    const existing = db
      .prepare("SELECT id, status, watchlist_ids FROM notifications WHERE dedupe_key = ?")
      .get(dedupeKey) as { id: number; status: string; watchlist_ids: string } | undefined;
    if (existing) {
      if (existing.status !== "pending") return false;
      const merged = mergeIds(existing.watchlist_ids, qualified.watchlistIds);
      db.prepare("UPDATE notifications SET watchlist_ids = ?, priority = MIN(priority, ?) WHERE id = ?").run(
        JSON.stringify(merged),
        priority,
        existing.id
      );
      return false;
    }
    db.prepare(
      `INSERT INTO notifications (
        user_id, dedupe_key, listing_id, kind, priority, status, attempts, next_attempt_at,
        created_at, sent_at, text, digest_line, error, watchlist_ids, discount_pct, source
      ) VALUES (?, ?, ?, 'alert', ?, 'pending', 0, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`
    ).run(
      scope,
      dedupeKey,
      listing.id,
      priority,
      now,
      now,
      text,
      digestLine,
      JSON.stringify(qualified.watchlistIds),
      listing.discountPct,
      listing.source
    );
    return true;
  });
}

/**
 * Ставит в очередь уведомление о снижении цены лота. Ключ дедупликации включает
 * момент и обе цены, поэтому разные снижения приходят отдельно, а повторы одного
 * и того же изменения не дублируются.
 */
export function enqueuePriceDropNotification(
  db: Db,
  listing: ListingNotificationSnapshot,
  oldPrice: number,
  watchlistIds: number[],
  now: number = Date.now(),
  secretCipher?: SecretCipher,
  userId?: string | number | null
): boolean {
  if (!(oldPrice > listing.price)) return false;
  const qualified = qualifyListingNotification(db, listing, watchlistIds, secretCipher, userId, now);
  if (!qualified) return false;
  const { scope, demo, priority } = qualified;
  const text = formatPriceDropMessage(
    {
      title: listing.title,
      oldPrice,
      price: listing.price,
      city: listing.city,
      discountPct: listing.discountPct,
      verdict: listing.verdict,
      url: listing.url,
      score: listing.score
    },
    { demo }
  );
  const digestLine = formatPriceDropDigestLine(
    {
      title: listing.title,
      oldPrice,
      price: listing.price,
      city: listing.city,
      discountPct: listing.discountPct,
      verdict: listing.verdict,
      url: listing.url
    },
    { demo }
  );
  const prefix = isDefaultUser(db, scope) ? "" : `${scope}:`;
  const dedupeKey = `${prefix}price_drop:${listing.id}:${now}:${oldPrice}:${listing.price}`;
  return withTransaction(db, () => {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO notifications (
          user_id, dedupe_key, listing_id, kind, priority, status, attempts, next_attempt_at,
          created_at, sent_at, text, digest_line, error, watchlist_ids, discount_pct, source
        ) VALUES (?, ?, ?, 'price_drop', ?, 'pending', 0, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`
      )
      .run(
        scope,
        dedupeKey,
        listing.id,
        priority,
        now,
        now,
        text,
        digestLine,
        JSON.stringify(qualified.watchlistIds),
        listing.discountPct,
        listing.source
      );
    return Number(res.changes) > 0;
  });
}

function buildDigestMessage(rows: NotificationRow[], demo: boolean, remaining: number): string {
  const header = `${demo ? "<b>DEMO</b> · " : ""}<b>SWEEP (24) · ДАЙДЖЕСТ</b> · ${rows.length} ${
    rows.length === 1 ? "сигнал" : rows.length < 5 ? "сигнала" : "сигналов"
  }`;
  const lines = [header, ""];
  for (const row of rows) lines.push(`• ${row.digest_line}`);
  if (remaining > 0) lines.push("", `<i>Ещё в очереди: ${remaining}</i>`);
  return lines.join("\n");
}

function notificationReportMarkup(row: NotificationRow): TelegramInlineKeyboard | undefined {
  if (row.kind !== "alert" && row.kind !== "price_drop") return undefined;
  return buildListingReportNotificationMarkup(row.listing_id) ?? undefined;
}

function digestReportMarkup(rows: NotificationRow[]): TelegramInlineKeyboard | undefined {
  const keyboard: TelegramInlineKeyboard = { inline_keyboard: [] };
  rows.forEach((row, index) => {
    if (row.kind !== "alert" && row.kind !== "price_drop") return;
    const callback_data = listingReportMenuCallback(row.listing_id);
    if (!callback_data) return;
    keyboard.inline_keyboard.push([
      {
        text: rows.length > 1 ? `🚩 Пожаловаться #${index + 1}` : "🚩 Пожаловаться",
        callback_data
      }
    ]);
  });
  return keyboard.inline_keyboard.length > 0 ? keyboard : undefined;
}

export interface NotificationDispatcherOptions {
  secretCipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  mode: TelegramMode;
  intervalMs?: number;
  /** Текущее состояние fast-режима: сокращает интервал тика до fastIntervalMs. */
  isFastMode?: () => boolean;
  /** Интервал тика в fast-режиме, мс (по умолчанию 2 000). */
  fastIntervalMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /** Подмена отправки для тестов; по умолчанию Telegram. */
  send?: (
    html: string,
    opts: { demo: boolean; signal?: AbortSignal; userId: string; replyMarkup?: unknown }
  ) => Promise<TelegramSendResult>;
}

export interface NotificationDispatcher {
  start: () => void;
  stop: () => void;
  /** Пересчитать интервал тика (например, после переключения fast-режима). */
  wake: () => void;
  /** Дождаться текущей отправки, не дольше timeoutMs. */
  whenIdle: (timeoutMs?: number) => Promise<void>;
  /** Ручной тик (тесты и API проверки). */
  pumpNow: () => Promise<void>;
}

function selectDue(db: Db, now: number, limit: number, userId: string): NotificationRow[] {
  return db
    .prepare(
      `SELECT * FROM notifications
       WHERE user_id = ? AND status = 'pending' AND next_attempt_at <= ?
       ORDER BY priority ASC, created_at ASC LIMIT ?`
    )
    .all(userId, now, limit) as unknown as NotificationRow[];
}

function markSent(db: Db, ids: number[], now: number): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(",");
  db.prepare(
    `UPDATE notifications SET status = 'sent', sent_at = ?, error = NULL, attempts = attempts + 1
     WHERE status = 'pending' AND id IN (${placeholders})`
  ).run(now, ...ids);
}

function markFailed(db: Db, rows: NotificationRow[], result: TelegramSendResult, now: number): void {
  for (const row of rows) {
    const attempts = row.attempts + 1;
    const permanent = !result.retryable;
    const exhausted = attempts >= NOTIFICATION_LIMITS.maxAttempts;
    if (permanent || exhausted) {
      db.prepare(
        "UPDATE notifications SET status = 'failed', attempts = ?, error = ?, next_attempt_at = ? WHERE status = 'pending' AND id = ?"
      ).run(attempts, result.error ?? "ошибка отправки", now, row.id);
      continue;
    }
    const baseDelay =
      NOTIFICATION_RETRY_DELAYS_MS[Math.min(attempts - 1, NOTIFICATION_RETRY_DELAYS_MS.length - 1)] ?? 180 * 60_000;
    const delay = Math.max(baseDelay, result.retryAfterMs ?? 0);
    db.prepare("UPDATE notifications SET attempts = ?, error = ?, next_attempt_at = ? WHERE status = 'pending' AND id = ?").run(
      attempts,
      result.error ?? "ошибка отправки",
      now + delay,
      row.id
    );
  }
}

function cleanupNotifications(db: Db, now: number): void {
  db.prepare(
    "UPDATE notifications SET status = 'skipped', error = COALESCE(error, 'устарело') WHERE status = 'pending' AND created_at < ?"
  ).run(now - NOTIFICATION_LIMITS.pendingTtlMs);
  db.prepare("DELETE FROM notifications WHERE status = 'sent' AND sent_at IS NOT NULL AND sent_at < ?").run(
    now - NOTIFICATION_LIMITS.sentTtlMs
  );
  db.prepare("DELETE FROM notifications WHERE status = 'failed' AND created_at < ?").run(now - NOTIFICATION_LIMITS.failedTtlMs);
  db.prepare("DELETE FROM notifications WHERE status = 'skipped' AND created_at < ?").run(
    now - NOTIFICATION_LIMITS.skippedTtlMs
  );
}

/**
 * Диспетчер очереди: single-flight, повторы, тихие часы и дайджест.
 * Запускается после app.listen и останавливается до закрытия базы.
 */
export function createNotificationDispatcher(
  db: Db,
  opts: NotificationDispatcherOptions
): NotificationDispatcher {
  const mode = opts.mode;
  const intervalMs = Math.max(1000, opts.intervalMs ?? 30_000);
  const fastIntervalMs = Math.max(1000, opts.fastIntervalMs ?? 2_000);
  const isFastMode = opts.isFastMode ?? (() => false);
  const clock = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => undefined);
  const send =
    opts.send ??
    ((html, sendOpts) =>
      sendTelegramMessage(html, { db, secretCipher: opts.secretCipher, fetchImpl: opts.fetchImpl,
        ...sendOpts, maxAttempts: 1 }));

  let stopped = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let kick: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let inFlight: Promise<void> | null = null;

  const pumpUser = async (userId: string, now: number, signal: AbortSignal): Promise<void> => {
    if (!isPaidActive(db, userId, now)) {
      skipPendingNotificationsForUser(db, userId);
      return;
    }
    const settings = getNotificationSettings(db, userId);
    if (!settings.enabled) return;
    if (!resolveTelegramTarget(db, mode, opts.secretCipher, userId)) return;
    if (isQuietHours(settings.quietHours, now)) return;

    if (settings.mode === "digest") {
      const digestKey = lastDigestKey(db, userId);
      const last = Number(getMeta(db, digestKey) ?? "0");
      if (last > 0 && now - last < settings.digestMinutes * 60_000) return;
      const due = selectDue(db, now, NOTIFICATION_LIMITS.maxDigestItems, userId);
      if (due.length === 0) return;
      const pending = Number(
        (db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND status = 'pending'")
          .get(userId) as { n: number }).n
      );
      const html = buildDigestMessage(due, mode === "demo", Math.max(0, pending - due.length));
      const replyMarkup = digestReportMarkup(due);
      const result = await send(html, {
        demo: mode === "demo",
        signal,
        userId,
        ...(replyMarkup ? { replyMarkup } : {})
      });
      if (stopped || signal.aborted) return;
      if (result.ok) {
        markSent(db, due.map((row) => row.id), now);
        setMeta(db, digestKey, String(now));
      } else {
        markFailed(db, due, result, now);
        log(`[notifications] дайджест не отправлен: ${result.error ?? "неизвестная ошибка"}`);
      }
      return;
    }

    // Мгновенный режим: не больше трёх сообщений за тик, чтобы не устраивать
    // шторм после тихих часов и не упираться в лимиты Telegram.
    const due = selectDue(db, now, 3, userId);
    for (const row of due) {
      if (stopped || signal.aborted) return;
      if (!db.prepare("SELECT 1 FROM notifications WHERE id=? AND user_id=? AND status='pending'").get(row.id, userId)) continue;
      const replyMarkup = notificationReportMarkup(row);
      const result = await send(row.text, {
        demo: mode === "demo",
        signal,
        userId,
        ...(replyMarkup ? { replyMarkup } : {})
      });
      if (stopped || signal.aborted) return;
      if (result.ok) {
        markSent(db, [row.id], now);
        continue;
      }
      markFailed(db, [row], result, now);
      log(`[notifications] сигнал ${row.id} не отправлен: ${result.error ?? "неизвестная ошибка"}`);
      if (result.retryable) break;
    }
  };

  const runPump = async (signal: AbortSignal): Promise<void> => {
    const now = clock();
    cleanupNotifications(db, now);
    const due = db.prepare("SELECT DISTINCT user_id FROM notifications WHERE status = 'pending' AND next_attempt_at <= ?").all(now);
    for (const row of due) {
      if (stopped || signal.aborted) return;
      await pumpUser(String(row.user_id), now, signal);
    }
  };

  const pump = (): void => {
    if (stopped || inFlight) return;
    const c = new AbortController();
    controller = c;
    const task = runPump(c.signal)
      .catch((err) => {
        if (!stopped) log(`[notifications] ошибка диспетчера: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (controller === c) controller = null;
        if (inFlight === task) inFlight = null;
      });
    inFlight = task;
  };

  const schedule = (): void => {
    if (stopped || !started) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      pump();
      schedule();
    }, isFastMode() ? fastIntervalMs : intervalMs);
    timer.unref?.();
  };

  return {
    start: () => {
      if (stopped || started) return;
      started = true;
      schedule();
      kick = setTimeout(() => {
        kick = null;
        pump();
      }, 0);
      kick.unref?.();
    },
    stop: () => {
      stopped = true;
      started = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (kick) {
        clearTimeout(kick);
        kick = null;
      }
      controller?.abort();
    },
    wake: () => {
      if (stopped || !started) return;
      pump();
      schedule();
    },
    whenIdle: async (timeoutMs = 3000) => {
      const task = inFlight;
      if (!task) return;
      await Promise.race([
        task.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
        })
      ]);
    },
    pumpNow: async () => {
      if (stopped) return;
      if (inFlight) {
        await inFlight.catch(() => undefined);
        return;
      }
      const c = new AbortController();
      controller = c;
      const task = runPump(c.signal)
        .catch((err) => {
          if (!stopped) log(`[notifications] ошибка диспетчера: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          if (controller === c) controller = null;
          if (inFlight === task) inFlight = null;
        });
      inFlight = task;
      await task;
    }
  };
}

/** Ограничение тестовых отправок по профилю и режиму. */
const lastTestAt = new WeakMap<Db, Map<string, number>>();

export async function sendTestNotification(
  db: Db,
  mode: TelegramMode,
  now: number = Date.now(),
  secretCipher?: SecretCipher,
  fetchImpl?: typeof fetch,
  userId?: string
): Promise<{ ok: true } | { ok: false; status: 402 | 409 | 429 | 502; error: string }> {
  const scope = resolveUserId(db, userId);
  if (!isPaidActive(db, scope, now)) {
    return { ok: false, status: 402, error: "Проверка уведомлений доступна на платном тарифе" };
  }
  const target = resolveTelegramTarget(db, mode, secretCipher, scope);
  if (!target) {
    return { ok: false, status: 409, error: "Telegram не настроен" };
  }
  const key = `${mode}:${scope}`;
  const perDb = lastTestAt.get(db) ?? new Map<string, number>();
  const previous = perDb.get(key) ?? 0;
  if (previous > 0 && now - previous < NOTIFICATION_LIMITS.testCooldownMs) {
    const wait = Math.ceil((NOTIFICATION_LIMITS.testCooldownMs - (now - previous)) / 1000);
    return { ok: false, status: 429, error: `Повторная проверка возможна через ${wait} с` };
  }
  perDb.set(key, now);
  lastTestAt.set(db, perDb);

  const result = await sendTelegramMessage(formatTestMessage({ demo: mode === "demo" }), {
    target, fetchImpl,
    demo: mode === "demo",
    maxAttempts: 1
  });
  if (!result.ok) return { ok: false, status: 502, error: result.error ?? "Не удалось отправить сообщение" };
  return { ok: true };
}
