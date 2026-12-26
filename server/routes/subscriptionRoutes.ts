/**
 * API подписки SWEEP (24): состояние тарифа, история платежей и отправка
 * Kaspi-чека из Mini App/локального пульта.
 *
 * Идентичность profil'я берётся из `req.telegramUserId` (apiAuth): для
 * локального пульта без Telegram-заголовков это владелец `default`.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Db } from "../db";
import type { KaspiReceiptInput, ReceiptKind } from "../../shared/subscription";
import { requestUserId } from "../apiAuth";
import {
  isAdminTelegramUser,
  getSubscriptionInfo
} from "../services/subscriptions";
import {
  listUserPayments,
  submitKaspiReceipt,
  toKaspiSubmitResponse
} from "../services/payments";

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

export function registerSubscriptionRoutes(app: FastifyInstance, opts: SubscriptionRouteOptions): void {
  const { db } = opts;
  const now = opts.now ?? (() => Date.now());

  const scopeFor = (req: FastifyRequest): string => requestUserId(req, db);

  app.get("/api/subscription", async req =>
    getSubscriptionInfo(db, scopeFor(req), {
      isAdmin: isAdminTelegramUser(db, req.telegramUserId),
      now: now()
    })
  );

  app.get("/api/subscription/payments", async req => ({
    items: listUserPayments(db, scopeFor(req))
  }));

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
}
