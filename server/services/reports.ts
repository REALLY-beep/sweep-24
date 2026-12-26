/**
 * Жалобы пользователей на объявления: создание/обновление жалобы, чтение своей,
 * список для админ-панели и обработка (решена/отклонена) с записью в admin_audit.
 */
import { withTransaction, type Db } from "../db";
import {
  LISTING_REPORT_LIMITS,
  LISTING_REPORT_REASONS,
  LISTING_REPORT_REASON_LABELS,
  LISTING_REPORT_STATUSES,
  LISTING_REPORT_STATUS_LABELS,
  isListingReportReason,
  isListingReportStatus,
  type ListingReportDTO,
  type ListingReportListDTO,
  type ListingReportReason,
  type ListingReportStatus
} from "../../shared/reports";
import { writeAdminAudit } from "./admin";
import { DEFAULT_PROFILE_ID, getUserProfile, isTelegramUserId, resolveUserId } from "./profiles";

interface ReportRow {
  id: number;
  listing_id: string;
  user_id: string;
  reason: string;
  comment: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  reviewed_at: number | null;
  reviewed_by: string | null;
}

interface JoinedReportRow extends ReportRow {
  l_id: string | null;
  l_title: string | null;
  l_price: number | null;
  l_city: string | null;
  l_url: string | null;
  l_source: string | null;
  l_seller_name: string | null;
}

const JOINED_SELECT = `
  SELECT r.id, r.listing_id, r.user_id, r.reason, r.comment, r.status,
         r.created_at, r.updated_at, r.reviewed_at, r.reviewed_by,
         l.id AS l_id, l.title AS l_title, l.price AS l_price, l.city AS l_city,
         l.url AS l_url, l.source AS l_source, l.seller_name AS l_seller_name
  FROM listing_reports r
  LEFT JOIN listings l ON l.id = r.listing_id
`;

function ownerTelegramId(db: Db): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'telegram.owner_user_id'").get() as
    | { value: string }
    | undefined;
  const owner = row?.value ?? null;
  return owner && isTelegramUserId(owner) ? owner : null;
}

function reporterInfo(
  db: Db,
  userId: string
): { telegramUserId: string | null; username: string | null; firstName: string | null } {
  let telegramUserId: string | null = null;
  if (userId === DEFAULT_PROFILE_ID) telegramUserId = ownerTelegramId(db);
  else if (isTelegramUserId(userId)) telegramUserId = userId;
  const profile = telegramUserId ? getUserProfile(db, telegramUserId) : null;
  return {
    telegramUserId,
    username: profile?.username ?? null,
    firstName: profile?.firstName ?? null
  };
}

function toReportDTO(db: Db, row: JoinedReportRow): ListingReportDTO {
  const info = reporterInfo(db, row.user_id);
  const reason = isListingReportReason(row.reason) ? row.reason : "other";
  const status = isListingReportStatus(row.status) ? row.status : "open";
  return {
    id: Number(row.id),
    listingId: row.listing_id,
    userId: row.user_id,
    telegramUserId: info.telegramUserId,
    username: info.username,
    firstName: info.firstName,
    reason,
    comment: row.comment ?? null,
    status,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at),
    reviewedBy: row.reviewed_by ?? null,
    listing:
      row.l_id == null
        ? null
        : {
            id: row.l_id,
            title: row.l_title ?? "",
            price: Number(row.l_price ?? 0),
            city: row.l_city ?? "",
            url: row.l_url ?? "",
            source: row.l_source ?? "",
            sellerName: row.l_seller_name ?? ""
          }
  };
}

function selectJoinedReport(db: Db, reportId: number): JoinedReportRow | null {
  const row = db.prepare(`${JOINED_SELECT} WHERE r.id = ?`).get(reportId) as JoinedReportRow | undefined;
  return row ?? null;
}

/** Существует ли объявление (жалобы можно оставлять только на сохранённые лоты). */
export function listingExistsForReport(db: Db, listingId: string): boolean {
  if (typeof listingId !== "string" || !listingId || listingId.length > 200) return false;
  return Boolean(db.prepare("SELECT 1 FROM listings WHERE id = ?").get(listingId));
}

/** Очистка комментария: управляющие символы и лишние пробелы убираются. */
export function cleanReportComment(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "Комментарий должен быть строкой" };
  if (raw.length > LISTING_REPORT_LIMITS.commentMax) {
    return { ok: false, error: `Комментарий длиннее ${LISTING_REPORT_LIMITS.commentMax} символов` };
  }
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return { ok: true, value: clean ? clean.slice(0, LISTING_REPORT_LIMITS.commentMax) : null };
}

export interface CreateReportInput {
  listingId: string;
  userId?: string | number | null;
  reason: unknown;
  comment?: unknown;
  now?: number;
}

export type CreateReportResult =
  | { ok: true; report: ListingReportDTO; created: boolean }
  | { ok: false; status: 400 | 404; error: string };

/**
 * Создаёт жалобу пользователя на лот или обновляет прежнюю (одна пара лот+пользователь).
 * Повторная жалоба после решения снова открывает её и сбрасывает отметку проверки.
 */
export function createOrUpdateListingReport(db: Db, input: CreateReportInput): CreateReportResult {
  const listingId = typeof input.listingId === "string" ? input.listingId.trim() : "";
  if (!listingId || listingId.length > 200) return { ok: false, status: 404, error: "Объявление не найдено" };
  if (!isListingReportReason(input.reason)) {
    return { ok: false, status: 400, error: "Укажите причину жалобы из списка" };
  }
  const reason: ListingReportReason = input.reason;
  const comment = cleanReportComment(input.comment);
  if (!comment.ok) return { ok: false, status: 400, error: comment.error };
  if (!listingExistsForReport(db, listingId)) {
    return { ok: false, status: 404, error: "Объявление не найдено" };
  }
  const scope = resolveUserId(db, input.userId);
  const now = Math.trunc(input.now ?? Date.now());

  const result = withTransaction(db, () => {
    const existing = db
      .prepare("SELECT id FROM listing_reports WHERE listing_id = ? AND user_id = ?")
      .get(listingId, scope) as { id: number } | undefined;
    if (existing) {
      db.prepare(
        `UPDATE listing_reports
         SET reason = ?, comment = ?, status = 'open', updated_at = ?,
             reviewed_at = NULL, reviewed_by = NULL
         WHERE id = ?`
      ).run(reason, comment.value, now, existing.id);
      return { id: Number(existing.id), created: false };
    }
    const inserted = db
      .prepare(
        `INSERT INTO listing_reports(listing_id, user_id, reason, comment, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?)`
      )
      .run(listingId, scope, reason, comment.value, now, now);
    return { id: Number(inserted.lastInsertRowid), created: true };
  });
  const row = selectJoinedReport(db, result.id);
  if (!row) return { ok: false, status: 404, error: "Жалоба не найдена" };
  return { ok: true, report: toReportDTO(db, row), created: result.created };
}

/** Жалоба текущего пользователя на конкретный лот (для предзаполнения формы). */
export function getListingReportForUser(
  db: Db,
  listingId: string,
  userId?: string | number | null
): ListingReportDTO | null {
  const scope = resolveUserId(db, userId);
  const row = db
    .prepare(
      `${JOINED_SELECT} WHERE r.listing_id = ? AND r.user_id = ?`
    )
    .get(listingId, scope) as JoinedReportRow | undefined;
  return row ? toReportDTO(db, row) : null;
}

export interface AdminReportListOptions {
  status?: string;
  query?: string;
  limit?: number;
  offset?: number;
}

function matchesReportQuery(report: ListingReportDTO, query: string): boolean {
  const fields: (string | null | undefined)[] = [
    String(report.id),
    report.listingId,
    report.listing?.title,
    report.listing?.city,
    report.listing?.sellerName,
    report.userId,
    report.telegramUserId,
    report.username,
    report.username ? `@${report.username}` : null,
    report.firstName,
    report.comment,
    LISTING_REPORT_REASON_LABELS[report.reason],
    LISTING_REPORT_STATUS_LABELS[report.status]
  ];
  return fields.some((value) => typeof value === "string" && value.toLowerCase().includes(query));
}

/** Список жалоб для админ-панели с фильтром статуса, поиском и пагинацией. */
export function listAdminReports(db: Db, opts: AdminReportListOptions = {}): ListingReportListDTO {
  const limit = Number.isFinite(opts.limit) ? Math.min(200, Math.max(1, Math.floor(opts.limit as number))) : 50;
  const offset = Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset as number)) : 0;
  const where: string[] = [];
  const args: string[] = [];
  if (opts.status && opts.status !== "all") {
    if (!isListingReportStatus(opts.status)) throw new Error("Неизвестный статус жалобы");
    where.push("r.status = ?");
    args.push(opts.status);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db
    .prepare(`${JOINED_SELECT} ${whereSql} ORDER BY r.created_at DESC, r.id DESC`)
    .all(...args) as unknown as JoinedReportRow[];
  let items = rows.map((row) => toReportDTO(db, row));
  const rawQuery = typeof opts.query === "string" ? opts.query.trim() : "";
  if (rawQuery) {
    const query = rawQuery.toLowerCase();
    items = items.filter((item) => matchesReportQuery(item, query));
  }
  const total = items.length;
  const openCount = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM listing_reports WHERE status = 'open'").get() as { n: number }).n
  );
  return {
    items: items.slice(offset, offset + limit),
    total,
    openCount,
    limit,
    offset
  };
}

export interface AdminResolveReportInput {
  adminUserId: string;
  reportId: number;
  decision: "resolve" | "dismiss";
  now?: number;
}

export type AdminResolveReportResult =
  | { ok: true; report: ListingReportDTO }
  | { ok: false; status: 400 | 404; error: string };

/** Обработка жалобы администратором: решена или отклонена. */
export function adminResolveReport(db: Db, input: AdminResolveReportInput): AdminResolveReportResult {
  if (!Number.isSafeInteger(input.reportId) || input.reportId <= 0) {
    return { ok: false, status: 400, error: "Некорректный идентификатор жалобы" };
  }
  if (input.decision !== "resolve" && input.decision !== "dismiss") {
    return { ok: false, status: 400, error: "Некорректное решение по жалобе" };
  }
  const now = Math.trunc(input.now ?? Date.now());
  const target: ListingReportStatus = input.decision === "resolve" ? "resolved" : "dismissed";
  const existing = db
    .prepare("SELECT * FROM listing_reports WHERE id = ?")
    .get(input.reportId) as ReportRow | undefined;
  if (!existing) return { ok: false, status: 404, error: "Жалоба не найдена" };

  if (existing.status !== target) {
    withTransaction(db, () => {
      db.prepare(
        `UPDATE listing_reports
         SET status = ?, reviewed_at = ?, reviewed_by = ?, updated_at = ?
         WHERE id = ?`
      ).run(target, now, input.adminUserId, now, input.reportId);
      writeAdminAudit(db, {
        adminUserId: input.adminUserId,
        action: input.decision === "resolve" ? "report.resolve" : "report.dismiss",
        targetType: "listing_report",
        targetId: String(input.reportId),
        details: {
          listingId: existing.listing_id,
          userId: existing.user_id,
          reason: existing.reason,
          previousStatus: existing.status
        },
        now
      });
    });
  }
  const row = selectJoinedReport(db, input.reportId);
  if (!row) return { ok: false, status: 404, error: "Жалоба не найдена" };
  return { ok: true, report: toReportDTO(db, row) };
}

/** Для проверок/диагностики: валидные причины и статусы (без дублирования строк в других модулях). */
export const REPORT_REASONS = LISTING_REPORT_REASONS;
export const REPORT_STATUSES = LISTING_REPORT_STATUSES;
