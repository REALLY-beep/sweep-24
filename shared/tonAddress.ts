/**
 * TON-адреса для USDT-платежей (общий чистый модуль без Node.js).
 *
 * Поддерживаются только mainnet-адреса workchain 0: raw `0:<64 hex>` и
 * user-friendly 48-символьные base64url (`UQ...` / `EQ...`) с проверкой CRC16-XMODEM.
 * Тестовые (`testnet`-флаг), masterchain и битые адреса отклоняются.
 */

export interface ParsedTonAddress {
  /** Канонический raw-адрес `0:<64 hex>`. */
  raw: string;
  /** Workchain (всегда 0 для поддерживаемых адресов). */
  workchain: 0;
  /** 32-байтовый хеш адреса в hex. */
  hash: string;
  /** Исходный friendly-адрес был bounceable (`EQ...`). */
  bounceable: boolean;
  /** Нормализованный основной friendly-адрес `UQ...` (non-bounceable, mainnet). */
  friendly: string;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function crc16Xmodem(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

function base64UrlToBytes(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const c0 = B64_ALPHABET.indexOf(text[i]);
    const c1 = B64_ALPHABET.indexOf(text[i + 1] ?? "");
    if (c0 < 0 || c1 < 0) return null;
    const has2 = i + 2 < text.length;
    const has3 = i + 3 < text.length;
    const c2 = has2 ? B64_ALPHABET.indexOf(text[i + 2]) : 0;
    const c3 = has3 ? B64_ALPHABET.indexOf(text[i + 3]) : 0;
    if (c2 < 0 || c3 < 0) return null;
    out.push((c0 << 2) | (c1 >> 4));
    if (has2) out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
    if (has3) out.push(((c2 & 0x03) << 6) | c3);
  }
  return new Uint8Array(out);
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** Собирает user-friendly адрес из raw `0:<64 hex>`; по умолчанию non-bounceable `UQ...`. */
export function encodeTonFriendlyAddress(raw: string, opts: { bounceable?: boolean } = {}): string | null {
  const m = /^0:([0-9a-fA-F]{64})$/.exec(raw.trim());
  if (!m) return null;
  const hash = hexToBytes(m[1]);
  if (!hash) return null;
  const bytes = new Uint8Array(36);
  bytes[0] = opts.bounceable ? 0x11 : 0x51;
  bytes[1] = 0;
  bytes.set(hash, 2);
  const crc = crc16Xmodem(bytes.subarray(0, 34));
  bytes[34] = (crc >> 8) & 0xff;
  bytes[35] = crc & 0xff;
  return bytesToBase64Url(bytes);
}

/** Разбирает raw или friendly TON-адрес; возвращает null для testnet/битых/чужих workchain. */
export function parseTonAddress(input: unknown): ParsedTonAddress | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text) return null;

  const rawMatch = /^(-?\d+):([0-9a-fA-F]{64})$/.exec(text);
  if (rawMatch) {
    if (rawMatch[1] !== "0") return null;
    const hash = rawMatch[2].toLowerCase();
    const friendly = encodeTonFriendlyAddress(`0:${hash}`);
    if (!friendly) return null;
    return { raw: `0:${hash}`, workchain: 0, hash, bounceable: false, friendly };
  }

  if (!/^[A-Za-z0-9_-]{48}$/.test(text)) return null;
  const bytes = base64UrlToBytes(text);
  if (!bytes || bytes.length !== 36) return null;
  const tag = bytes[0];
  // Биты testnet (0x80) и неизвестные флаги отклоняются.
  if (tag & 0x80) return null;
  const baseTag = tag & 0x7f;
  if (baseTag !== 0x11 && baseTag !== 0x51) return null;
  const workchain = bytes[1] > 127 ? bytes[1] - 256 : bytes[1];
  if (workchain !== 0) return null;
  const expectedCrc = crc16Xmodem(bytes.subarray(0, 34));
  const actualCrc = (bytes[34] << 8) | bytes[35];
  if (expectedCrc !== actualCrc) return null;
  const hashBytes = bytes.subarray(2, 34);
  const hash = bytesToHex(hashBytes);
  const friendly = encodeTonFriendlyAddress(`0:${hash}`);
  if (!friendly) return null;
  return { raw: `0:${hash}`, workchain: 0, hash, bounceable: baseTag === 0x11, friendly };
}

/** Нормализует TON-адрес к основному friendly `UQ...` или возвращает null. */
export function normalizeTonAddress(input: unknown): string | null {
  return parseTonAddress(input)?.friendly ?? null;
}

/** Канонический raw-адрес `0:<64 hex>` или null. */
export function tonAddressToRaw(input: unknown): string | null {
  return parseTonAddress(input)?.raw ?? null;
}

/** Официальный jetton-мастер USDT в сети TON (mainnet, workchain 0, 6 знаков). */
export const USDT_TON_MASTER_ADDRESS = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
export const USDT_TON_MASTER_RAW = "0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe";
export const USDT_TON_DECIMALS = 6;
