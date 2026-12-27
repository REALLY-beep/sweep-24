/**
 * Админ-API SWEEP (24): статистика, пользователи/подписки, платежи и чеки,
 * настройки тарифа. Доступ — только владельцу бота по Telegram-идентичности
 * (`req.telegramUserId`), которую выставляет apiAuth.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db";
import type { PaymentProvider, PaymentStatus } from "../../shared/subscription";
import { SUBSCRIPTION_LIMITS } from "../../shared/subscription";
import {
  adminBanUser,
  adminGrantSubscription,
  adminReviewPayment,
  adminRevokeSubscription,
  adminUnbanUser,
  adminUpdateSettings,
  getAdminSettings,
  getAdminStats,
  listAdminPayments,
  listAdminUsers
} from "../services/admin";
import { getOwnerUserId, isAdminTelegramUser } from "../services/subscriptions";
import { isListingReportStatus } from "../../shared/reports";
import { LISTING_REPORT_LIMITS } from "../../shared/reports";
import { adminResolveReport, listAdminReports } from "../services/reports";

const VALID_PAYMENT_STATUSES: readonly PaymentStatus[] = ["pending", "approved", "rejected", "cancelled"];
const VALID_PROVIDERS: readonly PaymentProvider[] = ["stars", "kaspi", "usdt", "admin"];
const MAX_PAGE_LIMIT = 200;
const MAX_OFFSET = 1_000_000_000;

export interface AdminRouteOptions {
  db: Db;
  now?: () => number;
  /** Хук после изменения подписки/бана: runtime будит циклы, диспетчер и синхронизацию. */
  onSubscriptionChanged?: () => void | Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function emptyOrEmptyObject(body: unknown): boolean {
  return body === undefined || (isRecord(body) && Object.keys(body).length === 0);
}

/** Скалярный query-параметр: повторённый или вложенный параметр отклоняется. */
function scalarQuery(query: unknown, key: string): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    return { ok: false, error: "Некорректная строка запроса" };
  }
  const raw = (query as Record<string, unknown>)[key];
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, error: `Параметр ${key} должен быть указан один раз строкой` };
  return { ok: true, value: raw };
}

function parsePageNumber(
  raw: string | undefined,
  key: "limit" | "offset"
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === "") {
    return { ok: true, value: key === "limit" ? 50 : 0 };
  }
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return { ok: false, error: `Параметр ${key} должен быть целым неотрицательным числом` };
  const value = Number(text);
  const min = key === "limit" ? 1 : 0;
  const max = key === "limit" ? MAX_PAGE_LIMIT : MAX_OFFSET;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, error: `Параметр ${key} вне допустимого диапазона (${min}..${max})` };
  }
  return { ok: true, value };
}

function parsePaymentId(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseSearchQuery(raw: string | undefined): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw.length > SUBSCRIPTION_LIMITS.adminQueryMax) {
    return { ok: false, error: `Поисковая строка длиннее ${SUBSCRIPTION_LIMITS.adminQueryMax} символов` };
  }
  return { ok: true, value: raw };
}

type NoteBody = { ok: true; note: string | null | undefined } | { ok: false; error: string };

/** Тело с необязательным `note` (approve/reject) или пустое тело. */
function parseNoteBody(body: unknown): NoteBody {
  if (body === undefined) return { ok: true, note: undefined };
  if (!isRecord(body)) return { ok: false, error: "Тело запроса должно быть JSON-объектом" };
  for (const key of Object.keys(body)) {
    if (key !== "note") return { ok: false, error: `Неподдерживаемое поле: ${key}` };
  }
  if (!Object.hasOwn(body, "note") || body.note === undefined) return { ok: true, note: undefined };
  if (body.note !== null && typeof body.note !== "string") {
    return { ok: false, error: "Поле note должно быть строкой или null" };
  }
  return { ok: true, note: body.note as string | null };
}

export function registerAdminRoutes(app: FastifyInstance, opts: AdminRouteOptions): void {
  const { db } = opts;
  const now = opts.now ?? (() => Date.now());

  const requireAdmin = (req: FastifyRequest, reply: FastifyReply): string | null => {
    if (!req.telegramUserId) {
      reply.code(401).send({ error: "Требуется вход через Telegram" });
      return null;
    }
    if (!isAdminTelegramUser(db, req.telegramUserId)) {
      reply.code(403).send({ error: "Доступ только для администратора" });
      return null;
    }
    return req.telegramUserId;
  };

  const notifyChanged = async (): Promise<void> => {
    await opts.onSubscriptionChanged?.();
  };

  app.get("/api/admin/me", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { ownerId: getOwnerUserId(db) as string, isAdmin: true as const };
  });

  app.get("/api/admin/stats", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getAdminStats(db, now());
  });

  app.get("/api/admin/settings", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getAdminSettings(db);
  });

  app.patch("/api/admin/settings", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    const result = adminUpdateSettings(db, adminId, req.body, now());
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    if (result.changed.length > 0) await notifyChanged();
    return { ...result.settings, changed: result.changed };
  });

  app.get("/api/admin/users", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const rawQuery = scalarQuery(req.query, "query");
    if (!rawQuery.ok) return reply.code(400).send({ error: rawQuery.error });
    const rawLimit = scalarQuery(req.query, "limit");
    if (!rawLimit.ok) return reply.code(400).send({ error: rawLimit.error });
    const rawOffset = scalarQuery(req.query, "offset");
    if (!rawOffset.ok) return reply.code(400).send({ error: rawOffset.error });
    const query = parseSearchQuery(rawQuery.value);
    if (!query.ok) return reply.code(400).send({ error: query.error });
    const limit = parsePageNumber(rawLimit.value, "limit");
    if (!limit.ok) return reply.code(400).send({ error: limit.error });
    const offset = parsePageNumber(rawOffset.value, "offset");
    if (!offset.ok) return reply.code(400).send({ error: offset.error });
    return listAdminUsers(db, {
      query: query.value,
      limit: limit.value,
      offset: offset.value,
      now: now()
    });
  });

  app.post("/api/admin/users/:userId/subscription", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    const { userId } = req.params as { userId?: unknown };
    if (typeof userId !== "string" || !userId) return reply.code(400).send({ error: "Некорректный идентификатор пользователя" });
    if (!isRecord(req.body)) return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    for (const key of Object.keys(req.body)) {
      if (key !== "days" && key !== "note") return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
    }
    const { days } = req.body;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) {
      return reply.code(400).send({ error: "Поле days должно быть целым числом от 1 до 3650" });
    }
    if (req.body.note !== undefined && req.body.note !== null && typeof req.body.note !== "string") {
      return reply.code(400).send({ error: "Поле note должно быть строкой или null" });
    }
    const result = adminGrantSubscription(db, {
      adminUserId: adminId,
      targetUserId: userId,
      days,
      note: req.body.note as string | null | undefined,
      now: now()
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    await notifyChanged();
    return { user: result.user, payment: result.payment };
  });

  app.delete("/api/admin/users/:userId/subscription", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    if (!emptyOrEmptyObject(req.body)) return reply.code(400).send({ error: "Тело запроса должно быть пустым" });
    const { userId } = req.params as { userId?: unknown };
    if (typeof userId !== "string" || !userId) return reply.code(400).send({ error: "Некорректный идентификатор пользователя" });
    const result = adminRevokeSubscription(db, { adminUserId: adminId, targetUserId: userId, now: now() });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    await notifyChanged();
    return { user: result.user };
  });

  app.post("/api/admin/users/:userId/ban", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    const { userId } = req.params as { userId?: unknown };
    if (typeof userId !== "string" || !userId) return reply.code(400).send({ error: "Некорректный идентификатор пользователя" });
    if (!isRecord(req.body)) return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    for (const key of Object.keys(req.body)) {
      if (key !== "reason") return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
    }
    if (req.body.reason !== undefined && typeof req.body.reason !== "string") {
      return reply.code(400).send({ error: "Поле reason должно быть строкой" });
    }
    const result = adminBanUser(db, {
      adminUserId: adminId,
      targetUserId: userId,
      reason: req.body.reason as string | undefined,
      now: now()
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    await notifyChanged();
    return { user: result.user };
  });

  app.post("/api/admin/users/:userId/unban", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    if (!emptyOrEmptyObject(req.body)) return reply.code(400).send({ error: "Тело запроса должно быть пустым" });
    const { userId } = req.params as { userId?: unknown };
    if (typeof userId !== "string" || !userId) return reply.code(400).send({ error: "Некорректный идентификатор пользователя" });
    const result = adminUnbanUser(db, { adminUserId: adminId, targetUserId: userId, now: now() });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    await notifyChanged();
    return { user: result.user };
  });

  app.get("/api/admin/payments", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const keys = ["status", "provider", "query", "limit", "offset"] as const;
    const params: Partial<Record<(typeof keys)[number], string | undefined>> = {};
    for (const key of keys) {
      const raw = scalarQuery(req.query, key);
      if (!raw.ok) return reply.code(400).send({ error: raw.error });
      params[key] = raw.value;
    }
    let status: string | undefined;
    if (params.status !== undefined && params.status !== "" && params.status !== "all") {
      if (!(VALID_PAYMENT_STATUSES as readonly string[]).includes(params.status)) {
        return reply.code(400).send({ error: "Неизвестный статус платежа" });
      }
      status = params.status;
    }
    let provider: string | undefined;
    if (params.provider !== undefined && params.provider !== "" && params.provider !== "all") {
      if (!(VALID_PROVIDERS as readonly string[]).includes(params.provider)) {
        return reply.code(400).send({ error: "Неизвестный провайдер платежа" });
      }
      provider = params.provider;
    }
    const query = parseSearchQuery(params.query);
    if (!query.ok) return reply.code(400).send({ error: query.error });
    const limit = parsePageNumber(params.limit, "limit");
    if (!limit.ok) return reply.code(400).send({ error: limit.error });
    const offset = parsePageNumber(params.offset, "offset");
    if (!offset.ok) return reply.code(400).send({ error: offset.error });
    return listAdminPayments(db, {
      status,
      provider,
      query: query.value,
      limit: limit.value,
      offset: offset.value
    });
  });

  app.post("/api/admin/payments/:id/approve", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    const id = parsePaymentId((req.params as { id?: unknown }).id);
    if (id === null) return reply.code(400).send({ error: "Некорректный идентификатор платежа" });
    const parsed = parseNoteBody(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const result = adminReviewPayment(db, {
      adminUserId: adminId,
      paymentId: id,
      decision: "approve",
      note: parsed.note,
      now: now()
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    await notifyChanged();
    return { payment: result.payment };
  });

  app.post("/api/admin/payments/:id/reject", async (req, reply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    const id = parsePaymentId((req.params as { id?: unknown }).id);
    if (id === null) return reply.code(400).send({ error: "Некорректный идентификатор платежа" });
    const parsed = parseNoteBody(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const result = adminReviewPayment(db, {
      adminUserId: adminId,
      paymentId: id,
      decision: "reject",
      note: parsed.note,
      now: now()
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return { payment: result.payment };
  });

  app.get("/api/admin/reports", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const keys = ["status", "query", "limit", "offset"] as const;
    const params: Partial<Record<(typeof keys)[number], string | undefined>> = {};
    for (const key of keys) {
      const raw = scalarQuery(req.query, key);
      if (!raw.ok) return reply.code(400).send({ error: raw.error });
      params[key] = raw.value;
    }
    let status: string | undefined;
    if (params.status !== undefined && params.status !== "" && params.status !== "all") {
      if (!isListingReportStatus(params.status)) {
        return reply.code(400).send({ error: "Неизвестный статус жалобы" });
      }
      status = params.status;
    }
    if (params.query !== undefined && params.query.length > LISTING_REPORT_LIMITS.adminQueryMax) {
      return reply
        .code(400)
        .send({ error: `Поисковая строка длиннее ${LISTING_REPORT_LIMITS.adminQueryMax} символов` });
    }
    const limit = parsePageNumber(params.limit, "limit");
    if (!limit.ok) return reply.code(400).send({ error: limit.error });
    const offset = parsePageNumber(params.offset, "offset");
    if (!offset.ok) return reply.code(400).send({ error: offset.error });
    return listAdminReports(db, {
      status,
      query: params.query,
      limit: limit.value,
      offset: offset.value
    });
  });

  const reviewReport = (decision: "resolve" | "dismiss") => async (req: FastifyRequest, reply: FastifyReply) => {
    const adminId = requireAdmin(req, reply);
    if (!adminId) return;
    if (!emptyOrEmptyObject(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть пустым или JSON-объектом без полей" });
    }
    const id = parsePaymentId((req.params as { id?: unknown }).id);
    if (id === null) return reply.code(400).send({ error: "Некорректный идентификатор жалобы" });
    const result = adminResolveReport(db, {
      adminUserId: adminId,
      reportId: id,
      decision,
      now: now()
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return { report: result.report };
  };

  app.post("/api/admin/reports/:id/resolve", reviewReport("resolve"));
  app.post("/api/admin/reports/:id/dismiss", reviewReport("dismiss"));
}
