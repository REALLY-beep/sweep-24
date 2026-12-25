import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  DEVICE_ID_RE,
  DEVICE_LINK_CODE_RE,
  DEVICE_LINK_START_PREFIX,
  DEVICE_REQUEST_ID_RE,
  DEVICE_TOKEN_RE,
  TELEGRAM_DEVICE_LINK_TTL_MS,
  cleanStoredDeviceName,
  defaultDeviceName,
  normalizeDevicePlatform,
  validateDeviceName,
  type DeviceDTO,
  type DeviceLinkPollResult,
  type DeviceLinkStartDTO,
  type DevicePlatform
} from "../../shared/devices";
import { TELEGRAM_META as K } from "../../shared/telegram";
import { getMeta, withTransaction, type Db } from "../db";
import { getTelegramStatus, type SecretCipher } from "./telegramConnection";
import { ensureUserProfile, getUserProfile, resolveUserId } from "./profiles";
import { DEFAULT_PROFILE_ID } from "./profiles";

export class DeviceAuthError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "DeviceAuthError";
  }
}

export interface DeviceLinkOptions {
  secretCipher?: SecretCipher;
  now?: number;
}

interface DeviceRow {
  id: string;
  telegram_user_id: string;
  name: string;
  platform: string;
  token_hash?: string;
  created_at: number;
  last_seen_at: number;
  last_sync_at: number | null;
}

interface LinkRequestRow {
  id: string;
  code_hash: string;
  poll_hash: string;
  device_name: string;
  platform: string;
  telegram_user_id: string | null;
  chat_id: string | null;
  username: string | null;
  status: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

const TELEGRAM_USER_RE = /^[1-9]\d{0,15}$/;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashesEqual(storedHex: string, candidateHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(storedHex) || !/^[0-9a-f]{64}$/.test(candidateHex)) return false;
  return timingSafeEqual(Buffer.from(storedHex, "hex"), Buffer.from(candidateHex, "hex"));
}

function normalizeTimestamp(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : Date.now();
}

function rowToDevice(row: DeviceRow): DeviceDTO {
  const platform = normalizeDevicePlatform(row.platform) as DevicePlatform;
  return {
    id: row.id,
    name: cleanStoredDeviceName(row.name, platform),
    platform,
    telegramUserId: row.telegram_user_id,
    createdAt: Number(row.created_at),
    lastSeenAt: Number(row.last_seen_at),
    lastSyncAt: row.last_sync_at == null ? null : Number(row.last_sync_at)
  };
}

function deviceSelect(): string {
  return `SELECT id, telegram_user_id, name, platform, created_at, last_seen_at, last_sync_at FROM devices`;
}

function cleanExpiredRequests(db: Db, now: number): void {
  db.prepare("DELETE FROM device_link_requests WHERE expires_at <= ?").run(now);
}

/** Создаёт одноразовую ссылку на подтверждение устройства в Telegram-боте. */
export function createDeviceLinkRequest(
  db: Db,
  rawName: unknown,
  rawPlatform: unknown,
  opts: { secretCipher?: SecretCipher; now?: number } = {}
): DeviceLinkStartDTO {
  const validated = validateDeviceName(rawName);
  if (!validated.ok) throw new DeviceAuthError(400, validated.error);
  const platform = normalizeDevicePlatform(rawPlatform);
  const now = normalizeTimestamp(opts.now);
  const status = getTelegramStatus(db, opts.secretCipher, now);
  if (status.provider !== "personal" || !status.configured || !status.username) {
    throw new DeviceAuthError(409, "Сначала подключите персонального бота SWEEP в настройках Telegram");
  }
  const code = randomBytes(24).toString("base64url");
  const requestId = randomBytes(16).toString("base64url");
  const pollToken = randomBytes(32).toString("base64url");
  const expiresAt = now + TELEGRAM_DEVICE_LINK_TTL_MS;
  withTransaction(db, () => {
    cleanExpiredRequests(db, now);
    db.prepare(
      `INSERT INTO device_link_requests(
         id, code_hash, poll_hash, device_name, platform, status, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
    ).run(requestId, sha256(code), sha256(pollToken), validated.clean, platform, now, expiresAt);
  });
  return {
    requestId,
    pollToken,
    url: `https://t.me/${status.username}?start=${DEVICE_LINK_START_PREFIX}${code}`,
    expiresAt
  };
}

export type DeviceLinkInspection =
  | {
      status: "pending";
      requestId: string;
      deviceName: string;
      platform: DevicePlatform;
      expiresAt: number;
    }
  | { status: "expired" }
  | { status: "processed" }
  | { status: "missing" };

/** Проверяет код из deep-link бота, не раскрывая его хеш и не подтверждая заявку. */
export function inspectDeviceLinkCode(db: Db, code: string, now: number = Date.now()): DeviceLinkInspection {
  if (typeof code !== "string" || !DEVICE_LINK_CODE_RE.test(code)) return { status: "missing" };
  const at = normalizeTimestamp(now);
  return withTransaction(db, () => {
    const row = db.prepare("SELECT * FROM device_link_requests WHERE code_hash = ?")
      .get(sha256(code)) as LinkRequestRow | undefined;
    if (!row) return { status: "missing" };
    if (Number(row.expires_at) <= at) {
      db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(row.id);
      return { status: "expired" };
    }
    if (row.status !== "pending") return { status: "processed" };
    const platform = normalizeDevicePlatform(row.platform) as DevicePlatform;
    return {
      status: "pending",
      requestId: row.id,
      deviceName: cleanStoredDeviceName(row.device_name, platform),
      platform,
      expiresAt: Number(row.expires_at)
    };
  });
}

export interface DeviceLinkDecisionInfo {
  username?: string | null;
  firstName?: string | null;
}

export type DeviceLinkDecisionResult =
  | { ok: true; deviceName: string; platform: DevicePlatform }
  | { ok: false; reason: "missing" | "expired" | "processed" | "forbidden" };

function cleanDecisionInfo(info: DeviceLinkDecisionInfo): string | null {
  const username = typeof info.username === "string" ? info.username.trim() : "";
  return username ? username.slice(0, 64) : null;
}

/** Подтверждает заявку от имени Telegram-пользователя (кнопка «Подтвердить» в боте). */
export function confirmDeviceLink(
  db: Db,
  requestId: unknown,
  telegramUserId: unknown,
  info: DeviceLinkDecisionInfo = {},
  now: number = Date.now()
): DeviceLinkDecisionResult {
  const userId = String(telegramUserId ?? "");
  if (typeof requestId !== "string" || !DEVICE_REQUEST_ID_RE.test(requestId) || !TELEGRAM_USER_RE.test(userId)) {
    return { ok: false, reason: "missing" };
  }
  const at = normalizeTimestamp(now);
  return withTransaction(db, () => {
    const row = db.prepare("SELECT * FROM device_link_requests WHERE id = ?").get(requestId) as LinkRequestRow | undefined;
    if (!row) return { ok: false, reason: "missing" };
    if (Number(row.expires_at) <= at) {
      db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(requestId);
      return { ok: false, reason: "expired" };
    }
    if (row.status !== "pending") return { ok: false, reason: "processed" };
    ensureUserProfile(db, userId, {
      chatId: userId,
      username: info.username ?? null,
      firstName: info.firstName ?? null
    }, at);
    const res = db.prepare(
      `UPDATE device_link_requests
       SET status = 'approved', telegram_user_id = ?, chat_id = ?, username = ?, decided_at = ?
       WHERE id = ? AND status = 'pending'`
    ).run(userId, userId, cleanDecisionInfo(info), at, requestId);
    if (Number(res.changes) <= 0) return { ok: false, reason: "processed" };
    const platform = normalizeDevicePlatform(row.platform) as DevicePlatform;
    return { ok: true, deviceName: cleanStoredDeviceName(row.device_name, platform), platform };
  });
}

/** Отклоняет заявку в боте: локальный пульт получит статус denied. */
export function denyDeviceLink(
  db: Db,
  requestId: unknown,
  telegramUserId: unknown,
  info: DeviceLinkDecisionInfo = {},
  now: number = Date.now()
): DeviceLinkDecisionResult {
  const userId = String(telegramUserId ?? "");
  if (typeof requestId !== "string" || !DEVICE_REQUEST_ID_RE.test(requestId) || !TELEGRAM_USER_RE.test(userId)) {
    return { ok: false, reason: "missing" };
  }
  const at = normalizeTimestamp(now);
  return withTransaction(db, () => {
    const row = db.prepare("SELECT * FROM device_link_requests WHERE id = ?").get(requestId) as LinkRequestRow | undefined;
    if (!row) return { ok: false, reason: "missing" };
    if (Number(row.expires_at) <= at) {
      db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(requestId);
      return { ok: false, reason: "expired" };
    }
    if (row.status !== "pending") return { ok: false, reason: "processed" };
    const res = db.prepare(
      `UPDATE device_link_requests
       SET status = 'denied', telegram_user_id = ?, chat_id = ?, username = ?, decided_at = ?
       WHERE id = ? AND status = 'pending'`
    ).run(userId, userId, cleanDecisionInfo(info), at, requestId);
    if (Number(res.changes) <= 0) return { ok: false, reason: "processed" };
    const platform = normalizeDevicePlatform(row.platform) as DevicePlatform;
    return { ok: true, deviceName: cleanStoredDeviceName(row.device_name, platform), platform };
  });
}

/**
 * Публичный опрос заявки. Успешное подтверждение одноразово выдаёт device-токен;
 * после выдачи (или отказа/истечения) заявка удаляется.
 */
export function pollDeviceLink(
  db: Db,
  rawRequestId: unknown,
  rawPollToken: unknown,
  now: number = Date.now()
): DeviceLinkPollResult {
  if (typeof rawRequestId !== "string" || !DEVICE_REQUEST_ID_RE.test(rawRequestId) ||
      typeof rawPollToken !== "string" || !DEVICE_TOKEN_RE.test(rawPollToken)) {
    throw new DeviceAuthError(400, "Некорректные параметры привязки устройства");
  }
  const at = normalizeTimestamp(now);
  return withTransaction(db, () => {
    const row = db.prepare("SELECT * FROM device_link_requests WHERE id = ?")
      .get(rawRequestId) as LinkRequestRow | undefined;
    if (!row) return { status: "expired" };
    if (!hashesEqual(row.poll_hash, sha256(rawPollToken))) {
      throw new DeviceAuthError(403, "Заявка на привязку устройства не найдена");
    }
    if (Number(row.expires_at) <= at) {
      db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(row.id);
      return { status: "expired" };
    }
    if (row.status === "pending") return { status: "pending" };
    if (row.status === "denied") {
      db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(row.id);
      return { status: "denied" };
    }
    if (row.status !== "approved" || !row.telegram_user_id || !TELEGRAM_USER_RE.test(row.telegram_user_id)) {
      db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(row.id);
      return { status: "expired" };
    }
    const platform = normalizeDevicePlatform(row.platform) as DevicePlatform;
    const deviceName = cleanStoredDeviceName(row.device_name, platform) || defaultDeviceName(platform);
    const deviceId = `dev_${randomBytes(16).toString("base64url")}`;
    const deviceToken = randomBytes(32).toString("base64url");
    db.prepare(
      `INSERT INTO devices(
         id, telegram_user_id, name, platform, token_hash, created_at, last_seen_at, last_sync_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(deviceId, row.telegram_user_id, deviceName, platform, sha256(deviceToken), at, at);
    db.prepare("DELETE FROM device_link_requests WHERE id = ?").run(row.id);
    const profile = getUserProfile(db, row.telegram_user_id);
    const username = profile?.username ?? row.username ?? null;
    const accountName = profile?.firstName?.trim() || (username ? `@${username}` : "Telegram");
    const device = rowToDevice({
      id: deviceId,
      telegram_user_id: row.telegram_user_id,
      name: deviceName,
      platform,
      created_at: at,
      last_seen_at: at,
      last_sync_at: null
    });
    return {
      status: "linked",
      deviceToken,
      device,
      account: { name: accountName, username }
    };
  });
}

/** Ищет активное устройство по device-токену из заголовка X-Sweep-Device. */
export function resolveDeviceByToken(db: Db, rawToken: unknown, now: number = Date.now()): DeviceDTO | null {
  if (typeof rawToken !== "string" || !DEVICE_TOKEN_RE.test(rawToken)) return null;
  const tokenHash = sha256(rawToken);
  const row = db.prepare(`${deviceSelect()} WHERE token_hash = ?`).get(tokenHash) as DeviceRow | undefined;
  if (!row) return null;
  const seen = normalizeTimestamp(now);
  db.prepare("UPDATE devices SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?").run(seen, row.id);
  return rowToDevice({ ...row, last_seen_at: Math.max(Number(row.last_seen_at), seen) });
}

/** Псевдоним с явным именем для проверки заголовка в API. */
export const resolveDeviceToken = resolveDeviceByToken;

function deviceOwnerFilter(db: Db, userId?: string | number | null): string | null {
  const scope = resolveUserId(db, userId);
  if (scope !== DEFAULT_PROFILE_ID) return scope;
  const owner = getMeta(db, K.owner);
  return owner && TELEGRAM_USER_RE.test(owner) ? owner : null;
}

export function listDevices(db: Db, userId?: string | number | null): DeviceDTO[] {
  const owner = deviceOwnerFilter(db, userId);
  if (!owner) return [];
  const rows = db.prepare(`${deviceSelect()} WHERE telegram_user_id = ? ORDER BY created_at DESC, id DESC`)
    .all(owner) as unknown as DeviceRow[];
  return rows.map(rowToDevice);
}

export function revokeDevice(
  db: Db,
  rawDeviceId: unknown,
  userId?: string | number | null
): boolean {
  if (typeof rawDeviceId !== "string" || !DEVICE_ID_RE.test(rawDeviceId)) return false;
  const owner = deviceOwnerFilter(db, userId);
  if (!owner) return false;
  const res = db.prepare("DELETE FROM devices WHERE id = ? AND telegram_user_id = ?").run(rawDeviceId, owner);
  return Number(res.changes) > 0;
}

export function touchDeviceSync(db: Db, deviceId: string, now: number = Date.now()): void {
  const at = normalizeTimestamp(now);
  db.prepare(
    `UPDATE devices SET last_seen_at = MAX(last_seen_at, ?),
       last_sync_at = CASE WHEN last_sync_at IS NULL OR last_sync_at < ? THEN ? ELSE last_sync_at END
     WHERE id = ?`
  ).run(at, at, at, deviceId);
}
