/**
 * API подписки SWEEP (24): состояние тарифа, история платежей и отправка
 * Kaspi-чека из Mini App/локального пульта.
 *
 * Идентичность profil'я берётся из `req.telegramUserId` (apiAuth): для
 * локального пульта без Telegram-заголовков это владелец `default`.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Db } from "../db";
import type {
  KaspiReceiptInput,
  ReceiptKind,
  UsdtInvoiceCreateResponseDTO
} from "../../shared/subscription";
import { requestUserId } from "../apiAuth";
import { DEFAULT_PROFILE_ID } from "../services/profiles";
import { getSubscriptionPaymentsMirror } from "../services/subscriptionMirror";
import {
  getPendingUsdtInvoice,
  getSubscriptionInfo,
  isAdminTelegramUser
} from "../services/subscriptions";
import {
  checkUsdtPayment,
  createUsdtInvoice,
  listUserPayments,
  submitKaspiReceipt,
  toKaspiSubmitResponse
} from "../services/payments";
import { UsdtTonApiError } from "../services/usdtTon";

const RECEIPT_KINDS: readonly ReceiptKind[] = ["text", "url", "qr", "photo", "document", "manual"];
const KASPI_BODY_KEYS = new Set([
  "text",
  "url",
  "kind",
  "fileId",
  "fileName",
  "mimeType",
  "fingerprint",
  "manual"
]);

export interface SubscriptionRouteOptions {
  db: Db;
  now?: () => number;
  /** Сетевой стек для проверки публичной страницы Kaspi (в тестах — подмена). */
  kaspiFetchImpl?: typeof fetch;
  /** Сетевой стек для проверки переводов USDT в сети TON (в тестах — подмена). */
  usdtFetchImpl?: typeof fetch;
  /** Необязательный ключ TON API (Bearer). */
  usdtApiKey?: string;
  /** Хук после создания счёта USDT или подтверждения оплаты (runtime будит фоновые контуры). */
  onSubscriptionChanged?: () => void | Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type ParsedKaspiBody = { ok: true; input: KaspiReceiptInput } | { ok: false; error: string };

/** Строгая проверка тела отправки чека: только известные поля и допустимые типы. */
function parseKaspiBody(body: unknown): ParsedKaspiBody {
  if (!isRecord(body)) return { ok: false, error: "Тело запроса должно быть JSON-объектом" };
  for (const key of Object.keys(body)) {
    if (!KASPI_BODY_KEYS.has(key)) return { ok: false, error: `Неподдерживаемое поле: ${key}` };
  }
  const stringFields: (keyof Pick<KaspiReceiptInput, "text" | "url" | "fileId" | "fileName" | "mimeType" | "fingerprint">)[] = [
    "text",
    "url",
    "fileId",
    "fileName",
    "mimeType",
    "fingerprint"
  ];
  for (const key of stringFields) {
    if (body[key] !== undefined && typeof body[key] !== "string") {
      return { ok: false, error: `Поле ${key} должно быть строкой` };
    }
  }
  if (body.kind !== undefined) {
    if (typeof body.kind !== "string" || !(RECEIPT_KINDS as readonly string[]).includes(body.kind)) {
      return { ok: false, error: "Поле kind должно быть одним из: text, url, qr, photo, document, manual" };
    }
  }
  if (body.manual !== undefined && typeof body.manual !== "boolean") {
    return { ok: false, error: "Поле manual должно быть boolean" };
  }
  const input: KaspiReceiptInput = {};
  for (const key of stringFields) {
    const value = body[key];
    if (typeof value === "string") input[key] = value;
  }
  if (typeof body.kind === "string") input.kind = body.kind as ReceiptKind;
  if (typeof body.manual === "boolean") input.manual = body.manual;
  return { ok: true, input };
}

type ParsedCreateBody = { ok: true; rotate: boolean };
type ParsedCheckBody = { ok: true; paymentId: number | null };

/** `POST /api/subscription/usdt`: пустое тело, `{}` или `{rotate: boolean}`. */
function parseUsdtCreateBody(body: unknown): ParsedCreateBody | { ok: false; error: string } {
  if (body === undefined) return { ok: true, rotate: false };
  if (!isRecord(body)) return { ok: false, error: "Тело запроса должно быть JSON-объектом" };
  for (const key of Object.keys(body)) {
    if (key !== "rotate") return { ok: false, error: `Неподдерживаемое поле: ${key}` };
  }
  if (body.rotate !== undefined && typeof body.rotate !== "boolean") {
    return { ok: false, error: "Поле rotate должно быть boolean" };
  }
  return { ok: true, rotate: body.rotate === true };
}

/** `POST /api/subscription/usdt/check`: пустое тело, `{}` или `{paymentId: положительный int}`. */
function parseUsdtCheckBody(body: unknown): ParsedCheckBody | { ok: false; error: string } {
  if (body === undefined) return { ok: true, paymentId: null };
  if (!isRecord(body)) return { ok: false, error: "Тело запроса должно быть JSON-объектом" };
  for (const key of Object.keys(body)) {
    if (key !== "paymentId") return { ok: false, error: `Неподдерживаемое поле: ${key}` };
  }
  if (body.paymentId === undefined) return { ok: true, paymentId: null };
  if (
    typeof body.paymentId !== "number" ||
    !Number.isSafeInteger(body.paymentId) ||
    body.paymentId <= 0
  ) {
    return { ok: false, error: "Поле paymentId должно быть положительным целым числом" };
  }
  return { ok: true, paymentId: body.paymentId };
}

export function registerSubscriptionRoutes(app: FastifyInstance, opts: SubscriptionRouteOptions): void {
  const { db } = opts;
  const now = opts.now ?? (() => Date.now());

  const scopeFor = (req: FastifyRequest): string => requestUserId(req, db);

  app.get("/api/subscription", async req => {
    const scope = scopeFor(req);
    return getSubscriptionInfo(db, scope, {
      isAdmin: isAdminTelegramUser(db, req.telegramUserId),
      now: now(),
      usdtInvoice: getPendingUsdtInvoice(db, scope)
    });
  });

  app.get("/api/subscription/payments", async req => {
    const scope = scopeFor(req);
    if (scope === DEFAULT_PROFILE_ID) {
      // У привязанного пульта история платежей хранится на сервере — отдаём зеркало.
      const mirror = getSubscriptionPaymentsMirror(db);
      if (mirror) return { items: mirror.items };
    }
    return { items: listUserPayments(db, scope) };
  });

  app.post("/api/subscription/kaspi", async (req, reply) => {
    const parsed = parseKaspiBody(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const result = await submitKaspiReceipt(db, scopeFor(req), parsed.input, {
      now: now(),
      fetchImpl: opts.kaspiFetchImpl
    });
    if (result.ok) return toKaspiSubmitResponse(result);
    return reply.code(result.status).send({
      error: result.error,
      ...(result.banned !== undefined ? { banned: result.banned } : {}),
      ...(result.payment ? { payment: result.payment } : {})
    });
  });

  app.post("/api/subscription/usdt", async (req, reply) => {
    const parsed = parseUsdtCreateBody(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const result = createUsdtInvoice(db, scopeFor(req), { now: now(), rotate: parsed.rotate });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    if (!result.reused) await opts.onSubscriptionChanged?.();
    const body: UsdtInvoiceCreateResponseDTO = {
      ok: true,
      reused: result.reused,
      invoice: result.invoice
    };
    return body;
  });

  app.post("/api/subscription/usdt/check", async (req, reply) => {
    const parsed = parseUsdtCheckBody(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    try {
      const result = await checkUsdtPayment(db, scopeFor(req), {
        now: now(),
        fetchImpl: opts.usdtFetchImpl,
        apiKey: opts.usdtApiKey,
        paymentId: parsed.paymentId
      });
      if (result.status === "paid") await opts.onSubscriptionChanged?.();
      return result;
    } catch (err) {
      if (err instanceof UsdtTonApiError) return reply.code(502).send({ error: err.message });
      throw err;
    }
  });
}
