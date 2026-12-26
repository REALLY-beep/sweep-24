/**
 * Жалобы пользователей на объявления: причины, статусы и DTO для Mini App,
 * админ-панели и бота. Без Node-only импортов — модуль общий для сервера и UI.
 */

export const LISTING_REPORT_REASONS = ["scam", "spam", "irrelevant", "duplicate", "other"] as const;
export type ListingReportReason = (typeof LISTING_REPORT_REASONS)[number];

export const LISTING_REPORT_REASON_LABELS: Record<ListingReportReason, string> = {
  scam: "Мошенничество или обман",
  spam: "Спам или реклама",
  irrelevant: "Не тот товар / не по теме",
  duplicate: "Дубликат объявления",
  other: "Другое"
};

/** Короткие подписи для тесных кнопок (Inline-клавиатура бота). */
export const LISTING_REPORT_REASON_SHORT_LABELS: Record<ListingReportReason, string> = {
  scam: "Мошенничество",
  spam: "Спам",
  irrelevant: "Не по теме",
  duplicate: "Дубликат",
  other: "Другое"
};

export const LISTING_REPORT_STATUSES = ["open", "resolved", "dismissed"] as const;
export type ListingReportStatus = (typeof LISTING_REPORT_STATUSES)[number];

export const LISTING_REPORT_STATUS_LABELS: Record<ListingReportStatus, string> = {
  open: "Открыта",
  resolved: "Решена",
  dismissed: "Отклонена"
};

export const LISTING_REPORT_LIMITS = {
  commentMax: 500,
  adminQueryMax: 120
} as const;

export interface ListingReportListingDTO {
  id: string;
  title: string;
  price: number;
  city: string;
  url: string;
  source: string;
  sellerName: string;
}

export interface ListingReportDTO {
  id: number;
  listingId: string;
  /** Ключ профиля автора: `default` (владелец/локальный ПК) или числовой Telegram id. */
  userId: string;
  telegramUserId: string | null;
  username: string | null;
  firstName: string | null;
  reason: ListingReportReason;
  comment: string | null;
  status: ListingReportStatus;
  createdAt: number;
  updatedAt: number;
  reviewedAt: number | null;
  reviewedBy: string | null;
  listing: ListingReportListingDTO | null;
}

export interface ListingReportListDTO {
  items: ListingReportDTO[];
  total: number;
  /** Сколько всего открытых жалоб в базе (независимо от фильтра списка). */
  openCount: number;
  limit: number;
  offset: number;
}

export interface ListingReportSubmitDTO {
  report: ListingReportDTO;
  created: boolean;
}

export interface UserListingReportDTO {
  report: ListingReportDTO | null;
}

export function isListingReportReason(value: unknown): value is ListingReportReason {
  return typeof value === "string" && (LISTING_REPORT_REASONS as readonly string[]).includes(value);
}

export function isListingReportStatus(value: unknown): value is ListingReportStatus {
  return typeof value === "string" && (LISTING_REPORT_STATUSES as readonly string[]).includes(value);
}
