/**
 * Разбор и проверка чеков Kaspi для подписки SWEEP (24).
 *
 * Модуль чистый и офлайн-тестируемый: парсер текста/ссылки/QR не делает сетевых
 * запросов, а публичная страница проверяется только если вызывающий код передал
 * `fetchImpl` (runtime/бот передают обычный fetch, тесты — подмену или ничего).
 *
 * Правила:
 * - официальный Kaspi — только `https://kaspi.kz` и `https://*.kaspi.kz`;
 *   «kaspi»-похожие неофициальные домены считаются явной подделкой;
 * - из чека извлекаются номер операции, сумма в тенге и дата/время;
 * - дата чека должна быть свежей (не в будущем и не старше окна приёма);
 * - по публичной странице (если она есть) сверяются номер операции и сумма.
 */
import { createHash } from "node:crypto";

export const KASPI_RECEIPT_MAX_AGE_DAYS = 30;
export const KASPI_FUTURE_SKEW_MS = 24 * 3600 * 1000;
export const KASPI_PUBLIC_PAGE_TIMEOUT_MS = 8_000;
const KASPI_PUBLIC_PAGE_MAX_BYTES = 512 * 1024;

export type KaspiPublicPageStatus = "not_checked" | "verified" | "unverified" | "mismatch";

export interface KaspiReceiptSource {
  text?: string;
  url?: string;
  fileId?: string;
  fileName?: string;
  mimeType?: string;
  fingerprint?: string;
}

export interface ParsedKaspiReceipt {
  operationId: string | null;
  amountKzt: number | null;
  receiptDate: number | null;
  /** Все найденные ссылки (со схемой). */
  urls: string[];
  /** Официальные https-ссылки Kaspi. */
  officialUrls: string[];
  /** Первая «kaspi»-похожая неофициальная ссылка (признак подделки). */
  suspiciousUrl: string | null;
  /** Официальная ссылка на публичную страницу чека (если есть путь/параметры). */
  publicUrl: string | null;
  /** Хеш канонического содержимого чека для защиты от повторной отправки. */
  fingerprint: string | null;
}

export interface KaspiPageCheckResult {
  status: KaspiPublicPageStatus;
  /** Короткая причина для журнала/риск-флага (без токенов). */
  detail: string;
}

const NUM_CHARS = "0-9 \\u00a0\\u202f'.,";
const CURRENCY = "(?:₸|тг\\.?(?![А-Яа-яA-Za-z])|тенге(?![А-Яа-яA-Za-z])|kzt(?![A-Za-z]))";

function cleanInputText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .trim();
}

/** Убирает HTML-теги и базовые сущности, оставляя видимый текст страницы. */
function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Канонический номер операции: только A-Z0-9, верхний регистр, 6..40 символов, с цифрой. */
export function normalizeOperationId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/[\s-]+/g, "").toUpperCase();
  if (!/^[A-Z0-9]{6,40}$/.test(clean) || !/\d/.test(clean)) return null;
  return clean;
}

/** Нормализует хост: нижний регистр, без завершающей точки. */
function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

export function isOfficialKaspiHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "kaspi.kz" || host.endsWith(".kaspi.kz");
}

/**
 * Разбирает число из чека: пробелы/апострофы — тысячи, `4.500` и `4,500` —
 * тысячи, `4500,00`/`4500.00` — дробная часть; возвращает целые тенге.
 */
export function parseKaspiAmount(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  let s = raw.replace(/[\s\u00a0\u202f']/g, "").replace(/[^\d.,]/g, "");
  if (!/\d/.test(s)) return null;
  s = s.replace(/[.,]+$/, "");
  if (!s) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normalized: string;
  if (lastDot !== -1 && lastComma !== -1) {
    const decSep = lastDot > lastComma ? "." : ",";
    const other = decSep === "." ? "," : ".";
    const parts = s.split(decSep);
    if (parts.length !== 2) return null;
    const intPart = parts[0].split(other).join("");
    const frac = parts[1];
    if (!/^\d+$/.test(intPart) || !/^\d{1,2}$/.test(frac)) return null;
    normalized = `${intPart}.${frac}`;
  } else if (lastDot !== -1 || lastComma !== -1) {
    const sep = lastDot !== -1 ? "." : ",";
    const parts = s.split(sep);
    if (parts.length > 2) {
      if (!parts.every((p, i) => (i === 0 ? /^\d{1,3}$/.test(p) : /^\d{3}$/.test(p)))) return null;
      normalized = parts.join("");
    } else {
      const [a, b] = parts;
      if (!a || !b) return null;
      if (b.length === 3 && a.length >= 1 && a.length <= 3) normalized = `${a}${b}`;
      else if (b.length >= 1 && b.length <= 2) normalized = `${a}.${b}`;
      else return null;
    }
  } else {
    normalized = s;
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000_000) return null;
  return Math.round(value);
}

/** Суммы рядом с подписью «Сумма/Итого/Amount/Total». */
export function extractLabeledAmounts(text: string): number[] {
  const out: number[] = [];
  const re = new RegExp(
    `(?:общая\\s+)?(?:сумма(?:\\s+(?:перевода|платежа|операции|пополнения|зачисления))?|итого(?:\\s+к\\s+оплате)?|amount|total)\\s*[:\\-–—]?\\s*([0-9][${NUM_CHARS}]{0,24})`,
    "gi"
  );
  for (const match of text.matchAll(re)) {
    const value = parseKaspiAmount(match[1]);
    if (value !== null) out.push(value);
  }
  return out;
}

/** Суммы с валютной меткой (₸, тг, тенге, KZT). */
export function extractCurrencyAmounts(text: string): number[] {
  const out: number[] = [];
  const re = new RegExp(`([0-9][${NUM_CHARS}]{0,24}?)\\s*${CURRENCY}`, "gi");
  for (const match of text.matchAll(re)) {
    const value = parseKaspiAmount(match[1]);
    if (value !== null) out.push(value);
  }
  return out;
}

function pickAmount(text: string): number | null {
  const labeled = extractLabeledAmounts(text);
  if (labeled.length > 0) return labeled[0];
  const marked = extractCurrencyAmounts(text);
  return marked.length > 0 ? marked[0] : null;
}

const MONTH_LIKE_DAYS = 31;

function buildLocalDate(
  year: number,
  month: number,
  day: number,
  hour = 12,
  minute = 0,
  second = 0
): number | null {
  if (year < 2000 || year > 2100) return null;
  if (month < 1 || month > 12 || day < 1 || day > MONTH_LIKE_DAYS) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  // Казахстан живёт по UTC+5 (Алматы/Астана); время без зоны трактуем как местное.
  return Date.UTC(year, month - 1, day, hour - 5, minute, second);
}

function expandYear(raw: string): number {
  const n = Number(raw);
  if (raw.length === 2) return n >= 70 ? 1900 + n : 2000 + n;
  return n;
}

interface DateCandidate {
  index: number;
  labeled: boolean;
  timestamp: number;
}

function collectDateCandidates(text: string): DateCandidate[] {
  const out: DateCandidate[] = [];
  const isLabeled = (index: number): boolean => {
    const before = text.slice(Math.max(0, index - 40), index);
    return /(?:дата|date|время|time|операц|платеж|перевод)/i.test(before);
  };
  const isoRe =
    /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?\s*(Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g;
  for (const match of text.matchAll(isoRe)) {
    const [whole, y, mo, d, h, mi, s, tz] = match;
    let ts: number | null = null;
    if (tz) {
      const iso = whole.replace(" ", "T");
      const parsed = Date.parse(iso);
      ts = Number.isFinite(parsed) ? parsed : null;
    } else {
      ts = buildLocalDate(Number(y), Number(mo), Number(d), h ? Number(h) : 12, mi ? Number(mi) : 0, s ? Number(s) : 0);
    }
    if (ts !== null) out.push({ index: match.index ?? 0, labeled: isLabeled(match.index ?? 0), timestamp: ts });
  }
  const dmyRe = /(?<!\d)(\d{1,2})[./](\d{1,2})[./](\d{2,4})(?!\d)(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/g;
  for (const match of text.matchAll(dmyRe)) {
    const [whole, d, mo, y, h, mi, s] = match;
    const year = expandYear(y);
    const ts = buildLocalDate(
      year,
      Number(mo),
      Number(d),
      h ? Number(h) : 12,
      mi ? Number(mi) : 0,
      s ? Number(s) : 0
    );
    if (ts !== null) {
      out.push({ index: match.index ?? 0, labeled: isLabeled(match.index ?? 0) || Boolean(h), timestamp: ts });
    }
    void whole;
  }
  return out;
}

/** Первая валидная дата чека (мс UTC); подписанные даты приоритетнее. */
export function extractReceiptDate(text: string): number | null {
  const candidates = collectDateCandidates(text);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Number(b.labeled) - Number(a.labeled) || a.index - b.index);
  return candidates[0]?.timestamp ?? null;
}

export type ReceiptDateStatus = "ok" | "missing" | "invalid";

/** Проверяет, что дата чека не в будущем и не старше окна приёма. */
export function validateReceiptDate(
  receiptDate: number | null,
  now: number = Date.now(),
  maxAgeDays: number = KASPI_RECEIPT_MAX_AGE_DAYS
): ReceiptDateStatus {
  if (receiptDate === null || !Number.isFinite(receiptDate)) return "missing";
  if (receiptDate > now + KASPI_FUTURE_SKEW_MS) return "invalid";
  if (receiptDate < now - Math.max(1, maxAgeDays) * 24 * 3600 * 1000) return "invalid";
  return "ok";
}

const OP_LABEL_RE =
  /(?:номер\s+операции|№\s*операции|id\s+операции|код\s+операции|идентификатор\s+операции|операция\s*№|номер\s+чека|№\s*чека|чек\s*№|id\s+чека|operation(?:\s+(?:id|number|no\.?))?|transaction(?:\s+id)?|receipt(?:\s+(?:id|number|no\.?))?|order(?:\s+id)?)\s*[:№#\-–—]?\s*([A-Za-z0-9][A-Za-z0-9-]{5,39})(?![A-Za-z0-9-])/gi;

/** Номера операций из текста по подписям (в порядке появления). */
export function extractTextOperationIds(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(OP_LABEL_RE)) {
    const id = normalizeOperationId(match[1]);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

const URL_OP_KEYS = new Set([
  "operationid",
  "operation_id",
  "operation",
  "receiptid",
  "receipt_id",
  "receipt",
  "checkid",
  "check_id",
  "check",
  "payid",
  "pay_id",
  "paymentid",
  "payment_id",
  "transactionid",
  "transaction_id",
  "orderid",
  "order_id",
  "id"
]);

const URL_OP_SEGMENT_KEYS = new Set([
  "receipt",
  "receipts",
  "check",
  "checks",
  "cheque",
  "operation",
  "operations",
  "transfer",
  "transfers",
  "payment",
  "payments",
  "pay",
  "order",
  "orders"
]);

function extractUrlOperationId(url: URL): string | null {
  for (const [key, value] of url.searchParams) {
    if (!URL_OP_KEYS.has(key.toLowerCase().replace(/-/g, "_"))) continue;
    const id = normalizeOperationId(value);
    if (id) return id;
  }
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  for (let i = 0; i < segments.length; i++) {
    const prev = i > 0 ? segments[i - 1].toLowerCase() : "";
    if (URL_OP_SEGMENT_KEYS.has(prev)) {
      const id = normalizeOperationId(segments[i]);
      if (id) return id;
    }
  }
  const last = segments[segments.length - 1];
  if (last) {
    const id = normalizeOperationId(last);
    if (id) return id;
  }
  return null;
}

interface UrlClassification {
  raw: string;
  official: boolean;
  suspicious: boolean;
  url: URL | null;
}

/** Классифицирует ссылку: официальный Kaspi, «kaspi»-похожая подделка или прочая. */
export function classifyKaspiUrl(raw: string): UrlClassification {
  const trimmed = raw.trim().replace(/[),.;!?\]}»]+$/g, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    const looksKaspi = /kaspi/i.test(trimmed);
    return { raw: trimmed, official: false, suspicious: looksKaspi, url: null };
  }
  const host = normalizeHost(url.hostname);
  const hasCredentials = Boolean(url.username || url.password);
  if (isOfficialKaspiHost(host)) {
    if (url.protocol === "https:" && !hasCredentials) {
      return { raw: trimmed, official: true, suspicious: false, url };
    }
    // Официальный домен, но не https/с логином — не считаем подделкой, просто не используем.
    return { raw: trimmed, official: false, suspicious: false, url };
  }
  if (host.includes("kaspi") || /kaspi/i.test(url.username)) {
    return { raw: trimmed, official: false, suspicious: true, url };
  }
  return { raw: trimmed, official: false, suspicious: false, url };
}

const FULL_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;
const BARE_KASPI_RE =
  /(?<![A-Za-z0-9@._/-])(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]*kaspi[A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+(?:\/[^\s<>"'`]*)?/gi;

/** Все ссылки из текста: полные URL и «голые» kaspi-домены. */
export function extractUrls(text: string): string[] {
  const found: { raw: string; start: number }[] = [];
  for (const match of text.matchAll(FULL_URL_RE)) {
    const raw = match[0].replace(/[),.;!?\]}»]+$/g, "");
    if (raw) found.push({ raw, start: match.index ?? 0 });
  }
  for (const match of text.matchAll(BARE_KASPI_RE)) {
    const start = match.index ?? 0;
    const overlaps = found.some((item) => start >= item.start && start < item.start + item.raw.length);
    if (overlaps) continue;
    found.push({ raw: `https://${match[0].replace(/[),.;!?\]}»]+$/g, "")}`, start });
  }
  found.sort((a, b) => a.start - b.start);
  return [...new Set(found.map((item) => item.raw))];
}

function canonicalText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Хеш содержимого чека: явный fingerprint, файл или канонический текст/ссылка. */
export function computeReceiptFingerprint(source: KaspiReceiptSource): string | null {
  const explicit = typeof source.fingerprint === "string" ? source.fingerprint.replace(/\s+/g, " ").trim() : "";
  if (explicit) return sha256(`ext:${explicit.slice(0, 160)}`);
  const text = typeof source.text === "string" ? canonicalText(source.text) : "";
  const url = typeof source.url === "string" ? source.url.trim().toLowerCase() : "";
  if (text || url) return sha256(`text:${text}\nurl:${url}`);
  const fileId = typeof source.fileId === "string" ? source.fileId.trim() : "";
  const fileName = typeof source.fileName === "string" ? source.fileName.trim() : "";
  const mime = typeof source.mimeType === "string" ? source.mimeType.trim().toLowerCase() : "";
  if (fileId || fileName || mime) return sha256(`file:${fileId}|${fileName}|${mime}`);
  return null;
}

/** Полный офлайн-разбор чека из текста и/или ссылки. */
export function parseKaspiReceipt(source: KaspiReceiptSource): ParsedKaspiReceipt {
  const textRaw = cleanInputText(source.text);
  const urlRaw = typeof source.url === "string" ? source.url.trim() : "";
  const combined = [textRaw, urlRaw].filter(Boolean).join("\n");
  const normalizedText = combined.replace(/\u00a0/g, " ");

  const urls = extractUrls(combined);
  let suspiciousUrl: string | null = null;
  const officialUrls: string[] = [];
  const officialParsed: URL[] = [];
  for (const candidate of urls) {
    const classified = classifyKaspiUrl(candidate);
    if (classified.suspicious) {
      suspiciousUrl ??= classified.raw;
      continue;
    }
    if (classified.official && classified.url) {
      if (!officialUrls.includes(classified.raw)) {
        officialUrls.push(classified.raw);
        officialParsed.push(classified.url);
      }
    }
  }

  let publicUrl: string | null = null;
  let publicParsed: URL | null = null;
  for (const url of officialParsed) {
    if (url.pathname !== "/" || url.search) {
      publicUrl = url.toString();
      publicParsed = url;
      break;
    }
  }
  if (!publicUrl && officialParsed.length > 0) {
    publicParsed = officialParsed[0];
  }

  let operationId: string | null = null;
  if (publicParsed) operationId = extractUrlOperationId(publicParsed);
  if (!operationId) {
    const fromText = extractTextOperationIds(normalizedText);
    operationId = fromText[0] ?? null;
  }
  // Номер операции может быть в ссылке, даже если это не публичная страница чека.
  if (!operationId) {
    for (const url of officialParsed) {
      operationId = extractUrlOperationId(url);
      if (operationId) break;
    }
  }

  const amountKzt = pickAmount(normalizedText);
  const receiptDate = extractReceiptDate(normalizedText);
  const fingerprint = computeReceiptFingerprint({
    text: textRaw,
    url: urlRaw,
    fileId: source.fileId,
    fileName: source.fileName,
    mimeType: source.mimeType,
    fingerprint: source.fingerprint
  });

  return {
    operationId,
    amountKzt,
    receiptDate,
    urls,
    officialUrls,
    suspiciousUrl,
    publicUrl,
    fingerprint
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function amountVariants(amount: number): string[] {
  const plain = String(amount);
  const groupedSpace = plain.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const groupedComma = plain.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return [plain, groupedSpace, groupedComma];
}

/** Встречается ли сумма на странице (с учётом пробелов/запятых/копеек). */
export function amountAppearsInText(text: string, amount: number): boolean {
  for (const variant of amountVariants(amount)) {
    const body = variant
      .split("")
      .map((ch) => (ch === " " ? "[ \\u00a0\\u202f']?" : escapeRegExp(ch)))
      .join("");
    const re = new RegExp(`(?<!\\d)${body}(?:[.,]0{1,2})?(?!\\d)`);
    if (re.test(text)) return true;
  }
  return false;
}

export interface KaspiPageExpectation {
  operationId: string | null;
  amountKzt: number | null;
}

/**
 * Анализирует загруженную публичную страницу чека и сравнивает с ожидаемыми
 * номером операции и суммой. Возвращает `verified` только при подтверждении
 * номера операции; явное несовпадение — `mismatch`.
 */
export function analyzeKaspiPublicPage(html: string, expected: KaspiPageExpectation): KaspiPageCheckResult {
  const visible = htmlToText(html);
  const upper = visible.toUpperCase();
  const alnum = upper.replace(/[^A-Z0-9]/g, "");
  const op = expected.operationId ? normalizeOperationId(expected.operationId) : null;
  if (!op) return { status: "unverified", detail: "нет номера операции для сверки" };

  const pageOpIds = extractTextOperationIds(visible);
  const negative = /(?:чек\s+не\s+найден|операция\s+не\s+найдена|не\s+найден[ао]?\b|not\s+found|receipt\s+not\s+found|invalid\s+receipt|недействител)/i;
  const opPresent = alnum.includes(op);

  if (opPresent) {
    const expectedAmount = expected.amountKzt;
    if (expectedAmount !== null) {
      const labeled = extractLabeledAmounts(visible);
      const marked = extractCurrencyAmounts(visible);
      const amounts = labeled.length > 0 ? labeled : marked;
      if (amounts.length > 0 && !amounts.includes(expectedAmount) && !amountAppearsInText(visible, expectedAmount)) {
        return { status: "mismatch", detail: "сумма на публичной странице не совпадает" };
      }
    }
    return { status: "verified", detail: "номер операции подтверждён" };
  }

  const differing = pageOpIds.find((id) => id !== op);
  if (differing) return { status: "mismatch", detail: "на публичной странице другой номер операции" };
  if (negative.test(visible)) return { status: "mismatch", detail: "публичная страница сообщает, что чек не найден" };
  return { status: "unverified", detail: "номер операции не найден на публичной странице" };
}

/**
 * Запрашивает публичную страницу Kaspi и сверяет её с ожидаемым чеком.
 * Сетевые ошибки и HTTP-ошибки не банят пользователя: статус `unverified`.
 * Редирект на неофициальный домен и явное несовпадение данных — `mismatch`.
 */
export async function checkKaspiPublicPage(
  url: string,
  expected: KaspiPageExpectation,
  fetchImpl: typeof fetch,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<KaspiPageCheckResult> {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && (opts.timeoutMs ?? 0) > 0
    ? Math.min(30_000, Math.trunc(opts.timeoutMs as number))
    : KASPI_PUBLIC_PAGE_TIMEOUT_MS;
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return { status: "unverified", detail: "некорректная ссылка" };
  }
  for (let hop = 0; hop < 3; hop++) {
    if (current.protocol !== "https:" || !isOfficialKaspiHost(current.hostname)) {
      return { status: "mismatch", detail: "ссылка ведёт на неофициальный домен" };
    }
    let res: Response;
    try {
      const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
      if (opts.signal) signals.push(opts.signal);
      res = await fetchImpl(current.toString(), {
        method: "GET",
        redirect: "manual",
        headers: { accept: "text/html,application/xhtml+xml,application/json;q=0.8", "user-agent": "SWEEP24-ReceiptCheck/1.0" },
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0]
      });
    } catch {
      return { status: "unverified", detail: "публичная страница недоступна" };
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { status: "unverified", detail: `редирект HTTP ${res.status}` };
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return { status: "unverified", detail: "некорректный редирект" };
      }
      if (next.protocol !== "https:" || !isOfficialKaspiHost(next.hostname)) {
        return { status: "mismatch", detail: "редирект на неофициальный домен" };
      }
      current = next;
      continue;
    }
    if (!res.ok) return { status: "unverified", detail: `публичная страница вернула HTTP ${res.status}` };
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > KASPI_PUBLIC_PAGE_MAX_BYTES) {
      return { status: "unverified", detail: "публичная страница слишком большая" };
    }
    let body: string;
    try {
      body = (await res.text()).slice(0, KASPI_PUBLIC_PAGE_MAX_BYTES);
    } catch {
      return { status: "unverified", detail: "не удалось прочитать публичную страницу" };
    }
    return analyzeKaspiPublicPage(body, expected);
  }
  return { status: "unverified", detail: "слишком много редиректов" };
}
