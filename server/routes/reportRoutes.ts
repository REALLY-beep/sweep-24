/**
 * Жалобы пользователей на объявления. Доступны любому пользователю без платного
 * гейта: личность берётся из `requestUserId`, поэтому чужую жалобу прочитать
 * или перезаписать нельзя.
 */
import type { FastifyInstance } from "fastify";
import type { Db } from "../db";
import { requestUserId } from "../apiAuth";
import { notifyOwnerListingReport } from "../domain/telegram";
import { isListingReportReason } from "../../shared/reports";
import {
  createOrUpdateListingReport,
  getListingReportForUser
} from "../services/reports";
import type { SecretCipher } from "../services/telegramConnection";

export interface ReportRouteOptions {
  db: Db;
  now?: () => number;
  secretCipher?: SecretCipher;
  telegramFetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function registerReportRoutes(app: FastifyInstance, opts: ReportRouteOptions): void {
  const { db } = opts;
  const now = opts.now ?? (() => Date.now());

  app.get("/api/listings/:id/report", async (req, reply) => {
    const { id } = req.params as { id?: unknown };
    if (typeof id !== "string" || !id) return reply.code(404).send({ error: "Объявление не найдено" });
    return { report: getListingReportForUser(db, id, requestUserId(req, db)) };
  });

  app.post("/api/listings/:id/report", async (req, reply) => {
    const { id } = req.params as { id?: unknown };
    if (typeof id !== "string" || !id) return reply.code(404).send({ error: "Объявление не найдено" });
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: "Тело запроса должно быть JSON-объектом" });
    }
    for (const key of Object.keys(req.body)) {
      if (key !== "reason" && key !== "comment") {
        return reply.code(400).send({ error: `Неподдерживаемое поле: ${key}` });
      }
    }
    if (!isListingReportReason(req.body.reason)) {
      return reply.code(400).send({ error: "Укажите причину жалобы из списка" });
    }
    if (
      req.body.comment !== undefined &&
      req.body.comment !== null &&
      typeof req.body.comment !== "string"
    ) {
      return reply.code(400).send({ error: "Комментарий должен быть строкой" });
    }
    const result = createOrUpdateListingReport(db, {
      listingId: id,
      userId: requestUserId(req, db),
      reason: req.body.reason,
      comment: req.body.comment,
      now: now()
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    try {
      // Жалоба уже сохранена в базе: сбой или недоступность Telegram не отменяют её.
      await notifyOwnerListingReport(db, result.report, {
        created: result.created,
        secretCipher: opts.secretCipher,
        fetchImpl: opts.telegramFetchImpl
      });
    } catch {
      // Уведомление владельца — вспомогательное; ответ пользователю не должен падать.
    }
    return { report: result.report, created: result.created };
  });
}
