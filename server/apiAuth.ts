import type { FastifyInstance, FastifyRequest } from "fastify";
import { TELEGRAM_DEVICE_TOKEN_HEADER } from "../shared/devices";
import { TELEGRAM_META as K } from "../shared/telegram";
import { getMeta, type Db } from "./db";
import {
  issueTelegramMiniSession,
  telegramMiniUserId,
  verifyTelegramMiniSessionUser
} from "./domain/telegramAuth";
import { resolveDeviceByToken } from "./services/deviceAuth";
import { ensureUserProfile, resolveUserId } from "./services/profiles";
import type { SecretCipher } from "./services/telegramConnection";

declare module "fastify" {
  interface FastifyRequest {
    telegramUserId?: string;
    /** id устройства из валидного заголовка X-Sweep-Device (только для device-auth запросов). */
    sweepDeviceId?: string;
  }
}

export function requestUserId(req: FastifyRequest, db: Db): string {
  return resolveUserId(db, req.telegramUserId);
}

export function isDirectLocalRequest(req: FastifyRequest): boolean {
  const remote = req.raw.socket.remoteAddress;
  if (!remote || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return false;
  const { host, origin, "sec-fetch-site": site } = req.headers;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(host)) return false;
  if (Object.keys(req.headers).some(k => /^(cf-|x-forwarded|forwarded|x-real-ip|x-client-ip|true-client-ip|via|x-original-|x-proxy-)/i.test(k))) return false;
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  return origin === undefined || origin === `${req.protocol}://${host}`;
}

/** Публичные маршруты привязки устройства (одноразовый код и опрос заявки). */
const PUBLIC_DEVICE_LINK_PATHS = new Set(["/api/device-links", "/api/device-links/poll", "/api/device-pair"]);

/** Маршруты, доступные только с этого компьютера (управление привязкой и ручной синк). */
const LOCAL_ONLY_SYNC_PATHS = new Set([
  "/api/sync/status",
  "/api/sync/server",
  "/api/sync/link/start",
  "/api/sync/link/poll",
  "/api/sync/link",
  "/api/sync/run",
  "/api/sync/pair"
]);

/**
 * Маршруты, доступные по device-токену (заголовок X-Sweep-Device).
 * `/api/subscription` и `/api/subscription/payments` нужны привязанному пульту,
 * чтобы читать подписку аккаунта Telegram (она хранится в базе сервера, а не ПК).
 */
const DEVICE_AUTH_PATHS = new Set([
  "/api/sync",
  "/api/devices",
  "/api/devices/:id",
  "/api/subscription",
  "/api/subscription/payments"
]);

export function installApiAuth(app: FastifyInstance, db: Db, cipher?: SecretCipher, now = Date.now) {
  app.addHook("onRequest", async (req, reply) => {
    // Проверяем шаблон маршрута Fastify, чтобы кодирование URL не меняло права.
    const path = req.routeOptions.url;
    if (!path?.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    // Прямой локальный запрос обычно идёт без Telegram-заголовков (владелец `default`).
    // Если клиент прислал валидные initData/сессию, учитываем его личность (например,
    // чтобы локальный пульт мог открыть /admin под владельцем); невалидные заголовки
    // локальный запрос не блокируют.
    if (isDirectLocalRequest(req)) {
      const at = now();
      const session = req.headers["x-sweep-session"];
      const data = req.headers["x-telegram-init-data"];
      const signedId = typeof data === "string" ? telegramMiniUserId(db, data, cipher, at) : null;
      const directUser = signedId !== null
        ? String(signedId)
        : typeof session === "string" ? verifyTelegramMiniSessionUser(db, session, cipher, at) : null;
      if (directUser !== null) {
        req.telegramUserId = directUser;
        if (signedId !== null) ensureUserProfile(db, String(signedId), { chatId: null }, at);
        const refreshed = issueTelegramMiniSession(db, cipher, at, directUser);
        if (refreshed) reply.header("X-Sweep-Session", refreshed);
      }
      return;
    }
    // Публичная привязка устройства: обмен одноразового кода на device-токен.
    if (PUBLIC_DEVICE_LINK_PATHS.has(path)) return;
    // Локальные маршруты управления синхронизацией не должны быть доступны удалённо.
    if (LOCAL_ONLY_SYNC_PATHS.has(path)) {
      return reply.code(403).send({ error: "Только с локального компьютера" });
    }
    const deviceHeader = req.headers[TELEGRAM_DEVICE_TOKEN_HEADER];
    if (deviceHeader !== undefined) {
      const at = now();
      const device = typeof deviceHeader === "string"
        ? resolveDeviceByToken(db, deviceHeader, at)
        : null;
      if (!device) {
        return reply.code(401).send({ error: "Привязка устройства недействительна. Привяжите пульт заново." });
      }
      if (!DEVICE_AUTH_PATHS.has(path)) {
        return reply.code(403).send({ error: "Привязанному устройству недоступен этот метод" });
      }
      req.telegramUserId = device.telegramUserId;
      req.sweepDeviceId = device.id;
      return;
    }
    // Синхронизация с сервером доступна только по device-токену (не по сессии Telegram).
    if (path === "/api/sync" || path === "/api/devices" || path === "/api/devices/:id") {
      return reply.code(403).send({ error: "Требуется привязка устройства" });
    }
    const transfer = ["/api/telegram/export", "/api/telegram/import", "/api/telegram/import/preview"].includes(path);
    if ((path.startsWith("/api/telegram/") && path !== "/api/telegram/status" && !transfer) ||
        ["/api/diagnostics", "/api/updates", "/api/demo/tick"].includes(path)) {
      return reply.code(403).send({ error: "Только с локального компьютера" });
    }
    if (!getMeta(db, K.mini) && getMeta(db, K.provider) !== "personal" && process.env.SWEEP_REQUIRE_AUTH !== "1") return;
    const at = now();
    const session = req.headers["x-sweep-session"];
    const data = req.headers["x-telegram-init-data"];
    const signedId = typeof data === "string" ? telegramMiniUserId(db, data, cipher, at) : null;
    const telegramUser = signedId !== null ? String(signedId)
      : typeof session === "string" ? verifyTelegramMiniSessionUser(db, session, cipher, at) : null;
    if (telegramUser === null) {
      return reply.code(401).send({ error: "Откройте пульт заново через Telegram" });
    }
    req.telegramUserId = telegramUser;
    if (signedId !== null) ensureUserProfile(db, telegramUser, { chatId: null }, at);
    // Продлеваем сессию на каждом успешном запросе, чтобы открытый пульт не «истекал».
    const refreshed = issueTelegramMiniSession(db, cipher, at, telegramUser);
    if (refreshed) reply.header("X-Sweep-Session", refreshed);
  });
}
