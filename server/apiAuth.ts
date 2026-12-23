import type { FastifyInstance, FastifyRequest } from "fastify";
import { TELEGRAM_META as K } from "../shared/telegram";
import { getMeta, type Db } from "./db";
import {
  issueTelegramMiniSession,
  telegramMiniUserId,
  verifyTelegramMiniSessionUser
} from "./domain/telegramAuth";
import { ensureUserProfile, resolveUserId } from "./services/profiles";
import type { SecretCipher } from "./services/telegramConnection";

declare module "fastify" {
  interface FastifyRequest {
    telegramUserId?: string;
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

export function installApiAuth(app: FastifyInstance, db: Db, cipher?: SecretCipher, now = Date.now) {
  app.addHook("onRequest", async (req, reply) => {
    // Проверяем шаблон маршрута Fastify, чтобы кодирование URL не меняло права.
    const path = req.routeOptions.url;
    if (!path?.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    if (isDirectLocalRequest(req)) return;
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
