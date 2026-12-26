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
  type ReceiptKind
} from "../../shared/subscription";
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

export { mergeRiskFlags };
