/**
 * Платежи подписки SWEEP (24): Telegram Stars (счёт → pre_checkout → успешная
 * оплата) и Kaspi-переводы (отправка чека → автопроверка → проверка админом).
 *
 * Все изменения баланса/статусов идут в транзакциях; повторные вызовы Stars
 * идемпотентны по `telegram_payment_charge_id`, повторная отправка того же
 * Kaspi-чека тем же пользователем возвращает существующий платёж.
 */
import { randomBytes } from "node:crypto";
import { withTransaction, type Db } from "../db";
import {
  type KaspiReceiptInput,
  type KaspiSubmitResponseDTO,
  type PaymentCurrency,
  type PaymentDTO,
  type PaymentProvider,
  type PaymentStatus,
  type ReceiptKind,
  type UsdtCheckResponseDTO,
  type UsdtInvoiceDTO
} from "../../shared/subscription";
import {
  USDT_TON_DECIMALS,
  USDT_TON_MASTER_RAW,
  normalizeTonAddress,
  tonAddressToRaw
} from "../../shared/tonAddress";
import {
  fetchUsdtTonTransfers,
  tonviewerTxUrl,
  UsdtTonApiError,
  type UsdtTonTransfer
} from "./usdtTon";
import {
  checkKaspiPublicPage,
  computeReceiptFingerprint,
  parseKaspiReceipt,
  validateReceiptDate,
  type KaspiPageCheckResult,
  type KaspiPublicPageStatus
} from "./kaspiReceipt";
import { resolveUserId } from "./profiles";
import {
  activateSubscription,
  banUser,
  getSubscriptionRecord,
  getTariffSettings,
  getUserBan,
  telegramIdForScope
} from "./subscriptions";

export interface PaymentRow {
  id: number;
  user_id: string;
  telegram_user_id: string | null;
  provider: PaymentProvider;
  status: PaymentStatus;
  amount: number;
  currency: PaymentCurrency;
  days: number;
  created_at: number;
  updated_at: number;
  invoice_payload: string | null;
  telegram_payment_charge_id: string | null;
  provider_payment_charge_id: string | null;
  operation_id: string | null;
  receipt_url: string | null;
  receipt_kind: ReceiptKind | null;
  raw_text: string | null;
  file_id: string | null;
  file_name: string | null;
  mime_type: string | null;
  fingerprint: string | null;
  public_page_status: string | null;
  risk_flags: string;
  receipt_date: number | null;
  note: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  paid_at: number | null;
}

const PAYMENT_COLUMNS = `id, user_id, telegram_user_id, provider, status, amount, currency, days,
  created_at, updated_at, invoice_payload, telegram_payment_charge_id, provider_payment_charge_id,
  operation_id, receipt_url, receipt_kind, raw_text, file_id, file_name, mime_type, fingerprint,
  public_page_status, risk_flags, receipt_date, note, reviewed_by, reviewed_at, paid_at`;

export function getPaymentRow(db: Db, id: number): PaymentRow | undefined {
  return db.prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = ?`).get(id) as PaymentRow | undefined;
}

export function parseRiskFlags(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function parseRiskFlagGroup(group: string): string[] {
  const trimmed = group.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
      }
    } catch {
      // Не-JSON строка ниже трактуется как один флаг.
    }
  }
  return [trimmed];
}

function mergeRiskFlags(...groups: (string[] | string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const group of groups) {
    if (!group) continue;
    const list = typeof group === "string" ? parseRiskFlagGroup(group) : group;
    for (const flag of list) if (flag) out.add(flag);
  }
  return [...out];
}

export function toPaymentDTO(row: PaymentRow): PaymentDTO {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    amount: Number(row.amount),
    currency: row.currency,
    days: Number(row.days),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    paidAt: row.paid_at == null ? null : Number(row.paid_at),
    reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at),
    note: row.note ?? null,
    operationId: row.operation_id ?? null,
    receiptUrl: row.receipt_url ?? null,
    receiptKind: row.receipt_kind ?? null,
    riskFlags: parseRiskFlags(row.risk_flags)
  };
}

/** Платежи пользователя (новые первыми) для Mini App/бота. */
export function listUserPayments(db: Db, userId?: string | number | null, limit = 20): PaymentDTO[] {
  const scope = resolveUserId(db, userId);
  const safeLimit = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 20;
  const rows = db
    .prepare(
      `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    )
    .all(scope, safeLimit) as unknown as PaymentRow[];
  return rows.map(toPaymentDTO);
}

// ---------------------------------------------------------------------------
// Telegram Stars
// ---------------------------------------------------------------------------

export interface StarsInvoice {
  paymentId: number;
  payload: string;
  amount: number;
  currency: "XTR";
  days: number;
  title: string;
  description: string;
}

export type StarsInvoiceResult =
  | { ok: true; invoice: StarsInvoice }
  | { ok: false; status: 403 | 409; error: string };

/** Создаёт новый счёт Stars и отменяет прежние неоплаченные счета этого профиля. */
export function createStarsInvoice(
  db: Db,
  userId?: string | number | null,
  opts: { now?: number } = {}
): StarsInvoiceResult {
  const scope = resolveUserId(db, userId);
  const now = opts.now ?? Date.now();
  if (getUserBan(db, scope)) {
    return { ok: false, status: 403, error: "Отправка платежей ограничена: пользователь заблокирован" };
  }
  const tariff = getTariffSettings(db);
  const amount = tariff.starsAmount;
  const days = tariff.durationDays;
  if (!Number.isSafeInteger(amount) || amount < 1) {
    return { ok: false, status: 409, error: "Цена подписки в Stars настроена некорректно" };
  }
  const payload = `sw24_${randomBytes(18).toString("hex")}`;
  const telegramUserId = telegramIdForScope(db, scope);
  const paymentId = withTransaction(db, () => {
    db.prepare(
      `UPDATE payments SET status = 'cancelled', updated_at = ?, note = COALESCE(note, ?)
       WHERE user_id = ? AND provider = 'stars' AND status = 'pending'`
    ).run(now, "Заменён новым счётом", scope);
    const res = db
      .prepare(
        `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
           created_at, updated_at, invoice_payload, risk_flags)
         VALUES (?, ?, 'stars', 'pending', ?, 'XTR', ?, ?, ?, ?, '[]')`
      )
      .run(scope, telegramUserId, amount, days, now, now, payload);
    return Number(res.lastInsertRowid);
  });
  return {
    ok: true,
    invoice: {
      paymentId,
      payload,
      amount,
      currency: "XTR",
      days,
      title: `SWEEP (24) — подписка на ${days} дн.`,
      description:
        "Безлимит активных поисков, синхронизация ПК↔сервер, Telegram-уведомления, дайджест и fast-режим."
    }
  };
}

export interface StarsPreCheckoutInput {
  payload: unknown;
  amount: unknown;
  currency?: unknown;
  telegramUserId?: string | number | null;
}

export type StarsPreCheckoutResult = { ok: true; payment: PaymentRow } | { ok: false; error: string };

/** Проверка pre_checkout_query перед списанием Stars. */
export function verifyStarsPreCheckout(
  db: Db,
  input: StarsPreCheckoutInput,
  opts: { now?: number } = {}
): StarsPreCheckoutResult {
  void opts;
  if (typeof input.payload !== "string" || !input.payload) return { ok: false, error: "Некорректный счёт" };
  const payment = db
    .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE provider = 'stars' AND invoice_payload = ?`)
    .get(input.payload) as PaymentRow | undefined;
  if (!payment) return { ok: false, error: "Счёт не найден" };
  if (payment.status !== "pending") return { ok: false, error: "Счёт уже неактуален — создайте новый" };
  const scope = resolveUserId(db, input.telegramUserId);
  if (scope !== payment.user_id) return { ok: false, error: "Счёт принадлежит другому пользователю" };
  if (getUserBan(db, scope)) return { ok: false, error: "Отправка платежей ограничена: пользователь заблокирован" };
  const amount = typeof input.amount === "number" ? input.amount : Number(input.amount);
  if (!Number.isFinite(amount) || amount !== Number(payment.amount)) {
    return { ok: false, error: "Сумма счёта не совпадает" };
  }
  if (input.currency !== undefined && String(input.currency).toUpperCase() !== "XTR") {
    return { ok: false, error: "Валюта счёта не совпадает" };
  }
  return { ok: true, payment };
}

export interface StarsCompleteInput {
  payload: unknown;
  telegramPaymentChargeId: unknown;
  providerPaymentChargeId?: unknown;
  amount: unknown;
  currency?: unknown;
  telegramUserId?: string | number | null;
}

export type StarsCompleteResult =
  | { ok: true; payment: PaymentDTO; alreadyProcessed: boolean; expiresAt: number | null }
  | { ok: false; error: string; payment?: PaymentDTO };

function cleanChargeId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().slice(0, 200);
  return clean || null;
}

/**
 * Завершает оплату Stars: идемпотентно по telegram_payment_charge_id,
 * продлевает подписку от max(now, expires_at) на дни счёта.
 */
export function completeStarsPayment(
  db: Db,
  input: StarsCompleteInput,
  opts: { now?: number } = {}
): StarsCompleteResult {
  const now = opts.now ?? Date.now();
  const payload = typeof input.payload === "string" ? input.payload : "";
  const chargeId = cleanChargeId(input.telegramPaymentChargeId);
  if (!payload) return { ok: false, error: "Некорректный счёт" };
  if (!chargeId) return { ok: false, error: "Не указан идентификатор платежа Telegram" };
  const scope = resolveUserId(db, input.telegramUserId);
  const providerChargeId = cleanChargeId(input.providerPaymentChargeId);

  return withTransaction(db, (): StarsCompleteResult => {
    const byCharge = db
      .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE telegram_payment_charge_id = ?`)
      .get(chargeId) as PaymentRow | undefined;
    if (byCharge) {
      if (byCharge.provider !== "stars" || byCharge.invoice_payload !== payload || byCharge.user_id !== scope) {
        return { ok: false, error: "Идентификатор платежа уже использован для другого счёта" };
      }
      const sub = getSubscriptionRecord(db, scope);
      return {
        ok: true,
        payment: toPaymentDTO(byCharge),
        alreadyProcessed: true,
        expiresAt: sub?.expiresAt ?? null
      };
    }

    const payment = db
      .prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE provider = 'stars' AND invoice_payload = ?`)
      .get(payload) as PaymentRow | undefined;
    if (!payment) return { ok: false, error: "Счёт не найден" };
    if (payment.user_id !== scope) return { ok: false, error: "Счёт принадлежит другому пользователю" };
    if (payment.status === "approved") {
      // Тот же счёт уже закрыт другим charge id — не продлеваем повторно.
      return { ok: false, error: "Счёт уже оплачен другим платежом", payment: toPaymentDTO(payment) };
    }
    if (payment.status === "rejected") {
      return { ok: false, error: "Счёт отклонён — обратитесь в поддержку", payment: toPaymentDTO(payment) };
    }
    if (getUserBan(db, scope)) return { ok: false, error: "Отправка платежей ограничена: пользователь заблокирован" };

    const amount = typeof input.amount === "number" ? input.amount : Number(input.amount);
    const currency = input.currency === undefined ? "XTR" : String(input.currency).toUpperCase();
    const amountOk = Number.isFinite(amount) && amount === Number(payment.amount);
    const currencyOk = currency === "XTR";
    if (!amountOk || !currencyOk) {
      const flags = mergeRiskFlags(payment.risk_flags, "stars_mismatch");
      db.prepare("UPDATE payments SET risk_flags = ?, note = COALESCE(note, ?), updated_at = ? WHERE id = ?").run(
        JSON.stringify(flags),
        "Параметры successful_payment не совпали со счётом",
        now,
        payment.id
      );
      return {
        ok: false,
        error: "Параметры платежа не совпали со счётом — платёж передан на проверку",
        payment: toPaymentDTO(getPaymentRow(db, payment.id) as PaymentRow)
      };
    }

    const activation = activateSubscription(db, payment.user_id, Number(payment.days), {
      paymentId: payment.id,
      now
    });
    db.prepare(
      `UPDATE payments SET status = 'approved', updated_at = ?, paid_at = ?, reviewed_at = ?,
         telegram_payment_charge_id = ?, provider_payment_charge_id = ?
       WHERE id = ? AND status IN ('pending', 'cancelled')`
    ).run(now, now, now, chargeId, providerChargeId, payment.id);
    const updated = getPaymentRow(db, payment.id) as PaymentRow;
    return { ok: true, payment: toPaymentDTO(updated), alreadyProcessed: false, expiresAt: activation.expiresAt };
  });
}

// ---------------------------------------------------------------------------
// Kaspi
// ---------------------------------------------------------------------------

const RECEIPT_KINDS: readonly ReceiptKind[] = ["text", "url", "qr", "photo", "document", "manual"];
const MANUAL_KINDS = new Set<ReceiptKind>(["photo", "document", "manual"]);

export interface KaspiSubmitOptions {
  now?: number;
  fetchImpl?: typeof fetch;
  /** Таймаут запроса публичной страницы (мс), для тестов/настройки. */
  pageTimeoutMs?: number;
}

export type KaspiSubmitResult =
  | { ok: true; duplicate: boolean; message: string; payment: PaymentDTO }
  | { ok: false; status: 400 | 403; error: string; banned?: boolean; payment?: PaymentDTO };

interface NormalizedKaspiInput {
  text: string;
  url: string;
  kind: ReceiptKind | null;
  fileId: string | null;
  fileName: string | null;
  mimeType: string | null;
  fingerprintInput: string | null;
  manual: boolean;
}

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, max);
}

function cleanShort(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
  return clean || null;
}

function normalizeKaspiInput(input: KaspiReceiptInput): NormalizedKaspiInput {
  const text = cleanText(input.text, 4000);
  const url = cleanShort(input.url, 2048) ?? "";
  const fileId = cleanShort(input.fileId, 300);
  const fileName = cleanShort(input.fileName, 200);
  const mimeType = cleanShort(input.mimeType, 120)?.toLowerCase() ?? null;
  const fingerprintInput = cleanShort(input.fingerprint, 160);
  const kind = typeof input.kind === "string" && (RECEIPT_KINDS as readonly string[]).includes(input.kind)
    ? (input.kind as ReceiptKind)
    : null;
  const manual = input.manual === true || (kind !== null && MANUAL_KINDS.has(kind)) || Boolean(fileId);
  return { text, url, kind, fileId, fileName, mimeType, fingerprintInput, manual };
}

function detectKind(input: NormalizedKaspiInput): ReceiptKind {
  if (input.kind) return input.kind;
  if (input.fileId || input.fileName) {
    if (input.mimeType?.startsWith("image/")) return "photo";
    if (input.mimeType?.includes("pdf") || /\.pdf$/i.test(input.fileName ?? "")) return "document";
    return "document";
  }
  const onlyUrl = !input.text && input.url;
  if (onlyUrl) return "url";
  if (/^https?:\/\//i.test(input.text.trim()) && !/\s/.test(input.text.trim())) return "url";
  return "text";
}

interface ActiveDuplicate {
  payment: PaymentRow;
  operationMatch: boolean;
  fingerprintMatch: boolean;
}

function findActiveDuplicate(
  db: Db,
  operationId: string | null,
  fingerprint: string | null
): ActiveDuplicate | null {
  if (!operationId && !fingerprint) return null;
  const clauses: string[] = [];
  const args: string[] = [];
  if (operationId) {
    clauses.push("operation_id = ?");
    args.push(operationId);
  }
  if (fingerprint) {
    clauses.push("fingerprint = ?");
    args.push(fingerprint);
  }
  const row = db
    .prepare(
      `SELECT ${PAYMENT_COLUMNS} FROM payments
       WHERE provider = 'kaspi' AND status IN ('pending', 'approved') AND (${clauses.join(" OR ")})
       ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, id ASC LIMIT 1`
    )
    .get(...args) as PaymentRow | undefined;
  if (!row) return null;
  return {
    payment: row,
    operationMatch: Boolean(operationId && row.operation_id === operationId),
    fingerprintMatch: Boolean(fingerprint && row.fingerprint === fingerprint)
  };
}

interface InsertKaspiPayment {
  scope: string;
  telegramUserId: string | null;
  status: "pending" | "rejected";
  amount: number;
  days: number;
  kind: ReceiptKind;
  rawText: string | null;
  receiptUrl: string | null;
  fileId: string | null;
  fileName: string | null;
  mimeType: string | null;
  fingerprint: string | null;
  operationId: string | null;
  receiptDate: number | null;
  publicPageStatus: KaspiPublicPageStatus;
  riskFlags: string[];
  note: string | null;
  now: number;
}

function insertKaspiPayment(db: Db, p: InsertKaspiPayment): PaymentRow {
  const res = db
    .prepare(
      `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
         created_at, updated_at, operation_id, receipt_url, receipt_kind, raw_text, file_id,
         file_name, mime_type, fingerprint, public_page_status, risk_flags, receipt_date,
         note, reviewed_by, reviewed_at)
       VALUES (?, ?, 'kaspi', ?, ?, 'KZT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      p.scope,
      p.telegramUserId,
      p.status,
      p.amount,
      p.days,
      p.now,
      p.now,
      p.operationId,
      p.receiptUrl,
      p.kind,
      p.rawText,
      p.fileId,
      p.fileName,
      p.mimeType,
      p.fingerprint,
      p.publicPageStatus,
      JSON.stringify(p.riskFlags),
      p.receiptDate,
      p.note,
      p.status === "rejected" ? "system" : null,
      p.status === "rejected" ? p.now : null
    );
  return getPaymentRow(db, Number(res.lastInsertRowid)) as PaymentRow;
}

function duplicatePunishResult(
  db: Db,
  base: Omit<InsertKaspiPayment, "status" | "note" | "riskFlags" | "publicPageStatus">,
  dup: ActiveDuplicate,
  kind: ReceiptKind,
  now: number
): { ok: false; status: 400; error: string; banned: true; payment: PaymentDTO } {
  const flags: string[] = [];
  if (dup.operationMatch) flags.push("duplicate_operation");
  if (dup.fingerprintMatch) flags.push("duplicate_fingerprint");
  if (flags.length === 0) flags.push("duplicate_fingerprint");
  const error = "Этот чек уже использован другим пользователем. Отправка чеков заблокирована.";
  const rejected = withTransaction(db, () => {
    const row = insertKaspiPayment(db, {
      ...base,
      status: "rejected",
      kind,
      publicPageStatus: "not_checked",
      riskFlags: flags,
      note: "Повторная отправка чека другого пользователя",
      now
    });
    banUser(db, base.scope, {
      reason: "Повторная отправка чека другого пользователя",
      bannedBy: "system",
      now
    });
    return row;
  });
  return { ok: false, status: 400, error, banned: true, payment: toPaymentDTO(rejected) };
}

function duplicateOk(payment: PaymentRow): KaspiSubmitResult {
  return {
    ok: true,
    duplicate: true,
    payment: toPaymentDTO(payment),
    message: payment.status === "approved" ? "Этот чек уже одобрен." : "Этот чек уже отправлен и ожидает проверки."
  };
}

/**
 * Принимает Kaspi-чек: проверяет домен, номер операции, сумму, дату, уникальность
 * и (если передан fetchImpl) публичную страницу. Возвращает итог для API/бота.
 */
export async function submitKaspiReceipt(
  db: Db,
  userId: string | number | null | undefined,
  input: KaspiReceiptInput,
  opts: KaspiSubmitOptions = {}
): Promise<KaspiSubmitResult> {
  const now = opts.now ?? Date.now();
  const scope = resolveUserId(db, userId);
  const telegramUserId = telegramIdForScope(db, scope);
  const tariff = getTariffSettings(db);
  const amount = tariff.kaspiAmountKzt;
  const days = tariff.durationDays;
  const normalized = normalizeKaspiInput(input);

  if (getUserBan(db, scope)) {
    return { ok: false, status: 403, error: "Отправка чеков ограничена: пользователь заблокирован", banned: true };
  }
  const hasContent = Boolean(
    normalized.text || normalized.url || normalized.fileId || normalized.fileName || normalized.manual
  );
  if (!hasContent) {
    return { ok: false, status: 400, error: "Пришлите текст, ссылку, QR, фото или PDF чека Kaspi" };
  }
  const kind = detectKind(normalized);
  const hasFileIdentity = Boolean(normalized.fileId || normalized.fileName || normalized.fingerprintInput);
  const fingerprint = normalized.manual && hasFileIdentity
    ? computeReceiptFingerprint({
        fileId: normalized.fileId ?? undefined,
        fileName: normalized.fileName ?? undefined,
        mimeType: normalized.mimeType ?? undefined,
        fingerprint: normalized.fingerprintInput ?? undefined
      })
    : computeReceiptFingerprint({
        text: normalized.text,
        url: normalized.url,
        fileId: normalized.fileId ?? undefined,
        fileName: normalized.fileName ?? undefined,
        mimeType: normalized.mimeType ?? undefined,
        fingerprint: normalized.fingerprintInput ?? undefined
      });

  const base: Omit<InsertKaspiPayment, "status" | "note" | "riskFlags" | "publicPageStatus"> = {
    scope,
    telegramUserId,
    amount,
    days,
    kind,
    rawText: normalized.text ? normalized.text.slice(0, 4000) : null,
    receiptUrl: normalized.url || null,
    fileId: normalized.fileId,
    fileName: normalized.fileName,
    mimeType: normalized.mimeType,
    fingerprint,
    operationId: null,
    receiptDate: null,
    now
  };

  // Ручная проверка: фото/PDF/manual — сразу pending, без автоблокировки.
  if (normalized.manual) {
    return withTransaction(db, (): KaspiSubmitResult => {
      const dup = findActiveDuplicate(db, null, fingerprint);
      if (dup) {
        if (dup.payment.user_id === scope) return duplicateOk(dup.payment);
        return duplicatePunishResult(db, base, dup, kind, now);
      }
      const row = insertKaspiPayment(db, {
        ...base,
        status: "pending",
        kind,
        publicPageStatus: "not_checked",
        riskFlags: ["manual_review"],
        note: null,
        now
      });
      return {
        ok: true,
        duplicate: false,
        payment: toPaymentDTO(row),
        message: "Чек принят и ожидает ручной проверки администратора."
      };
    });
  }

  const parsed = parseKaspiReceipt({
    text: normalized.text,
    url: normalized.url,
    fileId: normalized.fileId ?? undefined,
    fileName: normalized.fileName ?? undefined,
    mimeType: normalized.mimeType ?? undefined,
    fingerprint: normalized.fingerprintInput ?? undefined
  });
  const fp = parsed.fingerprint ?? fingerprint;
  const parsedBase: Omit<InsertKaspiPayment, "status" | "note" | "riskFlags" | "publicPageStatus"> = {
    ...base,
    fingerprint: fp,
    kind,
    operationId: parsed.operationId,
    receiptDate: parsed.receiptDate,
    receiptUrl: (parsed.publicUrl ?? parsed.officialUrls[0] ?? normalized.url) || null
  };

  // Быстрая проверка дублей до сети: тот же чек другим пользователем — бан сразу.
  const preDup = findActiveDuplicate(db, parsed.operationId, fp);
  if (preDup) {
    if (preDup.payment.user_id === scope) return duplicateOk(preDup.payment);
    return duplicatePunishResult(db, parsedBase, preDup, kind, now);
  }

  // Явная подделка: неофициальный «kaspi»-домен → отказ и бан.
  if (parsed.suspiciousUrl) {
    const error = "Чек не прошёл проверку: ссылка ведёт на неофициальный домен Kaspi. Отправка чеков заблокирована.";
    return withTransaction(db, () => {
      const row = insertKaspiPayment(db, {
        ...parsedBase,
        receiptUrl: parsed.suspiciousUrl ? parsed.suspiciousUrl.slice(0, 500) : parsedBase.receiptUrl,
        status: "rejected",
        kind,
        publicPageStatus: "not_checked",
        riskFlags: ["unofficial_domain"],
        note: "Неофициальный домен Kaspi",
        now
      });
      banUser(db, scope, { reason: "Поддельный чек Kaspi (неофициальный домен)", bannedBy: "system", now });
      return { ok: false, status: 400 as const, error, banned: true as const, payment: toPaymentDTO(row) };
    });
  }

  const rejectNoBan = (flags: string[], error: string): KaspiSubmitResult => {
    const row = withTransaction(db, () =>
      insertKaspiPayment(db, {
        ...parsedBase,
        status: "rejected",
        kind,
        publicPageStatus: "not_checked",
        riskFlags: flags,
        note: error.slice(0, 500),
        now
      })
    );
    return { ok: false, status: 400, error, payment: toPaymentDTO(row) };
  };

  if (!parsed.operationId) {
    return rejectNoBan(
      ["operation_id_missing"],
      "Не удалось распознать номер операции в чеке. Пришлите чек Kaspi целиком: PDF, фото, текст или ссылку."
    );
  }
  if (parsed.amountKzt === null) {
    return rejectNoBan(["amount_missing"], "Не удалось распознать сумму перевода в чеке Kaspi.");
  }
  if (parsed.amountKzt !== amount) {
    return rejectNoBan(
      ["amount_mismatch"],
      `Сумма чека ${parsed.amountKzt} ₸ не совпадает со стоимостью подписки ${amount} ₸.`
    );
  }
  const dateStatus = validateReceiptDate(parsed.receiptDate, now);
  if (dateStatus === "missing") {
    return rejectNoBan(["date_missing"], "Не удалось распознать дату операции в чеке Kaspi.");
  }
  if (dateStatus === "invalid") {
    return rejectNoBan(
      ["date_invalid"],
      "Дата чека вне допустимого периода: чек должен быть свежим (не в будущем и не старше 30 дней)."
    );
  }

  // Публичная страница: проверяем, только если она есть и передан сетевой стек.
  let pageCheck: KaspiPageCheckResult;
  if (parsed.publicUrl && opts.fetchImpl) {
    pageCheck = await checkKaspiPublicPage(
      parsed.publicUrl,
      { operationId: parsed.operationId, amountKzt: parsed.amountKzt },
      opts.fetchImpl,
      { timeoutMs: opts.pageTimeoutMs }
    );
  } else if (parsed.publicUrl) {
    pageCheck = { status: "unverified", detail: "проверка публичной страницы не выполнялась" };
  } else {
    pageCheck = { status: "not_checked", detail: "в чеке нет публичной ссылки" };
  }

  if (pageCheck.status === "mismatch") {
    const error = "Чек не прошёл проверку публичной страницы Kaspi. Отправка чеков заблокирована.";
    return withTransaction(db, () => {
      const row = insertKaspiPayment(db, {
        ...parsedBase,
        status: "rejected",
        kind,
        publicPageStatus: "mismatch",
        riskFlags: ["public_page_mismatch"],
        note: `Публичная страница не подтверждает чек: ${pageCheck.detail}`.slice(0, 500),
        now
      });
      banUser(db, scope, {
        reason: "Поддельный чек Kaspi (несовпадение публичной страницы)",
        bannedBy: "system",
        now
      });
      return { ok: false, status: 400 as const, error, banned: true as const, payment: toPaymentDTO(row) };
    });
  }

  const publicPageStatus: KaspiPublicPageStatus = pageCheck.status;
  const riskFlags: string[] = [];
  if (pageCheck.status === "unverified" && parsed.publicUrl) riskFlags.push("public_page_unverified");

  return withTransaction(db, (): KaspiSubmitResult => {
    // Повторная проверка внутри транзакции: пока шёл запрос страницы, чек мог прийти ещё раз.
    const dup = findActiveDuplicate(db, parsed.operationId, fp);
    if (dup) {
      if (dup.payment.user_id === scope) return duplicateOk(dup.payment);
      return duplicatePunishResult(db, parsedBase, dup, kind, now);
    }
    const row = insertKaspiPayment(db, {
      ...parsedBase,
      status: "pending",
      kind,
      publicPageStatus,
      riskFlags,
      note: null,
      now
    });
    return {
      ok: true,
      duplicate: false,
      payment: toPaymentDTO(row),
      message: "Чек принят и ожидает проверки администратором."
    };
  });
}

/** Публичный ответ API для успешной отправки чека. */
export function toKaspiSubmitResponse(result: Extract<KaspiSubmitResult, { ok: true }>): KaspiSubmitResponseDTO {
  return { ok: true, duplicate: result.duplicate, message: result.message, payment: result.payment };
}

// ---------------------------------------------------------------------------
// USDT (TON)
// ---------------------------------------------------------------------------

/** Префикс комментария (memo) к переводу USDT: по нему платёж привязывается к счёту. */
export const USDT_MEMO_PREFIX = "sw24-usdt-";
/** Допустимое расхождение часов: перевод не старше 5 минут до создания счёта и не из будущего > 10 минут. */
const USDT_PAST_TOLERANCE_MS = 5 * 60_000;
const USDT_FUTURE_TOLERANCE_MS = 10 * 60_000;
const USDT_MAX_OFFSET_CENTS = 99;

function usdtBaseCents(amount: number): number {
  return Math.round(amount * 100);
}

function usdtAmountMicro(amount: number): bigint | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const micro = Math.round(amount * 10 ** USDT_TON_DECIMALS);
  if (!Number.isSafeInteger(micro) || micro <= 0) return null;
  return BigInt(micro);
}

function usdtInvoiceAddress(db: Db): string {
  const tariff = getTariffSettings(db);
  return normalizeTonAddress(tariff.usdtAddress) ?? tariff.usdtAddress;
}

function toUsdtInvoiceDTO(row: PaymentRow, address: string): UsdtInvoiceDTO | null {
  if (!row.invoice_payload) return null;
  return {
    paymentId: Number(row.id),
    amount: Number(row.amount),
    currency: "USDT",
    days: Number(row.days),
    address,
    memo: row.invoice_payload,
    createdAt: Number(row.created_at)
  };
}

function createUniqueUsdtMemo(db: Db): string {
  for (let attempt = 0; attempt < 5; attempt++) {
    const memo = `${USDT_MEMO_PREFIX}${randomBytes(8).toString("hex")}`;
    const exists = db.prepare("SELECT 1 AS x FROM payments WHERE invoice_payload = ? LIMIT 1").get(memo);
    if (!exists) return memo;
  }
  return `${USDT_MEMO_PREFIX}${randomBytes(16).toString("hex")}`;
}

export interface CreateUsdtInvoiceOptions {
  now?: number;
  /** true — отменить прежний pending-счёт пользователя и создать новый с уникальной суммой. */
  rotate?: boolean;
}

export type UsdtInvoiceCreateResult =
  | { ok: true; reused: boolean; invoice: UsdtInvoiceDTO }
  | { ok: false; status: 403 | 409; error: string };

/**
 * Создаёт (или переиспользует) pending-счёт USDT (TON) с точной суммой:
 * базовая цена тарифа + свободный уникальный offset 1..99 центов и memo `sw24-usdt-...`.
 */
export function createUsdtInvoice(
  db: Db,
  userId?: string | number | null,
  opts: CreateUsdtInvoiceOptions = {}
): UsdtInvoiceCreateResult {
  const scope = resolveUserId(db, userId);
  const now = Math.trunc(opts.now ?? Date.now());
  if (getUserBan(db, scope)) {
    return { ok: false, status: 403, error: "Отправка платежей ограничена: пользователь заблокирован" };
  }
  const tariff = getTariffSettings(db);
  const baseCents = usdtBaseCents(tariff.usdtAmount);
  const days = tariff.durationDays;
  const address = normalizeTonAddress(tariff.usdtAddress);
  if (!Number.isFinite(tariff.usdtAmount) || !Number.isInteger(baseCents) || baseCents <= 0) {
    return { ok: false, status: 409, error: "Цена подписки в USDT настроена некорректно" };
  }
  if (!Number.isInteger(days) || days < 1) {
    return { ok: false, status: 409, error: "Длительность подписки настроена некорректно" };
  }
  if (!address) {
    return { ok: false, status: 409, error: "TON-адрес для оплаты USDT настроен некорректно" };
  }

  if (!opts.rotate) {
    const existing = db
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments
         WHERE user_id = ? AND provider = 'usdt' AND status = 'pending' AND invoice_payload IS NOT NULL
         ORDER BY created_at DESC, id DESC LIMIT 1`
      )
      .get(scope) as PaymentRow | undefined;
    if (existing) {
      const offset = usdtBaseCents(Number(existing.amount)) - baseCents;
      const consistent = offset >= 1 && offset <= USDT_MAX_OFFSET_CENTS && Number(existing.days) === days;
      if (consistent) {
        const invoice = toUsdtInvoiceDTO(existing, address);
        if (invoice) return { ok: true, reused: true, invoice };
      }
    }
  }

  return withTransaction(db, (): UsdtInvoiceCreateResult => {
    // Повторная проверка внутри транзакции: переиспользуем актуальный pending или отменяем старые.
    if (!opts.rotate) {
      const existing = db
        .prepare(
          `SELECT ${PAYMENT_COLUMNS} FROM payments
           WHERE user_id = ? AND provider = 'usdt' AND status = 'pending' AND invoice_payload IS NOT NULL
           ORDER BY created_at DESC, id DESC LIMIT 1`
        )
        .get(scope) as PaymentRow | undefined;
      if (existing) {
        const offset = usdtBaseCents(Number(existing.amount)) - baseCents;
        if (offset >= 1 && offset <= USDT_MAX_OFFSET_CENTS && Number(existing.days) === days) {
          const invoice = toUsdtInvoiceDTO(existing, address);
          if (invoice) return { ok: true, reused: true, invoice };
        }
      }
    }
    db.prepare(
      `UPDATE payments SET status = 'cancelled', updated_at = ?, note = COALESCE(note, ?)
       WHERE user_id = ? AND provider = 'usdt' AND status = 'pending'`
    ).run(
      now,
      opts.rotate ? "Заменён новым счётом USDT" : "Устаревший счёт USDT заменён новым",
      scope
    );

    const pendingRows = db
      .prepare("SELECT amount FROM payments WHERE provider = 'usdt' AND status = 'pending'")
      .all() as unknown as { amount: number }[];
    const usedOffsets = new Set<number>();
    for (const row of pendingRows) {
      const cents = usdtBaseCents(Number(row.amount));
      const offset = cents - baseCents;
      if (offset >= 1 && offset <= USDT_MAX_OFFSET_CENTS) usedOffsets.add(offset);
    }
    let offset = 0;
    for (let candidate = 1; candidate <= USDT_MAX_OFFSET_CENTS; candidate++) {
      if (!usedOffsets.has(candidate)) {
        offset = candidate;
        break;
      }
    }
    if (offset === 0) {
      return {
        ok: false,
        status: 409,
        error: "Свободных сумм для оплаты USDT временно нет — попробуйте позже"
      };
    }
    const amount = (baseCents + offset) / 100;
    const memo = createUniqueUsdtMemo(db);
    const res = db
      .prepare(
        `INSERT INTO payments(user_id, telegram_user_id, provider, status, amount, currency, days,
           created_at, updated_at, invoice_payload, risk_flags)
         VALUES (?, ?, 'usdt', 'pending', ?, 'USDT', ?, ?, ?, ?, '[]')`
      )
      .run(scope, telegramIdForScope(db, scope), amount, days, now, now, memo);
    const row = getPaymentRow(db, Number(res.lastInsertRowid)) as PaymentRow;
    const invoice = toUsdtInvoiceDTO(row, address) as UsdtInvoiceDTO;
    return { ok: true, reused: false, invoice };
  });
}

export interface ApplyUsdtTransfersOptions {
  now?: number;
  /** Ожидаемый TON-адрес получателя; по умолчанию — из настроек тарифа. */
  address?: string | null;
}

/**
 * Сопоставляет входящие JettonTransfer с pending-счетами USDT и активирует
 * подписку. Идемпотентно по `event_id` (operation_id); повторный вызов не продлевает
 * подписку дважды. Возвращает одобренные этим вызовом платежи.
 */
export function applyUsdtTransfers(
  db: Db,
  transfers: UsdtTonTransfer[],
  opts: ApplyUsdtTransfersOptions = {}
): PaymentDTO[] {
  const now = opts.now ?? Date.now();
  const tariff = getTariffSettings(db);
  const recipientRaw = tonAddressToRaw(opts.address ?? tariff.usdtAddress);
  if (!recipientRaw) return [];
  const activated: PaymentDTO[] = [];
  // Старые переводы обрабатываем первыми: так понятнее порядок при нескольких оплатах.
  const ordered = [...transfers].sort((a, b) => a.timestamp - b.timestamp);
  for (const transfer of ordered) {
    if (transfer.recipientAddress !== recipientRaw) continue;
    if (transfer.jettonMaster !== USDT_TON_MASTER_RAW) continue;
    if (transfer.jettonDecimals !== USDT_TON_DECIMALS) continue;
    const alreadyProcessed = db
      .prepare("SELECT 1 AS x FROM payments WHERE provider = 'usdt' AND operation_id = ? LIMIT 1")
      .get(transfer.eventId);
    if (alreadyProcessed) continue;

    const pending = db
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments
         WHERE provider = 'usdt' AND status = 'pending' AND invoice_payload IS NOT NULL
         ORDER BY created_at ASC, id ASC`
      )
      .all() as unknown as PaymentRow[];
    if (pending.length === 0) break;

    const comment = transfer.comment?.trim() || null;
    let target: PaymentRow | undefined;
    if (comment && comment.startsWith(USDT_MEMO_PREFIX)) {
      // Комментарий похож на наш memo: привязываемся только к точному pending-счёту
      // и не подменяем его другим платежом по сумме (в т.ч. устаревший memo).
      target = pending.find((row) => row.invoice_payload === comment);
      if (!target) continue;
    } else {
      const exact = pending.filter((row) => usdtAmountMicro(Number(row.amount)) === transfer.amountMicro);
      if (exact.length !== 1) continue;
      target = exact[0];
    }

    if (usdtAmountMicro(Number(target.amount)) !== transfer.amountMicro) continue;
    const transferMs = Math.round(transfer.timestamp * 1000);
    const createdAt = Number(target.created_at);
    if (transferMs < createdAt - USDT_PAST_TOLERANCE_MS) continue;
    if (transferMs > now + USDT_FUTURE_TOLERANCE_MS) continue;

    const approved = withTransaction(db, (): PaymentRow | null => {
      const fresh = getPaymentRow(db, target.id);
      if (!fresh || fresh.status !== "pending" || fresh.provider !== "usdt") return null;
      const consumed = db
        .prepare("SELECT 1 AS x FROM payments WHERE provider = 'usdt' AND operation_id = ? LIMIT 1")
        .get(transfer.eventId);
      if (consumed) return null;
      if (getUserBan(db, fresh.user_id)) return null;
      activateSubscription(db, fresh.user_id, Number(fresh.days), { paymentId: fresh.id, now });
      const rawText = JSON.stringify({
        provider: "usdt",
        network: "TON",
        eventId: transfer.eventId,
        txHash: transfer.txHash,
        lt: transfer.lt,
        sender: transfer.senderAddress,
        recipient: transfer.recipientAddress,
        amountMicro: transfer.amountRaw,
        jettonMaster: transfer.jettonMaster,
        comment: transfer.comment,
        timestamp: transfer.timestamp
      });
      const receiptUrl = tonviewerTxUrl(transfer);
      db.prepare(
        `UPDATE payments SET status = 'approved', updated_at = ?, paid_at = ?, reviewed_at = ?,
           reviewed_by = 'system:usdt', operation_id = ?, receipt_url = ?, receipt_kind = 'url',
           raw_text = ?
         WHERE id = ? AND status = 'pending'`
      ).run(now, now, now, transfer.eventId, receiptUrl, rawText, fresh.id);
      return getPaymentRow(db, fresh.id) ?? null;
    });
    if (approved) activated.push(toPaymentDTO(approved));
  }
  return activated;
}

function subscriptionExpiresAt(db: Db, scope: string): number | null {
  return getSubscriptionRecord(db, scope)?.expiresAt ?? null;
}

function usdtPaidResponse(db: Db, scope: string, row: PaymentRow): UsdtCheckResponseDTO {
  return {
    ok: true,
    status: "paid",
    message: "✅ Оплата USDT получена — подписка продлена.",
    payment: toPaymentDTO(row),
    invoice: toUsdtInvoiceDTO(row, usdtInvoiceAddress(db)),
    expiresAt: subscriptionExpiresAt(db, scope)
  };
}

function usdtPendingResponse(db: Db, scope: string, row: PaymentRow): UsdtCheckResponseDTO {
  return {
    ok: true,
    status: "pending",
    message:
      "⏳ Перевод USDT пока не найден. Отправьте точную сумму с комментарием и повторите проверку через несколько секунд.",
    payment: toPaymentDTO(row),
    invoice: toUsdtInvoiceDTO(row, usdtInvoiceAddress(db)),
    expiresAt: subscriptionExpiresAt(db, scope)
  };
}

function usdtNotFoundResponse(
  db: Db,
  scope: string,
  message: string,
  row?: PaymentRow
): UsdtCheckResponseDTO {
  return {
    ok: true,
    status: "not_found",
    message,
    payment: row ? toPaymentDTO(row) : null,
    invoice: null,
    expiresAt: subscriptionExpiresAt(db, scope)
  };
}

export interface UsdtCheckOptions {
  now?: number;
  fetchImpl?: typeof fetch;
  apiKey?: string;
  /** Проверяемый счёт; без него берётся активный pending-счёт пользователя. */
  paymentId?: number | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Проверяет оплату USDT через TON API и при совпадении активирует подписку.
 * Сетевые ошибки пробрасываются как UsdtTonApiError (API отвечает 502).
 */
export async function checkUsdtPayment(
  db: Db,
  userId?: string | number | null,
  opts: UsdtCheckOptions = {}
): Promise<UsdtCheckResponseDTO> {
  const scope = resolveUserId(db, userId);
  const now = opts.now ?? Date.now();
  let target: PaymentRow | undefined;

  if (opts.paymentId !== undefined && opts.paymentId !== null) {
    const id = opts.paymentId;
    const row = Number.isSafeInteger(id) && id > 0 ? getPaymentRow(db, id) : undefined;
    if (!row || row.user_id !== scope || row.provider !== "usdt") {
      return usdtNotFoundResponse(db, scope, "Счёт USDT не найден.");
    }
    target = row;
  } else {
    target = db
      .prepare(
        `SELECT ${PAYMENT_COLUMNS} FROM payments
         WHERE user_id = ? AND provider = 'usdt' AND status = 'pending'
         ORDER BY created_at DESC, id DESC LIMIT 1`
      )
      .get(scope) as PaymentRow | undefined;
    if (!target) {
      const latest = db
        .prepare(
          `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE user_id = ? AND provider = 'usdt'
           ORDER BY created_at DESC, id DESC LIMIT 1`
        )
        .get(scope) as PaymentRow | undefined;
      if (latest?.status === "approved") return usdtPaidResponse(db, scope, latest);
      if (latest?.status === "cancelled") {
        return usdtNotFoundResponse(db, scope, "Счёт USDT отменён — создайте новый счёт.", latest);
      }
      if (latest?.status === "rejected") {
        return usdtNotFoundResponse(db, scope, "Счёт USDT отклонён — создайте новый счёт.", latest);
      }
      return usdtNotFoundResponse(db, scope, "Активного счёта USDT нет — создайте новый счёт.");
    }
  }

  if (target.status === "approved") return usdtPaidResponse(db, scope, target);
  if (target.status === "cancelled") {
    return usdtNotFoundResponse(db, scope, "Счёт USDT отменён — создайте новый счёт.", target);
  }
  if (target.status === "rejected") {
    return usdtNotFoundResponse(db, scope, "Счёт USDT отклонён — создайте новый счёт.", target);
  }

  const tariff = getTariffSettings(db);
  const address = normalizeTonAddress(tariff.usdtAddress);
  if (!address) throw new UsdtTonApiError("TON-адрес для оплаты USDT настроен некорректно");

  // Если есть активный pending-счёт, запрашиваем события и матчим все pending
  // (перевод мог быть предназначен другому пользователю — он тоже активируется).
  const pendingExists = db
    .prepare("SELECT 1 AS x FROM payments WHERE provider = 'usdt' AND status = 'pending' LIMIT 1")
    .get();
  if (pendingExists) {
    const transfers = await fetchUsdtTonTransfers(address, {
      fetchImpl: opts.fetchImpl,
      apiKey: opts.apiKey,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs
    });
    applyUsdtTransfers(db, transfers, { now, address });
  }

  const fresh = getPaymentRow(db, target.id);
  if (!fresh) return usdtNotFoundResponse(db, scope, "Счёт USDT не найден.");
  if (fresh.status === "approved") return usdtPaidResponse(db, scope, fresh);
  if (fresh.status === "pending") return usdtPendingResponse(db, scope, fresh);
  return usdtNotFoundResponse(db, scope, "Счёт USDT отменён — создайте новый счёт.", fresh);
}

export interface PollUsdtOptions {
  fetchImpl?: typeof fetch;
  apiKey?: string;
  now?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Фоновый опрос USDT: без pending-счетов не обращается к сети; иначе забирает
 * события кошелька и возвращает список активированных платежей.
 */
export async function pollPendingUsdtPayments(
  db: Db,
  opts: PollUsdtOptions = {}
): Promise<PaymentDTO[]> {
  const pending = db
    .prepare(
      "SELECT COUNT(*) AS n FROM payments WHERE provider = 'usdt' AND status = 'pending' AND invoice_payload IS NOT NULL"
    )
    .get() as { n: number };
  if (Number(pending.n) <= 0) return [];
  const tariff = getTariffSettings(db);
  const address = normalizeTonAddress(tariff.usdtAddress);
  if (!address) throw new UsdtTonApiError("TON-адрес для оплаты USDT настроен некорректно");
  const transfers = await fetchUsdtTonTransfers(address, {
    fetchImpl: opts.fetchImpl,
    apiKey: opts.apiKey,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs
  });
  return applyUsdtTransfers(db, transfers, { now: opts.now ?? Date.now(), address });
}

export { mergeRiskFlags };
