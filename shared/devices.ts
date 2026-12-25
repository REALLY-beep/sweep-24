/**
 * Контракты привязки устройств к Telegram-аккаунту SWEEP (24).
 * Модуль не зависит от Node.js: используется сервером, ботом и интерфейсом.
 */

export const TELEGRAM_DEVICE_LINK_TTL_MS = 10 * 60_000;
export const TELEGRAM_DEVICE_PAIR_TTL_MS = 10 * 60_000;
export const TELEGRAM_DEVICE_TOKEN_HEADER = "x-sweep-device";
export const DEVICE_LINK_START_PREFIX = "dl_";
export const DEVICE_NAME_MAX = 64;

export const DEVICE_LINK_CODE_RE = /^[A-Za-z0-9_-]{32}$/;
export const DEVICE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const DEVICE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const DEVICE_ID_RE = /^dev_[A-Za-z0-9_-]{22}$/;

/** Одноразовый код подключения, который бот показывает пользователю для ввода на ПК. */
export const DEVICE_PAIR_CODE_LENGTH = 8;
/** Алфавит без похожих символов (0/O, 1/I): 32 знака, код из 8 знаков — 40 бит. */
export const DEVICE_PAIR_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DEVICE_PAIR_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;
export const DEVICE_PAIR_LINK_PARAM = "pair";

/** Приводит введённый пользователем код к каноническому виду (без дефисов и пробелов). */
export function normalizeDevicePairCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.toUpperCase().replace(/[\s\u00a0\u2010-\u2015-]+/g, "");
  return DEVICE_PAIR_CODE_RE.test(clean) ? clean : null;
}

/** Код для показа человеку: XXXX-XXXX. */
export function formatDevicePairCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export interface DevicePairInput {
  code: string;
  /** Origin сервера, если в поле вставили старую ссылку подключения вместо кода (совместимость). */
  serverUrl: string | null;
}

/**
 * Разбирает поле «Код из бота»: сам код (ABCD-EFGH, abcd efgh) или для совместимости
 * старую ссылку https://host/#pair=ABCD-EFGH (бот её больше не показывает).
 */
export function parseDevicePairInput(raw: unknown): DevicePairInput | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    const fromHash = new URLSearchParams(url.hash.replace(/^#/, "")).get(DEVICE_PAIR_LINK_PARAM);
    const fromQuery = url.searchParams.get(DEVICE_PAIR_LINK_PARAM);
    const code = normalizeDevicePairCode(fromHash ?? fromQuery);
    return code ? { code, serverUrl: url.origin } : null;
  }
  const code = normalizeDevicePairCode(text);
  return code ? { code, serverUrl: null } : null;
}

export type DevicePlatform = "windows" | "macos" | "linux" | "android" | "ios" | "other";

export const DEVICE_PLATFORMS: readonly DevicePlatform[] = [
  "windows",
  "macos",
  "linux",
  "android",
  "ios",
  "other"
];

const PLATFORM_LABELS: Record<DevicePlatform, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  android: "Android",
  ios: "iOS",
  other: "другая ОС"
};

export function normalizeDevicePlatform(raw: unknown): DevicePlatform {
  if (typeof raw !== "string") return "other";
  const value = raw.trim().toLowerCase();
  if (!value) return "other";
  if (value === "windows" || value === "win32" || value === "win" || value.startsWith("win")) return "windows";
  if (
    value === "macos" || value === "darwin" || value === "mac" || value === "osx" ||
    value.includes("mac")
  ) {
    return "macos";
  }
  if (value === "linux" || value === "ubuntu" || value.startsWith("linux")) return "linux";
  if (value.includes("android")) return "android";
  if (value === "ios" || value === "iphone" || value === "ipad" || value.includes("iphone") || value.includes("ipad") || value.includes("ipod")) {
    return "ios";
  }
  return "other";
}

export function devicePlatformLabel(platform: DevicePlatform): string {
  return PLATFORM_LABELS[platform] ?? PLATFORM_LABELS.other;
}

export function defaultDeviceName(platform: DevicePlatform): string {
  switch (platform) {
    case "windows":
      return "Компьютер Windows";
    case "macos":
      return "Компьютер macOS";
    case "linux":
      return "Компьютер Linux";
    case "android":
      return "Телефон Android";
    case "ios":
      return "iPhone";
    default:
      return "Устройство SWEEP";
  }
}

export function validateDeviceName(
  raw: unknown
): { ok: true; clean: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "Название устройства должно быть строкой" };
  // Управляющие символы запрещены до схлопывания пробелов: переводы строк и табы в имени не нужны.
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, error: "Название устройства содержит недопустимые символы" };
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return { ok: false, error: "Укажите название устройства" };
  if (clean.length > DEVICE_NAME_MAX) {
    return { ok: false, error: `Название устройства длиннее ${DEVICE_NAME_MAX} символов` };
  }
  if (/^\[object [a-z]+\]$/i.test(clean)) {
    return { ok: false, error: "Некорректное название устройства" };
  }
  return { ok: true, clean };
}

/** Краткое имя устройства для интерфейса: строка без управляющих символов, не длиннее лимита. */
export function cleanStoredDeviceName(raw: unknown, platform: DevicePlatform = "other"): string {
  if (typeof raw === "string") {
    const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    if (clean && clean.length <= DEVICE_NAME_MAX) return clean;
    if (clean) return clean.slice(0, DEVICE_NAME_MAX).trim();
  }
  return defaultDeviceName(platform);
}

export interface DeviceDTO {
  id: string;
  name: string;
  platform: DevicePlatform;
  telegramUserId: string;
  createdAt: number;
  lastSeenAt: number;
  lastSyncAt: number | null;
}

export interface DeviceLinkStartDTO {
  requestId: string;
  pollToken: string;
  url: string;
  expiresAt: number;
}

export interface DevicePairCodeDTO {
  code: string;
  expiresAt: number;
}

export type DevicePairLinkedDTO = Extract<DeviceLinkPollResult, { status: "linked" }>;

export interface DeviceLinkAccountDTO {
  name: string;
  username: string | null;
}

export type DeviceLinkPollResult =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "denied" }
  | {
      status: "linked";
      deviceToken: string;
      device: DeviceDTO;
      account: DeviceLinkAccountDTO;
    };

export interface DeviceListDTO {
  items: DeviceDTO[];
}
