/**
 * Зеркало серверной подписки для привязанного настольного пульта.
 *
 * Настольный пульт и сервер синхронизации работают с разными базами SQLite:
 * подписка оформляется в Telegram (Mini App/бот) и хранится в базе сервера.
 * При привязке устройства пульт периодически читает `GET /api/subscription`
 * (и историю платежей) по device-токену и сохраняет снимок в meta локальной
 * базы. Пока устройство привязано, `subscriptions.ts` использует это зеркало
 * как источник истины для профиля `default`. При отвязке/отзыве/смене адреса
 * сервера зеркало очищается, и пульт возвращается к локальной подписке.
 */
import {
  normalizeTariffSettings,
  type PaymentCurrency,
  type PaymentDTO,
  type PaymentProvider,
  type PaymentStatus,
  type ReceiptKind,
  type TariffSettings
} from "../../shared/subscription";
import { getMeta, setMeta, type Db } from "../db";

export const SUBSCRIPTION_MIRROR_META_KEY = "sync.subscription_mirror";
export const SUBSCRIPTION_PAYMENTS_MIRROR_META_KEY = "sync.subscription_payments_mirror";

export interface SubscriptionMirror {
  /** Момент последнего успешного чтения состояния с сервера (мс). */
  syncedAt: number;
  startedAt: number | null;
  expiresAt: number | null;
  banned: boolean;
  banReason: string | null;
  tariff: TariffSettings;
}

export interface SubscriptionPaymentsMirror {
  syncedAt: number;
  items: PaymentDTO[];
}

const PAYMENT_PROVIDERS: readonly PaymentProvider[] = ["stars", "kaspi", "usdt", "admin"];
const PAYMENT_STATUSES: readonly PaymentStatus[] = ["pending", "approved", "rejected", "cancelled"];
const PAYMENT_CURRENCIES: readonly PaymentCurrency[] = ["XTR", "KZT", "USDT"];
const RECEIPT_KINDS: readonly ReceiptKind[] = ["text", "url", "qr", "photo", "document", "manual"];
const MAX_MIRRORED_PAYMENTS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableNonNegativeFinite(value: unknown): value is number | null {
  return value === null || isNonNegativeFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function cleanBanReason(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean ? clean.slice(0, 300) : null;
}

function parseMirrorObject(value: unknown): SubscriptionMirror | null {
  if (!isRecord(value)) return null;
  if (!isNonNegativeFinite(value.syncedAt)) return null;
  if (typeof value.banned !== "boolean") return null;
  if (!isNullableNonNegativeFinite(value.startedAt) || !isNullableNonNegativeFinite(value.expiresAt)) return null;
  const banReason = cleanBanReason(value.banReason);
  if (banReason === undefined) return null;
  if (!isRecord(value.tariff)) return null;
  return {
    syncedAt: Math.trunc(value.syncedAt),
    startedAt: value.startedAt === null ? null : Math.trunc(value.startedAt),
    expiresAt: value.expiresAt === null ? null : Math.trunc(value.expiresAt),
    banned: value.banned,
    banReason,
    tariff: normalizeTariffSettings(value.tariff)
  };
}

/** Разбирает ответ `GET /api/subscription` сервера синхронизации в зеркало. */
export function parseSubscriptionInfoResponse(body: unknown, syncedAt: number): SubscriptionMirror | null {
  if (!isRecord(body)) return null;
  return parseMirrorObject({
    syncedAt,
    startedAt: body.startedAt,
    expiresAt: body.expiresAt,
    banned: body.banned,
    banReason: body.banReason,
    tariff: body.tariff
  });
}

export function getSubscriptionMirror(db: Db): SubscriptionMirror | null {
  const raw = getMeta(db, SUBSCRIPTION_MIRROR_META_KEY);
  if (!raw) return null;
  try {
    return parseMirrorObject(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function saveSubscriptionMirror(db: Db, mirror: SubscriptionMirror): void {
  setMeta(db, SUBSCRIPTION_MIRROR_META_KEY, JSON.stringify(mirror));
}

function parsePayment(value: unknown): PaymentDTO | null {
  if (!isRecord(value)) return null;
  const {
    id,
    provider,
    status,
    amount,
    currency,
    days,
    createdAt,
    updatedAt,
    paidAt,
    reviewedAt,
    note,
    operationId,
    receiptUrl,
    receiptKind,
    riskFlags
  } = value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) return null;
  if (typeof provider !== "string" || !PAYMENT_PROVIDERS.includes(provider as PaymentProvider)) return null;
  if (typeof status !== "string" || !PAYMENT_STATUSES.includes(status as PaymentStatus)) return null;
  if (typeof currency !== "string" || !PAYMENT_CURRENCIES.includes(currency as PaymentCurrency)) return null;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return null;
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 0) return null;
  if (!isNonNegativeFinite(createdAt) || !isNonNegativeFinite(updatedAt)) return null;
  if (!isNullableNonNegativeFinite(paidAt) || !isNullableNonNegativeFinite(reviewedAt)) return null;
  if (!isNullableString(note) || !isNullableString(operationId) || !isNullableString(receiptUrl)) return null;
  if (receiptKind !== null && (typeof receiptKind !== "string" || !RECEIPT_KINDS.includes(receiptKind as ReceiptKind))) {
    return null;
  }
  if (!Array.isArray(riskFlags) || riskFlags.length > 50 || !riskFlags.every((flag) => typeof flag === "string")) {
    return null;
  }
  return {
    id,
    provider: provider as PaymentProvider,
    status: status as PaymentStatus,
    amount,
    currency: currency as PaymentCurrency,
    days,
    createdAt: Math.trunc(createdAt),
    updatedAt: Math.trunc(updatedAt),
    paidAt: paidAt === null ? null : Math.trunc(paidAt),
    reviewedAt: reviewedAt === null ? null : Math.trunc(reviewedAt),
    note: note === null ? null : note.slice(0, 500),
    operationId: operationId === null ? null : operationId.slice(0, 200),
    receiptUrl: receiptUrl === null ? null : receiptUrl.slice(0, 1000),
    receiptKind: receiptKind === null ? null : (receiptKind as ReceiptKind),
    riskFlags: riskFlags.slice(0, 50).map((flag) => String(flag).slice(0, 100))
  };
}

function parsePaymentsMirrorObject(value: unknown): SubscriptionPaymentsMirror | null {
  if (!isRecord(value)) return null;
  if (!isNonNegativeFinite(value.syncedAt)) return null;
  if (!Array.isArray(value.items) || value.items.length > MAX_MIRRORED_PAYMENTS) return null;
  const items: PaymentDTO[] = [];
  for (const item of value.items) {
    const parsed = parsePayment(item);
    if (!parsed) return null;
    items.push(parsed);
  }
  return { syncedAt: Math.trunc(value.syncedAt), items };
}

/** Разбирает ответ `GET /api/subscription/payments` сервера синхронизации. */
export function parseSubscriptionPaymentsResponse(
  body: unknown,
  syncedAt: number
): SubscriptionPaymentsMirror | null {
  if (!isRecord(body)) return null;
  return parsePaymentsMirrorObject({ syncedAt, items: body.items });
}

export function getSubscriptionPaymentsMirror(db: Db): SubscriptionPaymentsMirror | null {
  const raw = getMeta(db, SUBSCRIPTION_PAYMENTS_MIRROR_META_KEY);
  if (!raw) return null;
  try {
    return parsePaymentsMirrorObject(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function saveSubscriptionPaymentsMirror(db: Db, mirror: SubscriptionPaymentsMirror): void {
  setMeta(db, SUBSCRIPTION_PAYMENTS_MIRROR_META_KEY, JSON.stringify(mirror));
}

/** Удаляет оба зеркала (при отвязке, отзыве устройства или смене адреса сервера). */
export function clearSubscriptionMirrors(db: Db): void {
  const remove = db.prepare("DELETE FROM meta WHERE key = ?");
  remove.run(SUBSCRIPTION_MIRROR_META_KEY);
  remove.run(SUBSCRIPTION_PAYMENTS_MIRROR_META_KEY);
}
