import {
  DEVICE_REQUEST_ID_RE,
  DEVICE_TOKEN_RE,
  TELEGRAM_DEVICE_TOKEN_HEADER,
  cleanStoredDeviceName,
  defaultDeviceName,
  normalizeDevicePlatform,
  parseDevicePairInput,
  validateDeviceName,
  type DeviceDTO,
  type DeviceLinkAccountDTO,
  type DeviceLinkPollResult,
  type DeviceLinkStartDTO,
  type DevicePlatform
} from "../../shared/devices";
import {
  SYNC_INTERVAL_MS,
  validateSyncSnapshot,
  type SyncLinkPollDTO,
  type SyncLocalLinkState,
  type SyncLocalStatusDTO,
  type SyncLinkStartDTO,
  type SyncPairResultDTO,
  type SyncRunResponseDTO,
  type SyncServerSettingsDTO,
  type SyncSnapshot
} from "../../shared/sync";
import { getMeta, setMeta, type Db } from "../db";
import type { SecretCipher } from "./telegramConnection";
import {
  clearSubscriptionMirrors,
  parseSubscriptionInfoResponse,
  parseSubscriptionPaymentsResponse,
  saveSubscriptionMirror,
  saveSubscriptionPaymentsMirror
} from "./subscriptionMirror";
import { isPaidActive } from "./subscriptions";
import { mergeAndApplySyncSnapshot } from "./sync";

export class SyncClientError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "SyncClientError";
  }
}

/** Ключи meta локального пульта для удалённой синхронизации (не путать с sync_server_revision). */
const M = {
  serverUrl: "sync.server_url",
  deviceId: "sync.device_id",
  deviceTokenCipher: "sync.device_token_cipher",
  deviceName: "sync.device_name",
  platform: "sync.platform",
  linkedAt: "sync.linked_at",
  accountName: "sync.account_name",
  accountUsername: "sync.account_username",
  lastSyncAt: "sync.last_sync_at",
  lastAttemptAt: "sync.last_attempt_at",
  lastError: "sync.last_error",
  revision: "sync.revision",
  pendingCipher: "sync.pending_cipher"
} as const;

const REMOTE_TIMEOUT_MS = 15_000;
const SERVER_URL_MAX_LENGTH = 512;
const LINKED_CANCEL_STATUS = 499;

interface SyncClientOptions {
  cipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface PendingLink {
  url: string;
  requestId: string;
  pollToken: string;
  expiresAt: number;
}

interface RemoteSyncResponse {
  revision: number;
  snapshot: SyncSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberMeta(db: Db, key: string): number | null {
  const raw = getMeta(db, key);
  if (raw === null || raw === "") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function cleanAccountName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 80) : null;
}

function cleanAccountUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^@+/, "");
  return /^[A-Za-z0-9_]{1,64}$/.test(clean) ? clean : null;
}

/**
 * Проверяет адрес сервера синхронизации: только origin, без логина, пути, query и hash.
 * Разрешён https://, а http:// — только для этого же компьютера (loopback).
 */
export function normalizeSyncServerUrl(raw: unknown): string {
  if (typeof raw !== "string") throw new SyncClientError(400, "Адрес сервера синхронизации должен быть строкой");
  const text = raw.trim();
  if (!text) throw new SyncClientError(400, "Укажите адрес сервера синхронизации");
  if (text.length > SERVER_URL_MAX_LENGTH || /[\u0000-\u001f\u007f\s]/.test(text)) {
    throw new SyncClientError(400, "Некорректный адрес сервера синхронизации");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new SyncClientError(400, "Некорректный адрес сервера синхронизации");
  }
  if (url.username || url.password) {
    throw new SyncClientError(400, "Адрес сервера синхронизации не должен содержать логин или пароль");
  }
  if (url.search || url.hash) {
    throw new SyncClientError(400, "Адрес сервера синхронизации указывается без пути и параметров");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new SyncClientError(400, "Адрес сервера синхронизации указывается без пути и параметров");
  }
  if (url.protocol === "https:") {
    // ok
  } else if (url.protocol === "http:") {
    const host = url.hostname.toLowerCase();
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
      throw new SyncClientError(400, "Сервер синхронизации должен работать по https:// (http:// допустим только для этого компьютера)");
    }
  } else {
    throw new SyncClientError(400, "Адрес сервера синхронизации должен начинаться с https://");
  }
  return url.origin;
}

function parsePending(raw: string | null, cipher: SecretCipher | undefined): PendingLink | null {
  if (!raw || !cipher) return null;
  try {
    const value = JSON.parse(cipher.decrypt(raw)) as unknown;
    if (!isRecord(value)) return null;
    const { url, requestId, pollToken, expiresAt } = value;
    if (
      typeof url !== "string" ||
      typeof requestId !== "string" || !DEVICE_REQUEST_ID_RE.test(requestId) ||
      typeof pollToken !== "string" || !DEVICE_TOKEN_RE.test(pollToken) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0
    ) {
      return null;
    }
    // Адрес мог быть сохранён только после normalizeSyncServerUrl; проверяем повторно.
    return { url: normalizeSyncServerUrl(url), requestId, pollToken, expiresAt };
  } catch {
    return null;
  }
}

function readPending(db: Db, cipher?: SecretCipher): PendingLink | null {
  return parsePending(getMeta(db, M.pendingCipher), cipher);
}

function savePending(db: Db, cipher: SecretCipher, pending: PendingLink): void {
  const plain = JSON.stringify(pending);
  const encrypted = cipher.encrypt(plain);
  if (!encrypted || encrypted === plain || cipher.decrypt(encrypted) !== plain) {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: не удалось сохранить заявку на привязку");
  }
  setMeta(db, M.pendingCipher, encrypted);
}

function clearPending(db: Db): void {
  db.prepare("DELETE FROM meta WHERE key = ?").run(M.pendingCipher);
}

/** Возвращает расшифрованный device-токен локального пульта или null. */
export function getSyncDeviceToken(db: Db, cipher?: SecretCipher): string | null {
  const encrypted = getMeta(db, M.deviceTokenCipher);
  if (!encrypted || !cipher) return null;
  try {
    const token = cipher.decrypt(encrypted);
    return DEVICE_TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  }
}

function hasLinkedDevice(db: Db, cipher?: SecretCipher): boolean {
  return Boolean(getMeta(db, M.serverUrl) && getMeta(db, M.deviceId) && getSyncDeviceToken(db, cipher));
}

function clearLinkedDevice(
  db: Db,
  opts: { keepAttemptAt?: boolean; error?: string | null } = {}
): void {
  const keys: string[] = [
    M.deviceId,
    M.deviceTokenCipher,
    M.deviceName,
    M.platform,
    M.linkedAt,
    M.accountName,
    M.accountUsername,
    M.lastSyncAt,
    M.lastError,
    M.revision,
    M.pendingCipher
  ];
  if (!opts.keepAttemptAt) keys.push(M.lastAttemptAt);
  const remove = db.prepare("DELETE FROM meta WHERE key = ?");
  for (const key of keys) remove.run(key);
  clearSubscriptionMirrors(db);
  if (opts.error) setMeta(db, M.lastError, opts.error.slice(0, 300));
}

export function getSyncLocalStatus(db: Db, cipher?: SecretCipher, now: number = Date.now()): SyncLocalStatusDTO {
  const serverUrl = getMeta(db, M.serverUrl);
  const deviceId = getMeta(db, M.deviceId);
  const token = getSyncDeviceToken(db, cipher);
  const linked = Boolean(serverUrl && deviceId && token);
  const platformRaw = getMeta(db, M.platform);
  const pending = readPending(db, cipher);
  const activePending = pending && pending.expiresAt > now ? pending : null;
  return {
    serverUrl,
    linked,
    deviceId: linked ? deviceId : null,
    deviceName: getMeta(db, M.deviceName),
    platform: platformRaw ? normalizeDevicePlatform(platformRaw) : null,
    accountName: linked ? getMeta(db, M.accountName) : null,
    accountUsername: linked ? getMeta(db, M.accountUsername) : null,
    linkedAt: linked ? numberMeta(db, M.linkedAt) : null,
    lastSyncAt: numberMeta(db, M.lastSyncAt),
    lastAttemptAt: numberMeta(db, M.lastAttemptAt),
    lastError: getMeta(db, M.lastError),
    revision: numberMeta(db, M.revision) ?? 0,
    pending: activePending ? { url: activePending.url, expiresAt: activePending.expiresAt } : null
  };
}

/** Сохраняет адрес сервера синхронизации. При активной привязке смена адреса запрещена. */
export function saveSyncServerSettings(
  db: Db,
  rawUrl: unknown,
  opts: { cipher?: SecretCipher; now?: () => number } = {}
): SyncServerSettingsDTO {
  const serverUrl = normalizeSyncServerUrl(rawUrl);
  const current = getMeta(db, M.serverUrl);
  if (current !== serverUrl) {
    if (getMeta(db, M.deviceId)) {
      throw new SyncClientError(409, "Сначала отвяжите устройство, затем меняйте адрес сервера синхронизации");
    }
    const remove = db.prepare("DELETE FROM meta WHERE key = ?");
    for (const key of [M.pendingCipher, M.lastError, M.revision, M.deviceName, M.platform, M.lastAttemptAt, M.lastSyncAt]) {
      remove.run(key);
    }
    clearSubscriptionMirrors(db);
    setMeta(db, M.serverUrl, serverUrl);
  }
  return { local: getSyncLocalStatus(db, opts.cipher, opts.now?.() ?? Date.now()) };
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(50, Math.trunc(timeoutMs)) : REMOTE_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

interface CallContext {
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  timeoutMs: number;
}

/** Сетевой запрос к серверу синхронизации: ошибки соединения превращаются в SyncClientError. */
async function remoteFetch(ctx: CallContext, url: string, init: RequestInit): Promise<Response> {
  try {
    return await ctx.fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: requestSignal(ctx.signal, ctx.timeoutMs)
    });
  } catch (err) {
    if (ctx.signal?.aborted) throw new SyncClientError(LINKED_CANCEL_STATUS, "Синхронизация отменена");
    if (isTimeoutError(err)) throw new SyncClientError(504, "Сервер синхронизации не отвечает");
    throw new SyncClientError(502, "Не удалось связаться с сервером синхронизации");
  }
}

async function readJsonBody(res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

function remoteErrorText(body: unknown, fallback: string): string {
  if (isRecord(body) && typeof body.error === "string") {
    const text = body.error.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (text) return text.slice(0, 300);
  }
  return fallback;
}

function parseRemoteSyncResponse(body: unknown): RemoteSyncResponse | null {
  if (!isRecord(body)) return null;
  const { revision, snapshot } = body;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return null;
  const checked = validateSyncSnapshot(snapshot);
  if (!checked.ok) return null;
  return { revision, snapshot: checked.value };
}

function parseRemoteDeviceLinkStart(body: unknown): DeviceLinkStartDTO | null {
  if (!isRecord(body)) return null;
  const { requestId, pollToken, url, expiresAt } = body;
  if (
    typeof requestId !== "string" || !DEVICE_REQUEST_ID_RE.test(requestId) ||
    typeof pollToken !== "string" || !DEVICE_TOKEN_RE.test(pollToken) ||
    typeof url !== "string" || !/^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\?start=dl_[A-Za-z0-9_-]{32}$/.test(url) ||
    typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0
  ) {
    return null;
  }
  return { requestId, pollToken, url, expiresAt };
}

function parseRemoteDeviceLinkPoll(
  body: unknown
): DeviceLinkPollResult | { status: "invalid" } {
  if (!isRecord(body)) return { status: "invalid" };
  const status = body.status;
  if (status === "pending" || status === "expired" || status === "denied") return { status };
  if (status !== "linked") return { status: "invalid" };
  const { deviceToken, device, account } = body;
  if (typeof deviceToken !== "string" || !DEVICE_TOKEN_RE.test(deviceToken)) return { status: "invalid" };
  if (!isRecord(device) || typeof device.id !== "string" || !/^dev_[A-Za-z0-9_-]{22}$/.test(device.id)) {
    return { status: "invalid" };
  }
  const platform = normalizeDevicePlatform(device.platform);
  const dto: DeviceDTO = {
    id: device.id,
    name: cleanStoredDeviceName(device.name, platform),
    platform,
    telegramUserId: typeof device.telegramUserId === "string" ? device.telegramUserId : "",
    createdAt: typeof device.createdAt === "number" && Number.isFinite(device.createdAt) ? device.createdAt : 0,
    lastSeenAt: typeof device.lastSeenAt === "number" && Number.isFinite(device.lastSeenAt) ? device.lastSeenAt : 0,
    lastSyncAt: typeof device.lastSyncAt === "number" && Number.isFinite(device.lastSyncAt) ? device.lastSyncAt : null
  };
  if (!isRecord(account)) return { status: "invalid" };
  const accountDto: DeviceLinkAccountDTO = {
    name: cleanAccountName(account.name) ?? "Telegram",
    username: cleanAccountUsername(account.username)
  };
  return { status: "linked", deviceToken, device: dto, account: accountDto };
}

function linkContext(fetchImpl: typeof fetch | undefined, timeoutMs: number, signal?: AbortSignal): CallContext {
  return {
    fetchImpl: fetchImpl ?? fetch,
    signal,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REMOTE_TIMEOUT_MS
  };
}

/**
 * Создаёт одноразовую заявку на привязку этого пульта на сервере синхронизации.
 * Параметры заявки (включая poll-секрет) хранятся только в зашифрованном meta.
 */
export async function startSyncLink(
  db: Db,
  opts: SyncClientOptions & { deviceName?: unknown; platform?: unknown } = {}
): Promise<SyncLinkStartDTO> {
  const cipher = opts.cipher;
  if (!cipher) {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: привязка устройства невозможна");
  }
  const serverUrlRaw = getMeta(db, M.serverUrl);
  if (!serverUrlRaw) throw new SyncClientError(409, "Сначала укажите и сохраните адрес сервера синхронизации");
  let serverUrl: string;
  try {
    serverUrl = normalizeSyncServerUrl(serverUrlRaw);
  } catch {
    throw new SyncClientError(409, "Сохранённый адрес сервера синхронизации некорректен — сохраните его заново");
  }
  if (hasLinkedDevice(db, cipher)) {
    throw new SyncClientError(409, "Устройство уже привязано. Сначала отвяжите его.");
  }
  const platform: DevicePlatform = normalizeDevicePlatform(opts.platform);
  const nameInput = opts.deviceName === undefined || opts.deviceName === null
    ? defaultDeviceName(platform)
    : opts.deviceName;
  const validatedName = validateDeviceName(nameInput);
  if (!validatedName.ok) throw new SyncClientError(400, validatedName.error);

  const ctx = linkContext(opts.fetchImpl, opts.timeoutMs ?? REMOTE_TIMEOUT_MS, opts.signal);
  const res = await remoteFetch(ctx, `${serverUrl}/api/device-links`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ name: validatedName.clean, platform })
  });
  const body = await readJsonBody(res);
  if (!res.ok) {
    const message = remoteErrorText(body, `Сервер синхронизации отклонил привязку (HTTP ${res.status})`);
    if (res.status >= 400 && res.status < 500) throw new SyncClientError(res.status, message);
    throw new SyncClientError(502, message);
  }
  const created = parseRemoteDeviceLinkStart(body);
  if (!created) throw new SyncClientError(502, "Сервер синхронизации вернул некорректную ссылку привязки");

  savePending(db, cipher, {
    url: serverUrl,
    requestId: created.requestId,
    pollToken: created.pollToken,
    expiresAt: created.expiresAt
  });
  setMeta(db, M.deviceName, validatedName.clean);
  setMeta(db, M.platform, platform);
  db.prepare("DELETE FROM meta WHERE key = ?").run(M.lastError);
  return { url: created.url, expiresAt: created.expiresAt };
}

function commitLinkedDevice(
  db: Db,
  cipher: SecretCipher,
  linked: Extract<DeviceLinkPollResult, { status: "linked" }>,
  now: number
): SyncLocalStatusDTO {
  const platform = linked.device.platform;
  const deviceName = cleanStoredDeviceName(linked.device.name, platform);
  const plain = linked.deviceToken;
  let encrypted: string;
  try {
    encrypted = cipher.encrypt(plain);
    if (!encrypted || encrypted === plain || cipher.decrypt(encrypted) !== plain) throw new Error();
  } catch {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: не удалось сохранить токен устройства");
  }
  clearSubscriptionMirrors(db);
  setMeta(db, M.deviceId, linked.device.id);
  setMeta(db, M.deviceTokenCipher, encrypted);
  setMeta(db, M.deviceName, deviceName);
  setMeta(db, M.platform, platform);
  setMeta(db, M.linkedAt, String(now));
  if (linked.account.name) setMeta(db, M.accountName, linked.account.name);
  else db.prepare("DELETE FROM meta WHERE key = ?").run(M.accountName);
  if (linked.account.username) setMeta(db, M.accountUsername, linked.account.username);
  else db.prepare("DELETE FROM meta WHERE key = ?").run(M.accountUsername);
  setMeta(db, M.revision, "0");
  const remove = db.prepare("DELETE FROM meta WHERE key = ?");
  for (const key of [M.pendingCipher, M.lastError, M.lastSyncAt, M.lastAttemptAt]) remove.run(key);
  return getSyncLocalStatus(db, cipher, now);
}

/** Опрашивает сервер синхронизации по сохранённой заявке; успех сохраняет device-токен. */
export async function pollSyncLink(db: Db, opts: SyncClientOptions = {}): Promise<SyncLinkPollDTO> {
  const at = opts.now?.() ?? Date.now();
  const cipher = opts.cipher;
  const pendingRaw = getMeta(db, M.pendingCipher);
  if (pendingRaw && !cipher) {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: привязка устройства невозможна");
  }
  const pending = parsePending(pendingRaw, cipher);
  if (!pending) {
    if (pendingRaw) clearPending(db);
    const status: SyncLocalLinkState = hasLinkedDevice(db, cipher) ? "linked" : "expired";
    return { status, local: getSyncLocalStatus(db, cipher, at) };
  }
  if (pending.expiresAt <= at) {
    clearPending(db);
    return { status: "expired", local: getSyncLocalStatus(db, cipher, at) };
  }
  const ctx = linkContext(opts.fetchImpl, opts.timeoutMs ?? REMOTE_TIMEOUT_MS, opts.signal);
  // Сетевые сбои и таймауты не должны терять заявку: следующий опрос продолжит ожидание.
  const res = await remoteFetch(ctx, `${pending.url}/api/device-links/poll`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ requestId: pending.requestId, pollToken: pending.pollToken })
  });
  const body = await readJsonBody(res);
  if (!res.ok) {
    const message = remoteErrorText(body, `Сервер синхронизации отклонил опрос привязки (HTTP ${res.status})`);
    if (res.status >= 400 && res.status < 500) {
      // 400/403/404 не пройдут и при повторе тем же токеном — заявку закрываем.
      clearPending(db);
      throw new SyncClientError(res.status, message);
    }
    throw new SyncClientError(502, message);
  }
  const result = parseRemoteDeviceLinkPoll(body);
  if (result.status === "invalid") {
    throw new SyncClientError(502, "Сервер синхронизации вернул некорректный ответ привязки");
  }
  if (result.status === "pending") {
    return { status: "pending", local: getSyncLocalStatus(db, cipher, at) };
  }
  if (result.status === "expired" || result.status === "denied") {
    clearPending(db);
    return { status: result.status, local: getSyncLocalStatus(db, cipher, at) };
  }
  if (!cipher) {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: привязка устройства невозможна");
  }
  const local = commitLinkedDevice(db, cipher, result, at);
  return { status: "linked", local };
}

export interface SyncPairOptions extends SyncClientOptions {
  /** Код из бота (ABCD-EFGH) или для совместимости старая ссылка https://host/#pair=ABCD-EFGH. */
  code?: unknown;
  /** Адрес сервера синхронизации из формы ПК; если пусто — берётся из ссылки или сохранённый. */
  url?: unknown;
  deviceName?: unknown;
  platform?: unknown;
}

/**
 * Обменивает одноразовый код, выданный ботом в «Подключенных устройствах», на device-токен.
 * Адрес сервера синхронизации сохраняется (если передан), затем выполняется первичный синк.
 */
export async function pairSyncDevice(
  db: Db,
  opts: SyncPairOptions = {}
): Promise<SyncPairResultDTO> {
  const cipher = opts.cipher;
  if (!cipher) {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: привязка устройства невозможна");
  }
  const parsed = parseDevicePairInput(opts.code);
  if (!parsed) {
    throw new SyncClientError(400, "Введите код из 8 букв и цифр, например ABCD-EFGH, или ссылку для подключения");
  }
  if (hasLinkedDevice(db, cipher)) {
    throw new SyncClientError(409, "Устройство уже привязано. Сначала отвяжите его.");
  }
  const rawUrl = typeof opts.url === "string" && opts.url.trim()
    ? opts.url
    : parsed.serverUrl;
  if (rawUrl) {
    saveSyncServerSettings(db, rawUrl, { cipher, now: opts.now });
  }
  const serverUrlRaw = getMeta(db, M.serverUrl);
  if (!serverUrlRaw) {
    throw new SyncClientError(400, "Укажите адрес сервера синхронизации — HTTPS-адрес пульта на телефоне");
  }
  const serverUrl = normalizeSyncServerUrl(serverUrlRaw);
  const platform: DevicePlatform = normalizeDevicePlatform(opts.platform);
  const nameInput = opts.deviceName === undefined || opts.deviceName === null ||
    (typeof opts.deviceName === "string" && !opts.deviceName.trim())
    ? defaultDeviceName(platform)
    : opts.deviceName;
  const validatedName = validateDeviceName(nameInput);
  if (!validatedName.ok) throw new SyncClientError(400, validatedName.error);

  const ctx = linkContext(opts.fetchImpl, opts.timeoutMs ?? REMOTE_TIMEOUT_MS, opts.signal);
  const res = await remoteFetch(ctx, `${serverUrl}/api/device-pair`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ code: parsed.code, name: validatedName.clean, platform })
  });
  const body = await readJsonBody(res);
  if (!res.ok) {
    const message = remoteErrorText(body, `Сервер синхронизации отклонил код (HTTP ${res.status})`);
    if (res.status >= 400 && res.status < 500) throw new SyncClientError(res.status, message);
    throw new SyncClientError(502, message);
  }
  const result = parseRemoteDeviceLinkPoll(body);
  if (result.status !== "linked") {
    throw new SyncClientError(502, "Сервер синхронизации вернул некорректный ответ привязки");
  }
  const local = commitLinkedDevice(db, cipher, result, opts.now?.() ?? Date.now());
  return { status: "linked", local };
}

/** Отвязывает устройство локально: токен и данные привязки удаляются, адрес сервера остаётся. */
export function unlinkSyncDevice(
  db: Db,
  opts: { cipher?: SecretCipher; now?: () => number } = {}
): SyncServerSettingsDTO {
  clearLinkedDevice(db);
  return { local: getSyncLocalStatus(db, opts.cipher, opts.now?.() ?? Date.now()) };
}

function recordSyncError(db: Db, message: string): void {
  setMeta(db, M.lastError, message.slice(0, 300));
}

function resetDeviceAfterRevoke(db: Db, message: string): void {
  clearLinkedDevice(db, { keepAttemptAt: true, error: message });
}

const REVOKED_MESSAGE = "Привязка устройства отозвана. Привяжите пульт заново.";
const SYNC_PAID_ONLY_MESSAGE = "Синхронизация доступна на платном тарифе";

function remoteCallFailure(res: Response, body: unknown): SyncClientError {
  const message = remoteErrorText(body, `Сервер синхронизации вернул ошибку (HTTP ${res.status})`);
  const status = res.status >= 400 && res.status < 500 ? res.status : 502;
  const text = status === 502 ? `Сервер синхронизации временно недоступен (HTTP ${res.status})` : message;
  return new SyncClientError(status, text);
}

function networkFailure(err: unknown): SyncClientError {
  return err instanceof SyncClientError
    ? err
    : new SyncClientError(502, "Не удалось связаться с сервером синхронизации");
}

async function remoteSyncCall(
  db: Db,
  ctx: CallContext & { cipher: SecretCipher },
  url: string,
  init: RequestInit
): Promise<RemoteSyncResponse> {
  let res: Response;
  try {
    res = await remoteFetch(ctx, url, init);
  } catch (err) {
    const failure = networkFailure(err);
    if (failure.status !== LINKED_CANCEL_STATUS) recordSyncError(db, failure.message);
    throw failure;
  }
  const body = await readJsonBody(res);
  if (res.status === 401) {
    resetDeviceAfterRevoke(db, REVOKED_MESSAGE);
    throw new SyncClientError(401, REVOKED_MESSAGE);
  }
  if (!res.ok) {
    const failure = remoteCallFailure(res, body);
    recordSyncError(db, failure.message);
    throw failure;
  }
  const parsed = parseRemoteSyncResponse(body);
  if (!parsed) {
    const message = "Некорректный ответ сервера синхронизации";
    recordSyncError(db, message);
    throw new SyncClientError(502, message);
  }
  return parsed;
}

/**
 * История платежей аккаунта с сервера сохраняется в зеркало для панели подписки.
 * Best-effort: ошибки (кроме отзыва устройства и отмены) не ломают синхронизацию.
 */
async function syncPaymentsMirror(
  db: Db,
  ctx: CallContext,
  serverUrl: string,
  headers: Record<string, string>,
  checkedAt: number
): Promise<void> {
  let res: Response;
  try {
    res = await remoteFetch(ctx, `${serverUrl}/api/subscription/payments`, { method: "GET", headers });
  } catch (err) {
    if (err instanceof SyncClientError && err.status === LINKED_CANCEL_STATUS) throw err;
    return;
  }
  if (ctx.signal?.aborted) throw new SyncClientError(LINKED_CANCEL_STATUS, "Синхронизация отменена");
  const body = await readJsonBody(res);
  if (res.status === 401) {
    resetDeviceAfterRevoke(db, REVOKED_MESSAGE);
    throw new SyncClientError(401, REVOKED_MESSAGE);
  }
  if (!res.ok) return;
  const mirror = parseSubscriptionPaymentsResponse(body, checkedAt);
  if (!mirror) return;
  saveSubscriptionPaymentsMirror(db, mirror);
}

/**
 * Читает подписку аккаунта с сервера синхронизации и сохраняет зеркало.
 * `"legacy"` — старый сервер не пускает устройство к `/api/subscription`,
 * действует прежняя локальная проверка подписки.
 */
async function syncSubscriptionMirror(
  db: Db,
  ctx: CallContext,
  serverUrl: string,
  headers: Record<string, string>,
  checkedAt: number
): Promise<"paid" | "free" | "legacy"> {
  let res: Response;
  try {
    res = await remoteFetch(ctx, `${serverUrl}/api/subscription`, { method: "GET", headers });
  } catch (err) {
    const failure = networkFailure(err);
    if (failure.status !== LINKED_CANCEL_STATUS) recordSyncError(db, failure.message);
    throw failure;
  }
  if (ctx.signal?.aborted) throw new SyncClientError(LINKED_CANCEL_STATUS, "Синхронизация отменена");
  const body = await readJsonBody(res);
  if (res.status === 401) {
    resetDeviceAfterRevoke(db, REVOKED_MESSAGE);
    throw new SyncClientError(401, REVOKED_MESSAGE);
  }
  if (res.status === 403 || res.status === 404) {
    // Старый сервер без device-доступа к подписке: возвращаемся к локальной проверке.
    clearSubscriptionMirrors(db);
    return "legacy";
  }
  if (!res.ok) {
    const failure = remoteCallFailure(res, body);
    recordSyncError(db, failure.message);
    throw failure;
  }
  const mirror = parseSubscriptionInfoResponse(body, checkedAt);
  if (!mirror) {
    const message = "Некорректный ответ сервера синхронизации";
    recordSyncError(db, message);
    throw new SyncClientError(502, message);
  }
  // Зеркало сохраняется до mergeAndApplySyncSnapshot: reconcileWatchlistLimit читает подписку.
  saveSubscriptionMirror(db, mirror);
  db.prepare("DELETE FROM meta WHERE key = ?").run(M.lastError);
  await syncPaymentsMirror(db, ctx, serverUrl, headers, checkedAt);
  const paid = !mirror.banned && mirror.expiresAt !== null && mirror.expiresAt > checkedAt;
  return paid ? "paid" : "free";
}

async function runSyncNowInternal(db: Db, opts: SyncClientOptions): Promise<SyncRunResponseDTO> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  // Привязанный пульт узнаёт о подписке с сервера (оплата в Telegram хранится в его базе),
  // поэтому локальный бесплатный тариф не должен блокировать синхронизацию.
  const linked = hasLinkedDevice(db, opts.cipher);
  if (!linked && !isPaidActive(db, undefined, startedAt)) {
    throw new SyncClientError(402, SYNC_PAID_ONLY_MESSAGE);
  }
  const cipher = opts.cipher;
  if (!cipher) {
    throw new SyncClientError(409, "Защищённое хранилище недоступно: синхронизация невозможна");
  }
  const serverUrlRaw = getMeta(db, M.serverUrl);
  const token = getSyncDeviceToken(db, cipher);
  if (!serverUrlRaw || !token || !getMeta(db, M.deviceId)) {
    throw new SyncClientError(409, "Сначала привяжите устройство к Telegram-аккаунту");
  }
  let serverUrl: string;
  try {
    serverUrl = normalizeSyncServerUrl(serverUrlRaw);
  } catch {
    throw new SyncClientError(409, "Сохранённый адрес сервера синхронизации некорректен — сохраните его заново");
  }
  setMeta(db, M.lastAttemptAt, String(startedAt));

  const ctx: CallContext & { cipher: SecretCipher } = {
    cipher,
    fetchImpl: opts.fetchImpl ?? fetch,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? REMOTE_TIMEOUT_MS
  };
  const headers = {
    accept: "application/json",
    [TELEGRAM_DEVICE_TOKEN_HEADER]: token
  };

  if (linked) {
    const plan = await syncSubscriptionMirror(db, ctx, serverUrl, headers, now());
    if (plan === "free" || (plan === "legacy" && !isPaidActive(db, undefined, startedAt))) {
      throw new SyncClientError(402, SYNC_PAID_ONLY_MESSAGE);
    }
  }

  // 1. Забираем снимок сервера и вливаем его в локальную базу по LWW.
  const remote = await remoteSyncCall(db, ctx, `${serverUrl}/api/sync`, { method: "GET", headers });
  if (opts.signal?.aborted) throw new SyncClientError(LINKED_CANCEL_STATUS, "Синхронизация отменена");
  const first = mergeAndApplySyncSnapshot(db, remote.snapshot, undefined, now());

  // 2. Отправляем объединённый снимок на сервер; сервер — источник истины и вернёт финал.
  if (opts.signal?.aborted) throw new SyncClientError(LINKED_CANCEL_STATUS, "Синхронизация отменена");
  const pushed = await remoteSyncCall(db, ctx, `${serverUrl}/api/sync`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ snapshot: first.snapshot })
  });
  if (opts.signal?.aborted) throw new SyncClientError(LINKED_CANCEL_STATUS, "Синхронизация отменена");

  // 3. Применяем финальный снимок сервера и фиксируем ревизию/время.
  const applied = mergeAndApplySyncSnapshot(db, pushed.snapshot, undefined, now());
  const completedAt = now();
  setMeta(db, M.lastSyncAt, String(completedAt));
  setMeta(db, M.revision, String(pushed.revision));
  db.prepare("DELETE FROM meta WHERE key = ?").run(M.lastError);
  const finalSnapshot = applied.snapshot;
  return {
    status: "ok",
    report: {
      revision: pushed.revision,
      watchlistCount: finalSnapshot.watchlists.filter((record) => !record.deleted).length,
      listingStateCount: finalSnapshot.listingStates.length,
      syncedAt: completedAt
    }
  };
}

const inFlightRuns = new WeakMap<Db, Promise<SyncRunResponseDTO>>();

/** Ручной/фоновый прогон синхронизации; параллельные вызовы для одной базы объединяются. */
export function runSyncNow(db: Db, opts: SyncClientOptions = {}): Promise<SyncRunResponseDTO> {
  const active = inFlightRuns.get(db);
  if (active) return active;
  const task = runSyncNowInternal(db, opts).finally(() => {
    if (inFlightRuns.get(db) === task) inFlightRuns.delete(db);
  });
  inFlightRuns.set(db, task);
  return task;
}

export interface SyncSchedulerOptions {
  cipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export interface SyncSchedulerHandle {
  start(): void;
  stop(): void;
  wake(): void;
  whenIdle(): Promise<void>;
}

/**
 * Фоновый автосинк по таймеру (по умолчанию раз в 30 с): без наложений,
 * таймер не держит процесс, stop() останавливает и отменяет текущий запрос.
 */
export function createSyncScheduler(db: Db, opts: SyncSchedulerOptions = {}): SyncSchedulerHandle {
  const intervalMs = Number.isFinite(opts.intervalMs) && (opts.intervalMs ?? 0) > 0
    ? Math.max(10, Math.trunc(opts.intervalMs as number))
    : SYNC_INTERVAL_MS;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && (opts.timeoutMs ?? 0) > 0
    ? Math.trunc(opts.timeoutMs as number)
    : REMOTE_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let controller: AbortController | null = null;
  let wakeRequested = false;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (delay: number) => {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      run();
    }, Math.max(0, delay));
    timer.unref?.();
  };

  const run = (): void => {
    if (stopped || inFlight) return;
    // Подписку проверяет сервер по device-токену; локальный тариф не важен.
    if (!hasLinkedDevice(db, opts.cipher)) {
      schedule(intervalMs);
      return;
    }
    const abort = new AbortController();
    controller = abort;
    const task: Promise<void> = runSyncNow(db, {
      cipher: opts.cipher,
      fetchImpl: opts.fetchImpl,
      now,
      signal: abort.signal,
      timeoutMs
    }).then(
      (res) => {
        const report = res.report;
        opts.log?.(`[sync] синхронизировано: ревизия ${report.revision}, поисков ${report.watchlistCount}, отметок ${report.listingStateCount}`);
      },
      (err) => {
        if (err instanceof SyncClientError && err.status === LINKED_CANCEL_STATUS) return;
        // 402 — обычное состояние бесплатного аккаунта на сервере, не засоряем лог.
        if (err instanceof SyncClientError && err.status === 402) return;
        if (!stopped) opts.log?.(`[sync] ${err instanceof Error ? err.message : "ошибка синхронизации"}`);
      }
    ).then(() => {
      if (controller === abort) controller = null;
      if (inFlight === task) inFlight = null;
      if (stopped) return;
      if (wakeRequested) {
        wakeRequested = false;
        run();
      } else {
        schedule(intervalMs);
      }
    });
    inFlight = task;
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      if (hasLinkedDevice(db, opts.cipher)) run();
      else schedule(intervalMs);
    },
    stop() {
      stopped = true;
      clearTimer();
      wakeRequested = false;
      controller?.abort();
    },
    wake() {
      if (stopped) return;
      clearTimer();
      if (inFlight) {
        wakeRequested = true;
        return;
      }
      started = true;
      run();
    },
    async whenIdle() {
      // Ждём завершения текущего прогона (после abort он завершается быстро).
      while (inFlight) {
        const task = inFlight;
        await task.catch(() => undefined);
        if (inFlight === task) break;
      }
    }
  };
}
