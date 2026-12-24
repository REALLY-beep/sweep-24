/**
 * Боевой адаптер OLX.kz: публичная JSON-лента объявлений категории «Мобильные телефоны».
 *
 * Как это работает:
 *  - запрос к https://www.olx.kz/api/v1/offers/?offset=0&limit=50&category_id=85;
 *  - в ответе 50 «органических» объявлений (по всем городам Казахстана) и несколько
 *    платных промо-вставок; промо отбрасывается по metadata.source.organic;
 *  - лента упорядочена по времени поднятия (last_refresh_time), поэтому опрос раз в 25 секунд
 *    покрывает поток новых объявлений без пропусков;
 *  - берутся только свежие лоты (created_time не старше OLX_MAX_AGE_HOURS, по умолчанию 24 ч):
 *    старые объявления, которые продавец «поднял» в ленте, не считаются новыми;
 *  - объявления без цены (обмен / «договорная» с нулём) пропускаются;
 *  - город сохраняется как в OLX (включая малые населённые пункты вроде Каскелена),
 *    без подмены на Алматы.
 *
 * Адаптер не обходит CAPTCHA и не использует автоматическое решение капчи:
 * при 403/429 он честно пишет статус blocked в журнал обхода, а рантайм делает паузу.
 *
 * В настольном приложении fetchImpl — это Electron net.fetch (сетевое ядро Chromium,
 * как у обычного браузера). В веб-версии/CLI используется системный fetch Node.js.
 * Переменные окружения: INGEST_MODE=olx|demo, OLX_POLL_MS, OLX_MAX_AGE_HOURS,
 * OLX_CATEGORY_ID, OLX_API_URL.
 */

import type { Db } from "../db";
import {
  getComps,
  getListingRow,
  NO_PERSONAL_LISTING_MARKS,
  insertListing,
  nextListingId,
  recordListingPriceChange,
  withTransaction,
  type ListingRow,
  type NewListingInput
} from "../db";
import { matchAndAlert, notifyPriceDrop } from "../domain/alerts";
import { extractAttributes, extractRamFromText, extractStorageFromText, hasDamageText } from "../domain/normalize";
import { cityByName, modelByKey } from "../domain/ontology";
import { norm } from "../domain/text";
import { buildValuation } from "../domain/valuation";
import { applyListingPrice } from "../services/priceHistory";
import { COMPS_RETRO_MS } from "../services/queries";
import { recordSweep } from "./simulator";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const DEFAULT_OLX_API_URL = "https://www.olx.kz/api/v1/offers/";
export const DEFAULT_OLX_CATEGORY_ID = 85;
export const DEFAULT_OLX_LIMIT = 50;
export const DEFAULT_OLX_MAX_AGE_HOURS = 24;
const DEFAULT_TIMEOUT_MS = 15_000;
const REAL_LISTING_RETENTION_MS = 14 * 24 * 3600 * 1000;

export class OlxBlockedError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null = null) {
    super(
      status === 429
        ? "OLX ответил HTTP 429 — превышен лимит запросов"
        : `OLX ответил HTTP ${status} — запрос отклонён (блокировка или лимит)`
    );
    this.name = "OlxBlockedError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class OlxResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OlxResponseError";
  }
}

export interface RawOlxListing {
  externalId: string;
  url: string;
  title: string;
  description: string;
  price: number;
  currency: string;
  city: string;
  district: string | null;
  /** Категория OLX: phones для телефонной ленты, type из объявления для произвольного запроса. */
  category?: string;
  region: string | null;
  sellerName: string;
  sellerNew: boolean;
  hasPhoto: boolean;
  postedAt: number;
  refreshedAt: number | null;
  modelKey: string | null;
  modelName: string | null;
  brand: string | null;
  storageGb: number | null;
  ramGb: number | null;
  condition: "like_new" | "good" | "used" | "damaged";
  isDamaged: boolean;
  priceNegotiable: boolean;
}

export interface OlxFeedBatch {
  offers: RawOlxListing[];
  organicCount: number;
  promotedCount: number;
  hasNextPage?: boolean;
  skipped: { stale: number; noPrice: number; invalid: number; inactive: number; currency: number };
}

/* ────────────────────────── Разбор HTML и сущностей ────────────────────────── */

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  laquo: "«",
  raquo: "»",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  deg: "°",
  times: "×"
};

/** Декодирует HTML-сущности (именованные и числовые), не ломаясь на незнакомых. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code: string) => {
    if (code[0] === "#") {
      const num = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (!Number.isFinite(num) || num <= 0 || num > 0x10ffff) return match;
      try {
        return String.fromCodePoint(num);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Убирает HTML-теги из описания OLX (`<br />`, `<strong>` и т. п.) и схлопывает пробелы. */
export function stripOlxHtml(html: string): string {
  if (!html) return "";
  const withBreaks = html
    .replace(/<\s*br\s*\/?\s*>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6])>/gi, " ");
  const noTags = withBreaks.replace(/<[^>]*>/g, " ");
  return decodeHtmlEntities(noTags).replace(/\s+/g, " ").trim();
}

/* ────────────────────────── Извлечение атрибутов ────────────────────────── */

const GOOD_CONDITION_RE = /(хорош|отличн|идеальн|как нов|без дефект|без скол|без царап|не бит|в норме|состояние нового)/;

/** «128 Гб» → 128; «1 Тб» → 1024; «64 Гб, 256 Гб» → вариант из заголовка (иначе первый); «другое» → null. */
export function parseCapacityGb(label: string | null | undefined, hintText?: string): number | null {
  if (!label) return null;
  const text = label.replace(/\u00a0/g, " ");
  const re = /(\d{1,4})\s*(гб|gb|г|g|тб|tb)(?![a-zа-я0-9])/gi;
  const values: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let value = Number(m[1]);
    if (/^(тб|tb)$/i.test(m[2])) value *= 1024;
    if (Number.isFinite(value) && value > 0 && !values.includes(value)) values.push(value);
  }
  if (values.length === 0) return null;
  if (values.length === 1 || !hintText) return values[0];
  const hint = hintText.replace(/\u00a0/g, " ").toLowerCase();
  for (const v of values) {
    const hasNumber = (n: number) => new RegExp(`(^|\\D)${n}(\\D|$)`).test(hint);
    if (v % 1024 === 0 && hasNumber(v / 1024)) return v;
    if (hasNumber(v)) return v;
  }
  return values[0];
}

// Общая логика извлечения памяти и ОЗУ с нормализатором запросов (server/domain/normalize.ts):
// пары «8gb/128gb», «6гб/128», «8/256» трактуются как ОЗУ/накопитель, «5g» не считается памятью.
export { extractRamFromText, extractStorageFromText };

function tidyBrand(label: string | null | undefined): string | null {
  if (!label) return null;
  const t = label.trim();
  if (!t) return null;
  if (t.length <= 5 && t === t.toUpperCase() && /[A-ZА-Я]/.test(t)) {
    return t[0] + t.slice(1).toLowerCase();
  }
  return t;
}

/* ────────────────────────── Разбор ответа OLX API ────────────────────────── */

interface OlxParamValue {
  label?: unknown;
  value?: unknown;
  currency?: unknown;
  negotiable?: unknown;
  type?: unknown;
}

interface OlxApiOffer {
  id?: unknown;
  url?: unknown;
  title?: unknown;
  description?: unknown;
  created_time?: unknown;
  last_refresh_time?: unknown;
  promotion?: { top_ad?: unknown } | null;
  params?: { key?: unknown; value?: OlxParamValue | null }[] | null;
  user?: { name?: unknown; company_name?: unknown; created?: unknown } | null;
  location?: {
    city?: { name?: unknown } | null;
    region?: { name?: unknown } | null;
    district?: { name?: unknown } | null;
  } | null;
  photos?: unknown[] | null;
  status?: unknown;
  category?: { type?: unknown; id?: unknown } | string | null;
}

interface OlxApiPayload {
  data?: unknown;
  links?: { next?: { href?: unknown } | null } | null;
  metadata?: {
    source?: { organic?: unknown; promoted?: unknown } | null;
  } | null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function findParam(offer: OlxApiOffer, key: string): OlxParamValue | null {
  if (!Array.isArray(offer.params)) return null;
  for (const p of offer.params) {
    if (p && p.key === key && p.value && typeof p.value === "object") return p.value;
  }
  return null;
}

/**
 * Разбирает сумму из подписи цены OLX («250 000 тг.», «250,000 ₸», «120 000 тенге»).
 * Поддерживаются только однозначные целые форматы: подряд идущие цифры либо группы
 * строго по три цифры через пробел или запятую. Дробные и неоднозначные записи отклоняются.
 */
export function parseFormattedPriceLabel(label: string): number | null {
  const text = label.replace(/[\u00a0\u202f]/g, " ").trim();
  const m = text.match(/\d[\d\s.,'’]*/);
  if (!m) return null;
  const raw = m[0].trim().replace(/[’']/g, ",");
  let digits: string;
  if (/^\d+$/.test(raw)) {
    digits = raw;
  } else if (/^\d{1,3}(?:[ ,]\d{3})+$/.test(raw)) {
    digits = raw.replace(/[ ,]/g, "");
  } else {
    return null;
  }
  if (digits.length > 12) return null;
  const amount = Number(digits);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  return amount;
}

function extractPriceParam(offer: OlxApiOffer): { price: number; currency: string | null; negotiable: boolean } | null {
  const p = findParam(offer, "price");
  if (!p) return null;
  let amount: number | null = null;
  if (typeof p.value === "number" && Number.isFinite(p.value)) {
    amount = Math.round(p.value);
  } else if (typeof p.value === "string") {
    const compact = p.value.replace(/[\s\u00a0\u202f]/g, "");
    // В машинном поле value принимаем только целое число или десятичную дробь с точкой;
    // запятая здесь неоднозначна (десятки или тысячи), поэтому её разбирает только парсер подписи.
    if (/^\d+$/.test(compact) || /^\d+\.\d{1,2}$/.test(compact)) {
      const n = Number(compact);
      if (Number.isFinite(n)) amount = Math.round(n);
    }
  }
  if ((amount == null || amount <= 0) && typeof p.label === "string") {
    // Иногда value пустой, а сумма есть только в подписи «29 000 тг.» или «250,000 ₸»
    amount = parseFormattedPriceLabel(p.label);
  }
  if (amount == null || !Number.isSafeInteger(amount) || amount <= 0) return null;
  const rawCurrency = typeof p.currency === "string" ? p.currency.trim().toUpperCase() : "";
  return { price: amount, currency: rawCurrency || null, negotiable: Boolean(p.negotiable) };
}

/** Состояние из параметра OLX + текста объявления. */
export function resolveCondition(
  baseCondition: RawOlxListing["condition"],
  isDamaged: boolean,
  stateLabel: string | null,
  title: string,
  description: string
): RawOlxListing["condition"] {
  if (isDamaged || baseCondition === "damaged") return "damaged";
  const st = (stateLabel ?? "").toLowerCase();
  const saysNew = st.includes("нов") || /\bnew\b/.test(st);
  const saysUsed = st.includes("б/у") || /(^|\s)бу(\s|$)/.test(st) || st.includes("used") || st.includes("подерж");
  if (saysNew) return "like_new";
  if (saysUsed) {
    if (baseCondition === "like_new" || baseCondition === "used") return baseCondition;
    return GOOD_CONDITION_RE.test(norm(`${title} ${description}`)) ? "good" : "used";
  }
  return baseCondition;
}

type SkipReason = "invalid" | "inactive" | "stale" | "no_price" | "currency";

function parseOffer(
  offer: OlxApiOffer | null | undefined,
  now: number,
  maxAgeMs: number | null,
  queryMode = false,
  catalogPhone = false
): { listing?: RawOlxListing; skip?: SkipReason } {
  if (!offer || typeof offer !== "object") return { skip: "invalid" };
  const rawId = typeof offer.id === "number" || typeof offer.id === "string" ? String(offer.id).trim() : "";
  const url = asString(offer.url)?.trim() ?? "";
  const title = (asString(offer.title) ?? "").replace(/\s+/g, " ").trim();
  if (!rawId || !url || !/^https?:\/\//i.test(url) || !title) return { skip: "invalid" };
  const status = typeof offer.status === "string" ? offer.status.trim().toLowerCase() : null;
  if (queryMode) {
    // Произвольный поиск не должен принимать объявление без подтверждённого статуса active.
    if (status !== "active") return { skip: "inactive" };
  } else if (offer.status !== undefined && offer.status !== null && status !== "active") {
    return { skip: "inactive" };
  }
  const createdMs = typeof offer.created_time === "string" ? Date.parse(offer.created_time) : Number.NaN;
  if (!Number.isFinite(createdMs)) return { skip: "invalid" };
  // Произвольный запрос (не телефонная лента) допускает старые объявления:
  // важна релевантность запросу, а не свежесть публикации.
  if (maxAgeMs != null && now - createdMs > maxAgeMs) return { skip: "stale" };

  const priceInfo = extractPriceParam(offer);
  if (!priceInfo) return { skip: "no_price" };
  // В query-режиме валюта должна быть явно указана как KZT; телефонная лента
  // сохраняет прежнюю совместимость и трактует отсутствующую валюту как KZT.
  if (priceInfo.currency === null) {
    if (queryMode) return { skip: "currency" };
  } else if (priceInfo.currency !== "KZT") {
    return { skip: "currency" };
  }
  const currency = priceInfo.currency ?? "KZT";

  const location = offer.location ?? null;
  const cityName = asString(location?.city?.name)?.trim() || asString(location?.region?.name)?.trim() || "Казахстан";
  const districtRaw = asString(location?.district?.name)?.trim() ?? null;
  // Район вида «1» или «45-я аптека» — не район; оставляем только осмысленные названия
  const district = districtRaw && !/^\d+$/.test(districtRaw) && districtRaw.length <= 60 ? districtRaw : null;
  const region = asString(location?.region?.name)?.trim() ?? null;

  const user = offer.user ?? null;
  const sellerName = (asString(user?.company_name)?.trim() || asString(user?.name)?.trim() || "Продавец OLX").slice(0, 80);
  let sellerNew = false;
  if (typeof user?.created === "string") {
    const createdAcc = Date.parse(user.created);
    if (Number.isFinite(createdAcc) && now - createdAcc < 30 * 24 * 3600 * 1000) sellerNew = true;
  }

  const description = stripOlxHtml(asString(offer.description) ?? "").slice(0, 2000);
  const manufacturer = asString(findParam(offer, "mobile_phone_manufacturer")?.label);
  const capacityLabel = asString(findParam(offer, "capacity")?.label);
  const stateLabel = asString(findParam(offer, "state")?.label);

  let modelKey: string | null = null;
  let modelName: string | null = null;
  let storageGb: number | null = null;
  let ramGb: number | null = null;
  let brand: string | null = null;
  let condition: RawOlxListing["condition"];
  let isDamaged = false;
  let category = "phones";

  if (queryMode && !catalogPhone) {
    // Произвольный поиск: не применяем телефонные extractAttributes/модель/память.
    const text = norm(`${title} ${description}`);
    isDamaged = hasDamageText(text);
    let baseCondition: RawOlxListing["condition"] = "good";
    if (isDamaged) baseCondition = "damaged";
    else if (/(как нов|идеальн|новый|запечатан|запакован|не использовал)/.test(text)) baseCondition = "like_new";
    else if (/(б\/у|(^|\s)бу(?=\s|,|\.|$)|пользовал|потертост|царапин|акб \d{2}%|износ)/.test(text)) baseCondition = "used";
    condition = resolveCondition(baseCondition, isDamaged, stateLabel, title, description);
    const rawCategory =
      typeof offer.category === "string" ? offer.category : asString(offer.category?.type) ?? "";
    const cleanCategory = rawCategory.trim().toLowerCase();
    category = /^[a-z0-9_-]{1,40}$/.test(cleanCategory) ? cleanCategory : "other";
  } else {
    const base = extractAttributes(title, description);
    const model = base.modelKey ? modelByKey.get(base.modelKey) ?? null : null;
    modelKey = model?.key ?? null;
    modelName = model?.name ?? null;
    // Память: параметр OLX авторитетнее текста; если в параметре «другое» — ищем в заголовке/описании
    storageGb =
      parseCapacityGb(capacityLabel, title) ??
      extractStorageFromText(title) ??
      extractStorageFromText(description) ??
      base.storageGb;
    ramGb = extractRamFromText(title, storageGb) ?? extractRamFromText(description, storageGb);
    condition = resolveCondition(base.condition, base.isDamaged, stateLabel, title, description);
    brand = model?.brand ?? tidyBrand(manufacturer);
    isDamaged = base.isDamaged;
  }

  const refreshMs = typeof offer.last_refresh_time === "string" ? Date.parse(offer.last_refresh_time) : Number.NaN;

  return {
    listing: {
      externalId: rawId,
      url,
      title,
      description,
      price: priceInfo.price,
      currency,
      city: cityName,
      district,
      category,
      region,
      sellerName,
      sellerNew,
      hasPhoto: Array.isArray(offer.photos) && offer.photos.length > 0,
      postedAt: createdMs,
      refreshedAt: Number.isFinite(refreshMs) ? refreshMs : null,
      modelKey,
      modelName,
      brand,
      storageGb,
      ramGb,
      condition,
      isDamaged,
      priceNegotiable: priceInfo.negotiable
    }
  };
}

/**
 * Разбирает ответ OLX API: оставляет только «органические» объявления (без промо),
 * только свежие, с ценой в тенге. Возвращает также счётчики для журнала.
 */
export function parseOlxApiBatch(
  payload: unknown,
  now: number,
  opts: { maxAgeHours?: number | null; queryMode?: boolean; catalogPhone?: boolean } = {}
): OlxFeedBatch {
  // Валидируем конверт ответа: 200 с JSON-ошибкой или изменившейся схемой не должен
  // выглядеть как успешный пустой обход. Пустой массив data — валидная пустая лента.
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new OlxResponseError("OLX API вернул неожиданный формат ответа: ожидался JSON-объект");
  }
  const root = payload as OlxApiPayload;
  if (!Array.isArray(root.data)) {
    throw new OlxResponseError("OLX API вернул неожиданный формат ответа: поле data отсутствует или не является массивом");
  }
  const data = root.data as (OlxApiOffer | null)[];
  const source = root.metadata && typeof root.metadata === "object" ? root.metadata.source : undefined;
  const toIndexList = (value: unknown): number[] | null => {
    if (!Array.isArray(value)) return null;
    return value.filter((n): n is number => Number.isInteger(n) && n >= 0 && n < data.length);
  };
  // Явно переданный organic (включая пустой массив) авторитетен: промо-вставки не добавляем
  const organicIdx = toIndexList(source?.organic);
  const promotedIdx = toIndexList(source?.promoted);

  let indices: number[];
  if (organicIdx !== null) {
    indices = [...new Set(organicIdx)];
  } else if (promotedIdx && promotedIdx.length > 0) {
    const promo = new Set(promotedIdx);
    indices = data.map((_, i) => i).filter((i) => !promo.has(i));
  } else {
    // Фолбэк, если metadata.source недоступен: отбрасываем top_ad-промо
    indices = data.map((_, i) => (data[i]?.promotion?.top_ad ? -1 : i)).filter((i) => i >= 0);
  }

  const queryMode = opts.queryMode === true;
  const maxAgeMs =
    queryMode || opts.maxAgeHours === null
      ? null
      : Math.max(1, opts.maxAgeHours ?? DEFAULT_OLX_MAX_AGE_HOURS) * 3600 * 1000;
  const skipped: OlxFeedBatch["skipped"] = { stale: 0, noPrice: 0, invalid: 0, inactive: 0, currency: 0 };
  const offers: RawOlxListing[] = [];
  const seen = new Set<string>();

  for (const idx of indices) {
    const parsed = parseOffer(data[idx], now, maxAgeMs, queryMode, opts.catalogPhone);
    if (!parsed.listing) {
      if (parsed.skip === "stale") skipped.stale++;
      else if (parsed.skip === "no_price") skipped.noPrice++;
      else if (parsed.skip === "inactive") skipped.inactive++;
      else if (parsed.skip === "currency") skipped.currency++;
      else skipped.invalid++;
      continue;
    }
    if (seen.has(parsed.listing.externalId)) continue;
    seen.add(parsed.listing.externalId);
    offers.push(parsed.listing);
  }

  return {
    offers,
    organicCount: indices.length,
    promotedCount: Math.max(0, data.length - indices.length),
    hasNextPage: root.links == null ? undefined : Boolean(asString(root.links.next?.href)),
    skipped
  };
}

const MAX_RETRY_AFTER_MS = 2_147_483_647; // максимум задержки setTimeout в Node.js

function parseRetryAfterMs(res: Response): number | null {
  try {
    const header = res.headers?.get?.("retry-after");
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
    }
    const at = Date.parse(header);
    if (Number.isFinite(at) && at > Date.now()) return Math.min(MAX_RETRY_AFTER_MS, at - Date.now());
  } catch {
    // заголовок недоступен
  }
  return null;
}

/* ────────────────────────── Адаптер ────────────────────────── */

export interface OlxAdapterOptions {
  apiUrl?: string;
  categoryId?: number;
  limit?: number;
  maxAgeHours?: number;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export class OlxKzAdapter {
  readonly name = "olx";
  private apiUrl: string;
  private categoryId: number;
  private limit: number;
  private maxAgeHours: number;
  private timeoutMs: number;
  private fetchImpl: FetchLike;

  constructor(opts: OlxAdapterOptions = {}) {
    const env = process.env;
    const envUrl = env.OLX_API_URL?.trim();
    this.apiUrl = opts.apiUrl ?? (envUrl ? envUrl : DEFAULT_OLX_API_URL);
    const envCategory = Number(env.OLX_CATEGORY_ID ?? "");
    this.categoryId = opts.categoryId ?? (Number.isFinite(envCategory) && envCategory > 0 ? envCategory : DEFAULT_OLX_CATEGORY_ID);
    const envLimit = Number(env.OLX_LIMIT ?? "");
    this.limit = Math.min(
      50,
      Math.max(1, Math.round(opts.limit ?? (Number.isFinite(envLimit) && envLimit > 0 ? envLimit : DEFAULT_OLX_LIMIT)))
    );
    const envAge = Number(env.OLX_MAX_AGE_HOURS ?? "");
    this.maxAgeHours = Math.max(
      1,
      opts.maxAgeHours ?? (Number.isFinite(envAge) && envAge > 0 ? envAge : DEFAULT_OLX_MAX_AGE_HOURS)
    );
    this.timeoutMs = Math.max(1000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  get pageSize(): number {
    return this.limit;
  }

  /** Максимальный возраст объявления (часы), которое считается свежим */
  get freshnessHours(): number {
    return this.maxAgeHours;
  }

  buildUrl(offset = 0): string {
    const url = new URL(this.apiUrl);
    url.searchParams.set("offset", String(Math.max(0, Math.floor(offset))));
    url.searchParams.set("limit", String(this.limit));
    url.searchParams.set("category_id", String(this.categoryId));
    if (!url.searchParams.has("sort_by")) url.searchParams.set("sort_by", "created_at:desc");
    return url.toString();
  }

  /** URL произвольного поиска OLX: без category_id, с текстовым query. */
  buildQueryUrl(query: string, offset = 0): string {
    const url = new URL(this.apiUrl);
    url.searchParams.set("offset", String(Math.max(0, Math.floor(offset))));
    url.searchParams.set("limit", String(this.limit));
    // category_id мог прийти в настроенном OLX_API_URL — произвольный поиск идёт без категории.
    url.searchParams.delete("category_id");
    url.searchParams.set("query", query);
    if (!url.searchParams.has("sort_by")) url.searchParams.set("sort_by", "created_at:desc");
    return url.toString();
  }

  async fetchListings(now: number = Date.now(), opts: { signal?: AbortSignal; offset?: number } = {}): Promise<OlxFeedBatch> {
    return this.fetchBatch(this.buildUrl(opts.offset ?? 0), now, opts.signal, { maxAgeHours: this.maxAgeHours });
  }

  /** Поиск OLX по тексту: старые объявления допускаются. */
  async fetchQueryListings(
    query: string,
    now: number = Date.now(),
    opts: { signal?: AbortSignal; offset?: number; catalogPhone?: boolean } = {}
  ): Promise<OlxFeedBatch> {
    const q = query.trim();
    if (!q) throw new Error("Пустой поисковый запрос");
    const url = new URL(this.buildQueryUrl(q, opts.offset ?? 0));
    if (opts.catalogPhone) url.searchParams.set("category_id", String(this.categoryId));
    return this.fetchBatch(url.toString(), now, opts.signal, {
      queryMode: true,
      maxAgeHours: null,
      catalogPhone: opts.catalogPhone
    });
  }

  private async fetchBatch(
    url: string,
    now: number,
    signal: AbortSignal | undefined,
    parseOpts: { maxAgeHours?: number | null; queryMode?: boolean; catalogPhone?: boolean }
  ): Promise<OlxFeedBatch> {
    const controller = new AbortController();
    let timedOut = false;
    // Таймаут и внешняя отмена действуют на весь запрос, включая чтение тела ответа
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const mapError = (err: unknown, reading: boolean): Error => {
      if (signal?.aborted) return err instanceof Error ? err : new Error(String(err));
      if (timedOut) {
        return new Error(
          reading
            ? `OLX не передал ответ полностью за ${Math.round(this.timeoutMs / 1000)} с`
            : `OLX не ответил за ${Math.round(this.timeoutMs / 1000)} с`
        );
      }
      const message = err instanceof Error && err.message ? err.message : String(err);
      return new Error(reading ? `не удалось прочитать ответ OLX API: ${message}` : `сеть недоступна: ${message}`);
    };

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            accept: "application/json",
            "accept-language": "ru-KZ,ru;q=0.9,kk;q=0.8,en;q=0.6"
          },
          signal: controller.signal
        });
      } catch (err) {
        throw mapError(err, false);
      }

      if (res.status === 403 || res.status === 429) {
        await cancelBody(res);
        throw new OlxBlockedError(res.status, parseRetryAfterMs(res));
      }
      if (!res.ok) {
        await cancelBody(res);
        throw new Error(`OLX API ответил HTTP ${res.status}`);
      }

      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        throw mapError(err, true);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error("OLX API вернул не-JSON ответ (возможно, страницу проверки)");
      }
      return parseOlxApiBatch(payload, now, parseOpts);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/** Освобождает тело ненужного ответа, чтобы соединение не висело до таймаута. */
async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel?.();
  } catch {
    // тело уже закрыто или недоступно
  }
}

/* ────────────────────────── Один цикл опроса ────────────────────────── */

export interface OlxPollResult {
  fetched: number;
  inserted: number;
  alerts: number;
  status: "ok" | "blocked" | "error";
  note: string;
  retryAfterMs: number | null;
  insertedIds: string[];
  /** Все запрошенные страницы получены (или лента закончилась раньше). false — частичный обход. */
  complete: boolean;
}

export interface OlxPollOptions {
  now?: number;
  silent?: boolean;
  signal?: AbortSignal;
  /** Максимум страниц ленты за проход. */
  pages?: number;
  /** Во время планового опроса следующая страница нужна только если первая не пересеклась с базой. */
  stopAtKnownOffer?: boolean;
  /** Пауза между страницами ленты, мс (по умолчанию 1200) */
  pageDelayMs?: number;
  /** true — это первичный добор после запуска: замер перехвата помечается backfill и не идёт в статистику */
  backfill?: boolean;
}

/** Валидный last_refresh_time для замера: конечный, положительный и не позже обнаружения. */
export function validRefreshedAt(
  refreshedAt: number | null | undefined,
  detectedAt: number
): number | null {
  if (refreshedAt == null || !Number.isFinite(refreshedAt) || refreshedAt <= 0) return null;
  if (!Number.isFinite(detectedAt) || refreshedAt > detectedAt) return null;
  return refreshedAt;
}

/**
 * Перехват после обновления OLX: detectedAt − refreshedAt.
 * Отсутствующий, невалидный или «будущий» refreshedAt даёт null, а не ложный 0.
 */
export function computeDiscoveryLatencyMs(
  refreshedAt: number | null | undefined,
  detectedAt: number
): number | null {
  const valid = validRefreshedAt(refreshedAt, detectedAt);
  return valid == null ? null : Math.max(0, detectedAt - valid);
}

function abortError(): Error {
  const err = new Error("Опрос остановлен");
  err.name = "AbortError";
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(abortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Generic-лот из произвольного поиска ещё не проходил телефонный конвейер. */
function needsPhoneEnrichment(row: ListingRow): boolean {
  if (row.phone_processed_at != null) return false;
  if (row.discovery_kind === "query" && row.model_key?.startsWith("g:")) return true;
  if (row.model_key != null || row.brand != null || row.storage_gb != null || row.ram_gb != null) return false;
  try {
    return (JSON.parse(row.valuation_json) as { method?: unknown }).method === "none";
  } catch {
    return false;
  }
}

/**
 * Дополняет существующий generic-лот данными телефонного конвейера, сохраняя
 * id, favorite, status, caught_at и все прежние алерты. Новые телефонные поиски
 * получают алерты через matchAndAlert; очередь уведомлений дедуплицируется по лоту.
 */
export function enrichGenericPhoneListing(
  db: Db,
  existing: ListingRow,
  r: RawOlxListing,
  now: number,
  queue: boolean,
  watchlistId?: number
): number {
  return withTransaction(db, () => {
    const current = getListingRow(db, existing.id);
    if (!current || !needsPhoneEnrichment(current)) return 0;
    const oldPrice = current.price;
    // Сохраняем момент первого обнаружения (caught_at) и считаем возраст лота на него,
    // а не на момент обогащения телефонной лентой.
    const latencyMs = Math.max(0, current.caught_at - r.postedAt);
    const comps = r.modelKey ? getComps(db, r.modelKey, current.id, now - COMPS_RETRO_MS, "olx") : [];
    const valuation = buildValuation(
      {
        modelKey: r.modelKey,
        storageGb: r.storageGb,
        price: r.price,
        city: r.city,
        condition: r.condition,
        title: r.title,
        description: r.description,
        hasPhoto: r.hasPhoto,
        sellerNew: r.sellerNew,
        sellerRating: null,
        sellerListings: 0,
        latencyMs
      },
      comps
    );
    db.prepare(
      `UPDATE listings SET
         url = ?, title = ?, description = ?, price = ?, city = ?, district = ?, category = ?,
         model_key = ?, model_name = ?, brand = ?, storage_gb = ?, ram_gb = ?, condition = ?,
         seller_name = ?, seller_new = ?, has_photo = ?, posted_at = ?,
         market_estimate = ?, range_low = ?, range_high = ?, discount_pct = ?, score = ?,
         verdict = ?, confidence = ?, comps = ?, valuation_json = ?, phone_processed_at = ?
       WHERE id = ?`
    ).run(
      r.url, r.title, r.description, r.price, r.city, r.district, r.category ?? "phones",
      r.modelKey, r.modelName, r.brand, r.storageGb, r.ramGb, r.condition,
      r.sellerName, r.sellerNew ? 1 : 0, r.hasPhoto ? 1 : 0, r.postedAt,
      valuation.marketEstimate, valuation.rangeLow, valuation.rangeHigh, valuation.discountPct,
      valuation.score, valuation.verdict, valuation.confidence, valuation.comps,
      JSON.stringify(valuation), now, current.id
    );
    if (r.price !== oldPrice) {
      recordListingPriceChange(db, current.id, oldPrice, r.price, now);
      if (r.price < oldPrice && queue) {
        notifyPriceDrop(
          db,
          {
            id: current.id,
            title: r.title,
            price: r.price,
            city: r.city,
            discountPct: valuation.discountPct,
            verdict: valuation.verdict,
            score: valuation.score,
            url: r.url,
            source: "olx"
          },
          oldPrice,
          now
        );
      }
    }
    const hits = matchAndAlert(
      db,
      {
        id: current.id,
        modelKey: r.modelKey,
        modelName: r.modelName,
        storageGb: r.storageGb,
        price: r.price,
        city: r.city,
        title: r.title,
        description: r.description,
        condition: r.condition
      },
      now,
      { queue, watchlistId }
    );
    return hits.length;
  });
}

const OLX_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const lastOlxPruneAt = new WeakMap<Db, number>();

function pruneOldOlxListings(db: Db, now: number): void {
  // Ретеншн не нужно проверять каждые 25 секунд: тяжёлые DELETE по трём таблицам
  // достаточно выполнять раз в 10 минут. Часы, ушедшие назад, запускают очистку снова.
  const last = lastOlxPruneAt.get(db);
  if (last !== undefined && now >= last && now - last < OLX_PRUNE_INTERVAL_MS) return;
  const cutoff = now - REAL_LISTING_RETENTION_MS;
  db.prepare(
    `DELETE FROM notifications WHERE status = 'pending' AND listing_id IN (SELECT id FROM listings WHERE source = 'olx' AND caught_at < ? AND favorite = 0 AND status = 'new' AND ${NO_PERSONAL_LISTING_MARKS})`
  ).run(cutoff);
  db.prepare(
    `DELETE FROM alerts WHERE listing_id IN (SELECT id FROM listings WHERE source = 'olx' AND caught_at < ? AND favorite = 0 AND status = 'new' AND ${NO_PERSONAL_LISTING_MARKS})`
  ).run(cutoff);
  db.prepare(`DELETE FROM listings WHERE source = 'olx' AND caught_at < ? AND favorite = 0 AND status = 'new' AND ${NO_PERSONAL_LISTING_MARKS}`).run(cutoff);
  lastOlxPruneAt.set(db, now);
}

/**
 * Один цикл опроса OLX.kz: запрос ленты → фильтр промо и старых → дедупликация по external_id →
 * нормализация → оценка → матчинг поисков → запись обхода в crawl_runs.
 */
export async function pollOlxOnce(db: Db, adapter: OlxKzAdapter, opts: OlxPollOptions = {}): Promise<OlxPollResult> {
  const started = Date.now();
  const now = opts.now ?? started;
  const pages = Math.min(3, Math.max(1, Math.floor(opts.pages ?? 1)));
  try {
    const merged: RawOlxListing[] = [];
    // Время получения ответа страницы для каждого лота: в бою это момент после ответа OLX,
    // а при подмене now (тесты/детерминированные вызовы) — переданное now.
    const detectedAtByExternal = new Map<string, number>();
    const discoveryKind = opts.backfill === true ? "backfill" : "category";
    const seen = new Set<string>();
    const seenStmt = db.prepare("SELECT 1 AS x FROM olx_seen_offers WHERE external_id = ? LIMIT 1");
    let organicCount = 0;
    // Страницы обрабатываются независимо: если первая получена, а вторая упала,
    // результаты первой всё равно попадут в базу, а добор повторится на следующем опросе.
    let pagesFetched = 0;
    let pageError: unknown = null;
    let complete = true;
    for (let page = 0; page < pages; page++) {
      if (page > 0) {
        const pageDelay = Math.max(0, opts.pageDelayMs ?? 1200);
        try {
          if (pageDelay > 0) await sleep(pageDelay, opts.signal);
          else if (opts.signal?.aborted) throw abortError();
        } catch (err) {
          complete = false;
          pageError = err;
          break;
        }
      }
      let batch: OlxFeedBatch;
      try {
        batch = await adapter.fetchListings(now, { signal: opts.signal, offset: page * adapter.pageSize });
      } catch (err) {
        complete = false;
        pageError = err;
        break;
      }
      const receivedAt = opts.now != null ? now : Date.now();
      pagesFetched++;
      organicCount += batch.organicCount;
      for (const offer of batch.offers) {
        if (seen.has(offer.externalId)) continue;
        seen.add(offer.externalId);
        detectedAtByExternal.set(offer.externalId, receivedAt);
        merged.push(offer);
      }
      if (!(batch.hasNextPage ?? batch.organicCount >= adapter.pageSize)) break;
      if (opts.stopAtKnownOffer && batch.offers.some(offer => seenStmt.get(offer.externalId))) break;
    }
    if (pagesFetched === 0 && pageError !== null) throw pageError;

    // Старые по времени публикации вставляем первыми: свежие получают больший id и оказываются выше в ленте
    merged.sort((a, b) => a.postedAt - b.postedAt);

    const existsStmt = db.prepare("SELECT * FROM listings WHERE source = 'olx' AND external_id = ? LIMIT 1");
    let inserted = 0;
    let alerts = 0;
    const insertedIds: string[] = [];

    for (const r of merged) {
      const existing = existsStmt.get(r.externalId) as ListingRow | undefined;
      const detectedAt = detectedAtByExternal.get(r.externalId) ?? now;
      if (existing) {
        // Раньше этот лот мог попасть в базу через произвольный поиск как generic:
        // телефонная лента дополняет его атрибутами и оценкой, не создавая дубль.
        if (needsPhoneEnrichment(existing)) {
          alerts += enrichGenericPhoneListing(db, existing, r, detectedAt, !opts.silent);
        } else if (r.price !== existing.price) {
          applyListingPrice(db, existing, r.price, detectedAt, { queue: !opts.silent });
        }
        continue;
      }
      // История переживает ретеншн: старый удалённый лот не воскрешаем как новый.
      if (seenStmt.get(r.externalId)) continue;
      const latencyMs = Math.max(0, detectedAt - r.postedAt);
      const refreshedAt = validRefreshedAt(r.refreshedAt, detectedAt);
      const discoveryLatencyMs = computeDiscoveryLatencyMs(refreshedAt, detectedAt);
      const comps = r.modelKey ? getComps(db, r.modelKey, "", detectedAt - COMPS_RETRO_MS, "olx") : [];
      const valuation = buildValuation(
        {
          modelKey: r.modelKey,
          storageGb: r.storageGb,
          price: r.price,
          city: r.city,
          condition: r.condition,
          title: r.title,
          description: r.description,
          hasPhoto: r.hasPhoto,
          sellerNew: r.sellerNew,
          sellerRating: null,
          sellerListings: 0,
          latencyMs
        },
        comps
      );
      const id = nextListingId(db, "o");
      const listing: NewListingInput = {
        id,
        source: "olx",
        externalId: r.externalId,
        url: r.url,
        title: r.title,
        description: r.description,
        price: r.price,
        city: r.city,
        district: r.district,
        category: r.category ?? "phones",
        modelKey: r.modelKey,
        modelName: r.modelName,
        brand: r.brand,
        storageGb: r.storageGb,
        ramGb: r.ramGb,
        condition: r.condition,
        color: null,
        sellerName: r.sellerName,
        sellerRating: null,
        sellerListings: 0,
        sellerNew: r.sellerNew,
        hasPhoto: r.hasPhoto,
        postedAt: r.postedAt,
        caughtAt: detectedAt,
        latencyMs,
        refreshedAt,
        discoveryLatencyMs,
        discoveryKind,
        isRepost: false,
        phoneProcessedAt: detectedAt,
        valuation
      };
      // Вставка лота, in-app алерты и запись в очередь уведомлений — одной
      // транзакцией. Сетевые запросы остаются снаружи: блокировать базу на
      // время fetch нельзя.
      let hits: number[] = [];
      withTransaction(db, () => {
        insertListing(db, listing);
        hits = matchAndAlert(
          db,
          {
            id,
            modelKey: r.modelKey,
            modelName: r.modelName,
            storageGb: r.storageGb,
            price: r.price,
            city: r.city,
            title: r.title,
            description: r.description,
            condition: r.condition
          },
          detectedAt,
          { queue: !opts.silent }
        );
      });
      inserted++;
      insertedIds.push(id);
      alerts += hits.length;
    }

    pruneOldOlxListings(db, now);

    const blockedErr = pageError instanceof OlxBlockedError ? pageError : null;
    const status: OlxPollResult["status"] = complete ? "ok" : blockedErr ? "blocked" : "error";
    const retryAfterMs = blockedErr ? blockedErr.retryAfterMs : null;
    let note = `OLX.kz: просмотрено ${organicCount}, свежих ${merged.length}, новых ${inserted}`;
    if (!complete && pageError !== null) {
      note += ` (частичный обход: ${describeOlxError(pageError)})`;
    }
    recordSweep(db, {
      city: null,
      startedAt: started,
      durationMs: Date.now() - started,
      fetched: organicCount,
      inserted,
      status,
      note,
      source: "olx"
    });
    return { fetched: organicCount, inserted, alerts, status, note, retryAfterMs, insertedIds, complete };
  } catch (err) {
    if (opts.signal?.aborted) {
      return {
        fetched: 0,
        inserted: 0,
        alerts: 0,
        status: "error",
        note: "опрос остановлен",
        retryAfterMs: null,
        insertedIds: [],
        complete: false
      };
    }
    const blocked = err instanceof OlxBlockedError;
    const retryAfterMs = blocked ? err.retryAfterMs : null;
    const note = blocked
      ? `${err.message}. Пауза перед следующей попыткой — без обхода капчи.`
      : `Ошибка адаптера OLX: ${(err as Error).message}`;
    try {
      recordSweep(db, {
        city: null,
        startedAt: started,
        durationMs: Date.now() - started,
        fetched: 0,
        inserted: 0,
        status: blocked ? "blocked" : "error",
        note,
        source: "olx"
      });
    } catch {
      // база может быть уже закрыта при остановке
    }
    return {
      fetched: 0,
      inserted: 0,
      alerts: 0,
      status: blocked ? "blocked" : "error",
      note,
      retryAfterMs,
      insertedIds: [],
      complete: false
    };
  }
}

function describeOlxError(err: unknown): string {
  if (err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError") return "опрос остановлен";
  return err instanceof Error && err.message ? err.message : String(err);
}

/** Проверка, что город из объявления есть в онтологии */
export function knownCity(name: string): boolean {
  return cityByName.has(name);
}
