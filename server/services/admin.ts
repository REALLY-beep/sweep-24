/**
 * Администрирование SWEEP (24): статистика, пользователи и подписки,
 * платежи/чеки (одобрение/отклонение), настройки тарифа и журнал действий.
 *
 * Доступ к этим функциям должен проверяться на уровне маршрута/бота:
 * администратор — только Telegram id владельца из `meta['telegram.owner_user_id']`.
 */
import { withTransaction, type Db } from "../db";
import {
  PAYMENT_PROVIDER_LABELS,
  type AdminPaymentDTO,
  type AdminPaymentListDTO,
  type AdminSettingsDTO,
  type AdminStatsDTO,
  type AdminUserDTO,
  type AdminUserListDTO,
  type PaymentProvider,
  type PaymentStatus,
  type TariffSettings
} from "../../shared/subscription";
import {
  activateSubscription,
  banUser,
  countSubscriptionReminders,
  enforceSubscriptionLimits,
  expireSubscriptionNow,
  getSubscriptionState,
  getTariffSettings,
  getTariffUpdatedAt,
  getUserBan,
  isPaidActive,
  saveTariffSettings,
  unbanUser,
  type TariffSaveResult
} from "./subscriptions";
import {
  getPaymentRow,
  parseRiskFlags,
  toPaymentDTO,
  type PaymentRow
} from "./payments";
import { DEFAULT_PROFILE_ID, getUserProfile, isTelegramUserId, resolveUserId } from "./profiles";

const VALID_PAYMENT_STATUSES: readonly PaymentStatus[] = ["pending", "approved", "rejected", "cancelled"];
const VALID_PROVIDERS: readonly PaymentProvider[] = ["stars", "kaspi", "usdt", "admin"];

export interface AdminAuditRow {
  id: number;
  adminUserId: string;
  action: string;
  targetType: string;
  targetId: string;
  details: string | null;
  createdAt: number;
}

export interface AdminAuditInput {
  adminUserId: string;
  action: string;
  targetType: string;
  targetId: string;
  details?: unknown;
  now?: number;
}

/** Пишет запись в журнал действий администратора (без секретов и токенов). */
export function writeAdminAudit(db: Db, entry: AdminAuditInput): number {
  const now = entry.now ?? Date.now();
  let details: string | null = null;
  if (entry.details !== undefined && entry.details !== null) {
    if (typeof entry.details === "string") details = entry.details.slice(0, 2000);
    else {
      try {
        details = JSON.stringify(entry.details).slice(0, 2000);
      } catch {
        details = null;
      }
    }
  }
  const res = db
    .prepare(
      `INSERT INTO admin_audit(admin_user_id, action, target_type, target_id, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      entry.adminUserId.slice(0, 64),
      entry.action.slice(0, 80),
      entry.targetType.slice(0, 40),
      entry.targetId.slice(0, 120),
      details,
      Math.trunc(now)
    );
  return Number(res.lastInsertRowid);
}

export function listAdminAudit(db: Db, limit = 50): AdminAuditRow[] {
  const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 50;
  const rows = db
    .prepare(
      `SELECT id, admin_user_id AS adminUserId, action, target_type AS targetType,
              target_id AS targetId, details, created_at AS createdAt
       FROM admin_audit ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(safeLimit) as unknown as AdminAuditRow[];
  return rows.map((r) => ({ ...r, id: Number(r.id), createdAt: Number(r.createdAt) }));
}

function cleanNote(raw: unknown, max = 500): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

/** Поля платежа, по которым идёт поиск в админке (включая данные профиля и payload счёта). */
function paymentSearchFields(payment: AdminPaymentDTO, invoicePayload: string | null): (string | null)[] {
  return [
    payment.userId,
    payment.telegramUserId,
    payment.username,
    payment.firstName,
    payment.operationId,
    invoicePayload,
    payment.telegramPaymentChargeId,
    payment.rawText,
    payment.note
  ];
}

function matchesPaymentQuery(payment: AdminPaymentDTO, invoicePayload: string | null, query: string): boolean {
  return paymentSearchFields(payment, invoicePayload).some(
    (value) => typeof value === "string" && value.toLowerCase().includes(query)
  );
}

/** Telegram id владельца из meta; нечисловое значение считается отсутствующим. */
function ownerTelegramId(db: Db): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'telegram.owner_user_id'").get() as
    | { value: string }
    | undefined;
  const owner = row?.value ?? null;
  return owner && isTelegramUserId(owner) ? owner : null;
}

function paymentProfile(db: Db, row: PaymentRow): {
  telegramUserId: string | null;
  username: string | null;
  firstName: string | null;
} {
  let telegramUserId = row.telegram_user_id;
  if (!telegramUserId) {
    if (row.user_id === DEFAULT_PROFILE_ID) {
      telegramUserId = ownerTelegramId(db);
    } else if (isTelegramUserId(row.user_id)) {
      telegramUserId = row.user_id;
    }
  }
  const profile = telegramUserId ? getUserProfile(db, telegramUserId) : null;
  return {
    telegramUserId,
    username: profile?.username ?? null,
    firstName: profile?.firstName ?? null
  };
}

export function toAdminPaymentDTO(db: Db, row: PaymentRow): AdminPaymentDTO {
  const base = toPaymentDTO(row);
  const info = paymentProfile(db, row);
  return {
    ...base,
    userId: row.user_id,
    telegramUserId: info.telegramUserId,
    username: info.username,
    firstName: info.firstName,
    rawText: row.raw_text ?? null,
    fileName: row.file_name ?? null,
    mimeType: row.mime_type ?? null,
    fileId: row.file_id ?? null,
    publicPageStatus: row.public_page_status ?? null,
    reviewedBy: row.reviewed_by ?? null,
    telegramPaymentChargeId: row.telegram_payment_charge_id ?? null,
    receiptDate: row.receipt_date == null ? null : Number(row.receipt_date)
  };
}

export interface AdminPaymentListOptions {
  status?: string;
  provider?: string;
  query?: string;
  limit?: number;
  offset?: number;
}

/** Список платежей и чеков для админ-панели с фильтрами и поиском. */
export function listAdminPayments(db: Db, opts: AdminPaymentListOptions = {}): AdminPaymentListDTO {
  const limit = Number.isFinite(opts.limit) ? Math.min(200, Math.max(1, Math.floor(opts.limit as number))) : 50;
  const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset as number)) : 0;
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.status && opts.status !== "all") {
    if (!(VALID_PAYMENT_STATUSES as readonly string[]).includes(opts.status)) {
      throw new Error("Неизвестный статус платежа");
    }
    where.push("p.status = ?");
    args.push(opts.status);
  }
  if (opts.provider && opts.provider !== "all") {
    if (!(VALID_PROVIDERS as readonly string[]).includes(opts.provider)) {
      throw new Error("Неизвестный провайдер платежа");
    }
    where.push("p.provider = ?");
    args.push(opts.provider);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT p.* FROM payments p ${whereSql}
       ORDER BY p.created_at DESC, p.id DESC`
    )
    .all(...args) as unknown as PaymentRow[];
  let items = rows.map((row) => ({ row, payment: toAdminPaymentDTO(db, row) }));
  // Поиск без учёта регистра (включая кириллицу) выполняется в JS: LIKE в SQLite
  // приводит регистр только для ASCII.
  const query = typeof opts.query === "string" ? opts.query.trim().replace(/^@/, "").toLowerCase() : "";
  if (query) {
    items = items.filter(({ row, payment }) =>
      matchesPaymentQuery(payment, row.invoice_payload ?? null, query)
    );
  }
  return {
    items: items.slice(offset, offset + limit).map(({ payment }) => payment),
    total: items.length,
    limit,
    offset
  };
}

interface PaymentCounts {
  total: number;
  pending: number;
  approved: number;
  lastPaymentAt: number | null;
}

function paymentCounts(db: Db, scope: string): PaymentCounts {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0) AS approved,
              MAX(CASE WHEN status = 'approved' THEN COALESCE(paid_at, created_at) END) AS lastPaymentAt
       FROM payments WHERE user_id = ?`
    )
    .get(scope) as { total: number; pending: number; approved: number; lastPaymentAt: number | null };
  return {
    total: Number(row.total),
    pending: Number(row.pending),
    approved: Number(row.approved),
    lastPaymentAt: row.lastPaymentAt == null ? null : Number(row.lastPaymentAt)
  };
}

function collectScopes(db: Db): string[] {
  const scopes = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (!value) return;
    if (value !== DEFAULT_PROFILE_ID && !isTelegramUserId(value)) return;
    scopes.add(resolveUserId(db, value));
  };
  for (const row of db.prepare("SELECT user_id FROM user_profiles").all() as unknown as { user_id: string }[]) {
    add(row.user_id);
  }
  for (const row of db.prepare("SELECT user_id FROM subscriptions").all() as unknown as { user_id: string }[]) {
    add(row.user_id);
  }
  for (const row of db.prepare("SELECT user_id FROM user_bans").all() as unknown as { user_id: string }[]) {
    add(row.user_id);
  }
  for (const row of db.prepare("SELECT DISTINCT user_id FROM payments").all() as unknown as { user_id: string }[]) {
    add(row.user_id);
  }
  return [...scopes];
}

/** Карточка пользователя для админки: профиль, подписка, платежи. */
export function toAdminUserDTO(db: Db, scopeInput: string | number, now: number = Date.now()): AdminUserDTO {
  const scope = resolveUserId(db, scopeInput);
  const telegramUserId = scope === DEFAULT_PROFILE_ID ? ownerTelegramId(db) : scope;
  const profile = telegramUserId && isTelegramUserId(telegramUserId) ? getUserProfile(db, telegramUserId) : null;
  const state = getSubscriptionState(db, scope, now);
  const ban = getUserBan(db, scope);
  const counts = paymentCounts(db, scope);
  return {
    userId: scope,
    telegramUserId,
    username: profile?.username ?? null,
    firstName: profile?.firstName ?? null,
    chatId: profile?.chatId ?? null,
    createdAt: profile?.createdAt ?? null,
    lastSeenAt: profile?.lastSeenAt ?? null,
    subscription: {
      plan: state.plan,
      active: state.active,
      banned: state.banned,
      banReason: state.banReason,
      bannedAt: ban?.bannedAt ?? null,
      startedAt: state.startedAt,
      expiresAt: state.expiresAt,
      activeWatchlists: state.limits.activeWatchlists,
      totalWatchlists: state.limits.totalWatchlists
    },
    paymentsCount: counts.total,
    pendingPaymentsCount: counts.pending,
    approvedPaymentsCount: counts.approved,
    lastPaymentAt: counts.lastPaymentAt
  };
}

export interface AdminUserListOptions {
  query?: string;
  limit?: number;
  offset?: number;
  now?: number;
}

/** Список пользователей для админки с поиском по id/username/имени. */
export function listAdminUsers(db: Db, opts: AdminUserListOptions = {}): AdminUserListDTO {
  const now = opts.now ?? Date.now();
  const limit = Number.isFinite(opts.limit) ? Math.min(200, Math.max(1, Math.floor(opts.limit as number))) : 50;
  const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset as number)) : 0;
  const query = typeof opts.query === "string" ? opts.query.trim().replace(/^@/, "").toLowerCase() : "";
  const users = collectScopes(db).map((scope) => toAdminUserDTO(db, scope, now));
  const filtered = query
    ? users.filter((user) => {
        const haystack = [
          user.userId,
          user.telegramUserId ?? "",
          user.username ?? "",
          user.firstName ?? ""
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(query);
      })
    : users;
  filtered.sort((a, b) => {
    const activity = (x: AdminUserDTO): number => x.lastSeenAt ?? x.createdAt ?? x.lastPaymentAt ?? x.subscription.expiresAt ?? 0;
    return activity(b) - activity(a) || a.userId.localeCompare(b.userId);
  });
  return { items: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset };
}

/** Агрегированная статистика для дашборда админки. */
export function getAdminStats(db: Db, now: number = Date.now()): AdminStatsDTO {
  const count = (sql: string, ...args: (string | number)[]): number =>
    Number((db.prepare(sql).get(...args) as { n: number | null }).n ?? 0);

  const registrations = count("SELECT COUNT(*) AS n FROM user_profiles");
  const activeSubscriptions = count(
    `SELECT COUNT(*) AS n FROM subscriptions s
     WHERE s.expires_at > ? AND NOT EXISTS (SELECT 1 FROM user_bans b WHERE b.user_id = s.user_id)`,
    now
  );
  const expiredSubscriptions = count("SELECT COUNT(*) AS n FROM subscriptions WHERE expires_at <= ?", now);
  const bannedUsers = count("SELECT COUNT(*) AS n FROM user_bans");
  const renewals = count(
    `SELECT COUNT(*) AS n FROM (
       SELECT ROW_NUMBER() OVER (
         PARTITION BY user_id ORDER BY COALESCE(paid_at, created_at) ASC, id ASC
       ) AS rn
       FROM payments WHERE status = 'approved'
     ) WHERE rn > 1`
  );
  const approvedPayments = count("SELECT COUNT(*) AS n FROM payments WHERE status = 'approved'");
  const pendingPayments = count("SELECT COUNT(*) AS n FROM payments WHERE status = 'pending'");
  const rejectedPayments = count("SELECT COUNT(*) AS n FROM payments WHERE status = 'rejected'");
  const approvedBy = (provider: PaymentProvider) =>
    count("SELECT COUNT(*) AS n FROM payments WHERE status = 'approved' AND provider = ?", provider);
  const revenue = (provider: PaymentProvider) =>
    count("SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE status = 'approved' AND provider = ?", provider);

  // Конверсия считается по зарегистрированным Telegram-профилям (их scope).
  const registeredScopes = new Set(
    (db.prepare("SELECT user_id FROM user_profiles").all() as unknown as { user_id: string }[]).map((row) =>
      resolveUserId(db, row.user_id)
    )
  );
  const approvedScopes = new Set(
    (db.prepare("SELECT DISTINCT user_id FROM payments WHERE status = 'approved'").all() as unknown as { user_id: string }[])
      .map((row) => row.user_id)
  );
  const paidScopes = new Set(
    (db.prepare("SELECT DISTINCT user_id FROM payments WHERE status = 'approved' AND provider IN ('stars', 'kaspi', 'usdt')").all() as unknown as { user_id: string }[])
      .map((row) => row.user_id)
  );
  let converted = 0;
  let paidConverted = 0;
  for (const scope of registeredScopes) {
    if (isPaidActive(db, scope, now) || approvedScopes.has(scope)) converted++;
    if (paidScopes.has(scope)) paidConverted++;
  }
  const pct = (part: number): number => (registrations > 0 ? Math.round((part / registrations) * 1000) / 10 : 0);

  const watchlistsActive = count("SELECT COUNT(*) AS n FROM watchlists WHERE active = 1");
  const watchlistsTotal = count("SELECT COUNT(*) AS n FROM watchlists");

  return {
    now,
    registrations,
    activeSubscriptions,
    expiredSubscriptions,
    bannedUsers,
    renewals,
    approvedPayments,
    pendingPayments,
    rejectedPayments,
    starsPayments: approvedBy("stars"),
    kaspiPayments: approvedBy("kaspi"),
    usdtPayments: approvedBy("usdt"),
    adminPayments: approvedBy("admin"),
    revenueStars: revenue("stars"),
    revenueKzt: revenue("kaspi"),
    revenueUsdt: revenue("usdt"),
    conversionPct: pct(converted),
    paidConversionPct: pct(paidConverted),
    watchlistsActive,
    watchlistsTotal,
    remindersSent: countSubscriptionReminders(db)
  };
}

export type AdminErrorStatus = 400 | 404 | 409;
export type AdminResult<T> = ({ ok: true } & T) | { ok: false; status: AdminErrorStatus; error: string };

function normalizeTargetScope(db: Db, targetUserId: unknown): string | null {
  if (typeof targetUserId !== "string" && typeof targetUserId !== "number") return null;
  const raw = String(targetUserId).trim();
  if (!raw) return null;
  if (raw === DEFAULT_PROFILE_ID) return DEFAULT_PROFILE_ID;
  if (!isTelegramUserId(raw)) return null;
  return resolveUserId(db, raw);
}

export interface AdminActionInput {
  adminUserId: string;
  targetUserId: string | number;
  now?: number;
}

export interface AdminGrantInput extends AdminActionInput {
  days: number;
  note?: string | null;
}

/** Ручная выдача/продление подписки администратором (платёж provider=admin). */
export function adminGrantSubscription(db: Db, input: AdminGrantInput): AdminResult<{ user: AdminUserDTO; payment: AdminPaymentDTO }> {
  const now = input.now ?? Date.now();
  const scope = normalizeTargetScope(db, input.targetUserId);
  if (!scope) return { ok: false, status: 400, error: "Некорректный идентификатор пользователя" };
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 3650) {
    return { ok: false, status: 400, error: "Количество дней должно быть целым числом от 1 до 3650" };
  }
  const note = cleanNote(input.note);
  const paymentRow = withTransaction(db, () => {
    const res = db
      .prepare(
        `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
           created_at, updated_at, risk_flags, note, reviewed_by, reviewed_at, paid_at)
         VALUES (?, ?, 'admin', 'approved', 0, 'KZT', ?, ?, ?, '[]', ?, ?, ?, ?)`
      )
      .run(scope, telegramIdForScopeSafe(db, scope), input.days, now, now, note, input.adminUserId, now, now);
    const paymentId = Number(res.lastInsertRowid);
    activateSubscription(db, scope, input.days, { paymentId, now });
    writeAdminAudit(db, {
      adminUserId: input.adminUserId,
      action: "subscription.grant",
      targetType: "user",
      targetId: scope,
      details: { days: input.days, paymentId, note },
      now
    });
    return getPaymentRow(db, paymentId) as PaymentRow;
  });
  return { ok: true, user: toAdminUserDTO(db, scope, now), payment: toAdminPaymentDTO(db, paymentRow) };
}

function telegramIdForScopeSafe(db: Db, scope: string): string | null {
  if (scope !== DEFAULT_PROFILE_ID) return scope;
  return ownerTelegramId(db);
}

/** Отзыв подписки: доступ отключается сразу, лимиты free применяются, pending-платежи отменяются. */
export function adminRevokeSubscription(db: Db, input: AdminActionInput): AdminResult<{ user: AdminUserDTO }> {
  const now = input.now ?? Date.now();
  const scope = normalizeTargetScope(db, input.targetUserId);
  if (!scope) return { ok: false, status: 400, error: "Некорректный идентификатор пользователя" };
  const changed = withTransaction(db, () => {
    const expired = expireSubscriptionNow(db, scope, now);
    const cancelled = Number(
      db
        .prepare(
          `UPDATE payments SET status = 'cancelled', updated_at = ?, note = COALESCE(note, ?)
           WHERE user_id = ? AND status = 'pending'`
        )
        .run(now, "Подписка отозвана администратором", scope).changes
    );
    if (expired || cancelled > 0) {
      writeAdminAudit(db, {
        adminUserId: input.adminUserId,
        action: "subscription.revoke",
        targetType: "user",
        targetId: scope,
        details: { expired, cancelledPayments: cancelled },
        now
      });
    }
    return expired || cancelled > 0;
  });
  if (changed) enforceSubscriptionLimits(db, scope, now);
  return { ok: true, user: toAdminUserDTO(db, scope, now) };
}

export interface AdminBanInput extends AdminActionInput {
  reason?: string | null;
}

/** Бан пользователя: платные функции отключаются, pending-платежи отменяются. */
export function adminBanUser(db: Db, input: AdminBanInput): AdminResult<{ user: AdminUserDTO }> {
  const now = input.now ?? Date.now();
  const scope = normalizeTargetScope(db, input.targetUserId);
  if (!scope) return { ok: false, status: 400, error: "Некорректный идентификатор пользователя" };
  const reason = cleanNote(input.reason, 300);
  if (!reason) return { ok: false, status: 400, error: "Укажите причину блокировки" };
  withTransaction(db, () => {
    banUser(db, scope, { reason, bannedBy: input.adminUserId, now });
    writeAdminAudit(db, {
      adminUserId: input.adminUserId,
      action: "user.ban",
      targetType: "user",
      targetId: scope,
      details: { reason },
      now
    });
  });
  return { ok: true, user: toAdminUserDTO(db, scope, now) };
}

/** Снятие бана; подписка остаётся в силе до своего срока (если ещё не истекла). */
export function adminUnbanUser(db: Db, input: AdminActionInput): AdminResult<{ user: AdminUserDTO }> {
  const now = input.now ?? Date.now();
  const scope = normalizeTargetScope(db, input.targetUserId);
  if (!scope) return { ok: false, status: 400, error: "Некорректный идентификатор пользователя" };
  const changed = withTransaction(db, () => {
    const removed = unbanUser(db, scope);
    if (removed) {
      writeAdminAudit(db, {
        adminUserId: input.adminUserId,
        action: "user.unban",
        targetType: "user",
        targetId: scope,
        now
      });
    }
    return removed;
  });
  if (!changed) return { ok: false, status: 404, error: "Пользователь не находится в бане" };
  enforceSubscriptionLimits(db, scope, now);
  return { ok: true, user: toAdminUserDTO(db, scope, now) };
}

export interface AdminReviewInput {
  adminUserId: string;
  paymentId: number;
  decision: "approve" | "reject";
  note?: string | null;
  now?: number;
}

/** Одобрение или отклонение платежа/чека администратором. */
export function adminReviewPayment(db: Db, input: AdminReviewInput): AdminResult<{ payment: AdminPaymentDTO }> {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(input.paymentId) || input.paymentId <= 0) {
    return { ok: false, status: 400, error: "Некорректный идентификатор платежа" };
  }
  const existing = getPaymentRow(db, input.paymentId);
  if (!existing) return { ok: false, status: 404, error: "Платёж не найден" };
  if (existing.status !== "pending") return { ok: false, status: 409, error: "Платёж уже обработан" };
  const note = cleanNote(input.note);

  if (input.decision === "approve") {
    if (getUserBan(db, existing.user_id)) {
      return { ok: false, status: 409, error: "Пользователь забанен — сначала снимите бан" };
    }
    const payment = withTransaction(db, () => {
      activateSubscription(db, existing.user_id, Number(existing.days), { paymentId: existing.id, now });
      db.prepare(
        `UPDATE payments SET status = 'approved', updated_at = ?, reviewed_by = ?, reviewed_at = ?,
           paid_at = ?, note = COALESCE(?, note)
         WHERE id = ? AND status = 'pending'`
      ).run(now, input.adminUserId, now, now, note, existing.id);
      writeAdminAudit(db, {
        adminUserId: input.adminUserId,
        action: "payment.approve",
        targetType: "payment",
        targetId: String(existing.id),
        details: {
          userId: existing.user_id,
          provider: existing.provider,
          amount: Number(existing.amount),
          currency: existing.currency,
          days: Number(existing.days)
        },
        now
      });
      return getPaymentRow(db, existing.id) as PaymentRow;
    });
    return { ok: true, payment: toAdminPaymentDTO(db, payment) };
  }

  const payment = withTransaction(db, () => {
    db.prepare(
      `UPDATE payments SET status = 'rejected', updated_at = ?, reviewed_by = ?, reviewed_at = ?,
         note = COALESCE(?, note, ?)
       WHERE id = ? AND status = 'pending'`
    ).run(now, input.adminUserId, now, note, "Отклонено администратором", existing.id);
    writeAdminAudit(db, {
      adminUserId: input.adminUserId,
      action: "payment.reject",
      targetType: "payment",
      targetId: String(existing.id),
      details: {
        userId: existing.user_id,
        provider: existing.provider,
        amount: Number(existing.amount),
        operationId: existing.operation_id,
        riskFlags: parseRiskFlags(existing.risk_flags),
        note
      },
      now
    });
    return getPaymentRow(db, existing.id) as PaymentRow;
  });
  return { ok: true, payment: toAdminPaymentDTO(db, payment) };
}

export function getAdminSettings(db: Db): AdminSettingsDTO {
  return { tariff: getTariffSettings(db), updatedAt: getTariffUpdatedAt(db) };
}

export type AdminSettingsUpdateResult =
  | { ok: true; settings: AdminSettingsDTO; changed: (keyof TariffSettings)[] }
  | { ok: false; status: 400; error: string };

/** Изменение тарифа через /admin с записью в журнал действий. */
export function adminUpdateSettings(
  db: Db,
  adminUserId: string,
  patch: unknown,
  now: number = Date.now()
): AdminSettingsUpdateResult {
  const saved: TariffSaveResult | { ok: false; error: string } = saveTariffSettings(db, patch, now);
  if (!saved.ok) return { ok: false, status: 400, error: saved.error };
  if (saved.changed.length > 0) {
    writeAdminAudit(db, {
      adminUserId,
      action: "settings.update",
      targetType: "tariff",
      targetId: "subscription.tariff",
      details: { changed: saved.changed, tariff: saved.settings },
      now
    });
  }
  return { ok: true, settings: getAdminSettings(db), changed: saved.changed };
}

/** Человекочитаемое имя провайдера (для бота/логов). */
export function paymentProviderLabel(provider: PaymentProvider): string {
  return PAYMENT_PROVIDER_LABELS[provider] ?? provider;
}
