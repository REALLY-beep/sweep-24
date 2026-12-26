/**
 * Необязательные уведомления в Telegram. Без токена работает как no-op.
 *
 * В демо-режиме отправка выключена по умолчанию: синтетические лоты не должны
 * уходить в реальные чаты. Для отладки можно явно включить TELEGRAM_ALLOW_DEMO=1 —
 * тогда каждое сообщение получает префикс DEMO и не содержит внешней ссылки.
 */

import { getMeta, type Db } from "../db";
import { TELEGRAM_META as K } from "../../shared/telegram";
import {
  LISTING_REPORT_REASONS,
  LISTING_REPORT_REASON_LABELS,
  isListingReportReason,
  type ListingReportDTO,
  type ListingReportReason
} from "../../shared/reports";
import { getUserProfile, resolveUserId } from "../services/profiles";
import { getTelegramToken, telegramProvider, type SecretCipher } from "../services/telegramConnection";

export type TelegramMode = "demo" | "olx";

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface TelegramTarget { token: string; chatId: string }

function allowed(mode: TelegramMode) {
  return mode !== "demo" || /^(1|true)$/i.test(process.env.TELEGRAM_ALLOW_DEMO?.trim() ?? "");
}

export function resolveTelegramTarget(
  db: Db | undefined,
  mode: TelegramMode,
  secretCipher?: SecretCipher,
  userId?: string | number | null
): TelegramTarget | null {
  if (!allowed(mode)) return null;
  const provider = telegramProvider(db);
  const scope = db ? resolveUserId(db, userId) : "default";
  if (provider === "legacy") {
    // Переменные окружения задают один общий чат — это профиль владельца.
    return scope === "default"
      ? { token: process.env.TELEGRAM_BOT_TOKEN!, chatId: process.env.TELEGRAM_CHAT_ID! }
      : null;
  }
  if (!db || provider !== "personal") return null;
  const token = getTelegramToken(db, secretCipher);
  if (!token) return null;
  if (scope === "default") {
    // Владелец бота получает уведомления в привязанный чат из настроек.
    const chatId = getMeta(db, K.chat);
    return chatId && chatId === getMeta(db, K.owner) ? { token, chatId } : null;
  }
  // Остальные пользователи — только после первого контакта с ботом (профиль создан).
  const profile = getUserProfile(db, scope);
  return profile?.chatId ? { token, chatId: profile.chatId } : null;
}

export function telegramConfigured(mode: TelegramMode = "olx", db?: Db, secretCipher?: SecretCipher): boolean {
  return !!resolveTelegramTarget(db, mode, secretCipher);
}

/** Безопасный канонический URL для ссылки в Telegram: только https и только домены olx.kz. */
export function safeTelegramUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (host !== "olx.kz" && !host.endsWith(".olx.kz")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
}

export interface TelegramInlineKeyboard {
  inline_keyboard: TelegramInlineButton[][];
}

/** Лимит Telegram на callback_data — 64 байта; учитываем самый длинный префикс жалобы. */
export const REPORT_CALLBACK_MAX_BYTES = 64;
const LONGEST_REPORT_REASON = LISTING_REPORT_REASONS.reduce((a, b) =>
  Buffer.byteLength(b, "utf8") > Buffer.byteLength(a, "utf8") ? b : a
);
const MAX_REPORT_LISTING_ID_BYTES =
  REPORT_CALLBACK_MAX_BYTES - Buffer.byteLength(`rptc:${LONGEST_REPORT_REASON}:`, "utf8");

function fitsReportListingId(listingId: string): boolean {
  return listingId.length > 0 && Buffer.byteLength(listingId, "utf8") <= MAX_REPORT_LISTING_ID_BYTES;
}

function callbackFits(data: string): boolean {
  return Buffer.byteLength(data, "utf8") <= REPORT_CALLBACK_MAX_BYTES;
}

/** callback_data кнопки «Пожаловаться» в уведомлении: rpt:<listingId>. */
export function listingReportMenuCallback(listingId: string): string | null {
  const id = typeof listingId === "string" ? listingId.trim() : "";
  if (!fitsReportListingId(id)) return null;
  const data = `rpt:${id}`;
  return callbackFits(data) ? data : null;
}

/** callback_data выбора причины: rpt:<reason>:<listingId>. */
export function listingReportSubmitCallback(listingId: string, reason: ListingReportReason): string | null {
  const id = typeof listingId === "string" ? listingId.trim() : "";
  if (!isListingReportReason(reason) || !fitsReportListingId(id)) return null;
  const data = `rpt:${reason}:${id}`;
  return callbackFits(data) ? data : null;
}

/** callback_data шага комментария: rptc:<reason>:<listingId>. */
export function listingReportCommentCallback(listingId: string, reason: ListingReportReason): string | null {
  const id = typeof listingId === "string" ? listingId.trim() : "";
  if (!isListingReportReason(reason) || !fitsReportListingId(id)) return null;
  const data = `rptc:${reason}:${id}`;
  return callbackFits(data) ? data : null;
}

export type ParsedListingReportCallback =
  | { kind: "menu"; listingId: string }
  | { kind: "submit"; listingId: string; reason: string }
  | { kind: "comment"; listingId: string; reason: string };

/**
 * Разбирает callback жалобы. Причина не валидируется здесь: некорректная причина
 * уходит в сервис и обрабатывается как обычная ошибка 400.
 */
export function parseListingReportCallback(data: string): ParsedListingReportCallback | null {
  if (typeof data !== "string") return null;
  const comment = data.startsWith("rptc:");
  const menu = !comment && data.startsWith("rpt:");
  if (!comment && !menu) return null;
  const rest = data.slice(comment ? "rptc:".length : "rpt:".length);
  if (!rest) return null;
  const sep = rest.indexOf(":");
  if (sep === -1) {
    return comment ? null : { kind: "menu", listingId: rest };
  }
  const reason = rest.slice(0, sep);
  const listingId = rest.slice(sep + 1);
  if (!reason || !listingId) return null;
  return comment
    ? { kind: "comment", listingId, reason }
    : { kind: "submit", listingId, reason };
}

/** Inline-клавиатура уведомления о лоте: кнопка «Пожаловаться». */
export function buildListingReportNotificationMarkup(listingId: string): TelegramInlineKeyboard | null {
  const callback_data = listingReportMenuCallback(listingId);
  if (!callback_data) return null;
  return { inline_keyboard: [[{ text: "🚩 Пожаловаться", callback_data }]] };
}

function sanitize(text: string, token: string): string {
  return text.split(token).join("***").split(encodeURIComponent(token)).join("***")
    .replace(/(?:start=|\/start\s+)[\w-]+|[\w-]{43,}/gi, "***").slice(0, 200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface TelegramSendResult {
  ok: boolean;
  /** Имеет ли смысл повторять отправку позже. */
  retryable: boolean;
  status: number | null;
  error: string | null;
  retryAfterMs: number | null;
}

/**
 * Одна отправка в Telegram с классификацией ошибки. Диспетчер уведомлений
 * вызывает её с maxAttempts=1 и сам планирует повторы; notifyTelegram
 * сохраняет прежнее поведение с тремя попытками на 429.
 */
export async function sendTelegramMessage(
  html: string,
  opts: { demo?: boolean; maxAttempts?: number; signal?: AbortSignal; db?: Db; target?: TelegramTarget | null;
    secretCipher?: SecretCipher; fetchImpl?: typeof fetch; userId?: string | null; replyMarkup?: unknown } = {}
): Promise<TelegramSendResult> {
  const demo = Boolean(opts.demo);
  const mode = demo ? "demo" : "olx";
  const target = opts.target === undefined
    ? resolveTelegramTarget(opts.db, mode, opts.secretCipher, opts.userId)
    : opts.target;
  if (!target || !allowed(mode)) {
    return { ok: false, retryable: false, status: null, error: "Telegram не настроен", retryAfterMs: null };
  }
  const { token, chatId: chat } = target;
  const payload: Record<string, unknown> = {
    chat_id: chat,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };
  if (opts.replyMarkup !== undefined && opts.replyMarkup !== null) payload.reply_markup = opts.replyMarkup;
  const body = JSON.stringify(payload);
  const maxAttempts = Math.max(1, Math.min(3, Math.floor(opts.maxAttempts ?? 3)));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const onAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer);
        return { ok: false, retryable: true, status: null, error: "отправка отменена", retryAfterMs: null };
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const res = await (opts.fetchImpl ?? fetch)(`https://api.telegram.org/bot${token}/sendMessage`, {
        redirect: "error",
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: controller.signal
      });
      // Всегда дочитываем тело ответа, чтобы не оставлять соединение висеть
      let raw = "";
      try {
        raw = await res.text();
      } catch {
        // тело недоступно — обработаем статус
      }
      if (res.ok) return { ok: true, retryable: false, status: res.status, error: null, retryAfterMs: null };

      let description = "";
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { description?: unknown };
          if (typeof parsed?.description === "string") description = sanitize(parsed.description, token);
        } catch {
          // не JSON
        }
      }
      const header = res.headers?.get?.("retry-after") ?? null;
      const seconds = header != null ? Number(header) : Number.NaN;
      const retryAfterMs =
        Number.isFinite(seconds) && seconds >= 0 ? Math.min(15 * 60_000, Math.round(seconds * 1000)) : null;
      const retryable = res.status === 429 || res.status >= 500;
      // 429 — ограниченное число повторов с учётом Retry-After
      if (res.status === 429 && attempt < maxAttempts - 1) {
        const waitMs = retryAfterMs != null ? Math.min(10_000, retryAfterMs) : 1000 * (attempt + 1);
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      const error = description || `HTTP ${res.status}`;
      console.warn(`[telegram] отправка отклонена: HTTP ${res.status}${description ? ` — ${sanitize(description, token)}` : ""}`);
      return { ok: false, retryable, status: res.status, error: sanitize(error, token), retryAfterMs };
    } catch {
      const message = "ошибка соединения с Telegram";
      const aborted = controller.signal.aborted && !opts.signal?.aborted;
      console.warn("[telegram] сетевая ошибка:", sanitize(message, token));
      return {
        ok: false,
        retryable: true,
        status: null,
        error: sanitize(aborted ? "истёк таймаут отправки" : message, token),
        retryAfterMs: null
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
  return { ok: false, retryable: true, status: null, error: "не удалось отправить сообщение", retryAfterMs: null };
}

export async function notifyTelegram(html: string, opts: Parameters<typeof sendTelegramMessage>[1] = {}): Promise<boolean> {
  const result = await sendTelegramMessage(html, { ...opts, maxAttempts: 3 });
  return result.ok;
}

export function formatAlertMessage(
  l: {
    title: string;
    price: number;
    city: string;
    discountPct: number | null;
    verdict: string;
    url: string;
    score: number | null;
  },
  opts: { demo?: boolean } = {}
): string {
  const price = Math.round(l.price).toLocaleString("ru-RU").replace(/\u00a0/g, " ");
  const headline = l.verdict === "suspicious" ? "⚠ ПРОВЕРЬ" : "● ПЕРЕХВАТ";
  const lines = [
    `${opts.demo ? "<b>DEMO</b> · " : ""}<b>${headline}</b> · ${esc(l.city)}`,
    `<b>${esc(l.title)}</b>`
  ];
  if (l.discountPct != null) {
    const sign = l.discountPct > 0 ? "+" : "";
    lines.push(`Цена: <b>${price} ₸</b> · ${sign}${l.discountPct.toFixed(1)}% к рынку`);
  } else {
    lines.push(`Цена: <b>${price} ₸</b> · без рыночной оценки`);
  }
  if (l.score != null) lines.push(`Скор: ${l.score}/100`);
  if (!opts.demo) {
    const url = safeTelegramUrl(l.url);
    if (url) lines.push(`<a href="${esc(url)}">Открыть объявление</a>`);
  }
  return lines.join("\n");
}

/** Компактная строка для дайджеста: до 10 сигналов в одном сообщении. */
export function formatDigestLine(
  l: {
    title: string;
    price: number;
    city: string;
    discountPct: number | null;
    verdict: string;
    url: string;
  },
  opts: { demo?: boolean } = {}
): string {
  const price = Math.round(l.price).toLocaleString("ru-RU").replace(/\u00a0/g, " ");
  const parts: string[] = [];
  if (l.verdict === "suspicious") parts.push("⚠");
  parts.push(`<b>${esc(l.title)}</b>`, `${price} ₸`, esc(l.city));
  if (l.discountPct != null) {
    const sign = l.discountPct > 0 ? "+" : "";
    parts.push(`${sign}${l.discountPct.toFixed(1)}%`);
  }
  let line = parts.join(" · ");
  if (!opts.demo) {
    const url = safeTelegramUrl(l.url);
    if (url) line += ` · <a href="${esc(url)}">открыть</a>`;
  }
  return line;
}

function formatTengeTelegram(price: number): string {
  return Math.round(price).toLocaleString("ru-RU").replace(/\u00a0/g, " ");
}

/** Сообщение о снижении цены: было → стало, разница и процент снижения. */
export function formatPriceDropMessage(
  l: {
    title: string;
    oldPrice: number;
    price: number;
    city: string;
    discountPct: number | null;
    verdict: string;
    url: string;
    score: number | null;
  },
  opts: { demo?: boolean } = {}
): string {
  const oldPrice = formatTengeTelegram(l.oldPrice);
  const price = formatTengeTelegram(l.price);
  const diff = Math.max(0, l.oldPrice - l.price);
  const dropPct = l.oldPrice > 0 ? (diff / l.oldPrice) * 100 : 0;
  const lines = [
    `${opts.demo ? "<b>DEMO</b> · " : ""}<b>▼ ЦЕНА СНИЖЕНА</b> · ${esc(l.city)}`,
    `<b>${esc(l.title)}</b>`,
    `<s>${oldPrice} ₸</s> → <b>${price} ₸</b> · −${formatTengeTelegram(diff)} ₸ (−${dropPct.toFixed(1)}%)`
  ];
  if (l.discountPct != null) {
    const sign = l.discountPct > 0 ? "+" : "";
    lines.push(`К рынку: ${sign}${l.discountPct.toFixed(1)}%`);
  } else {
    lines.push("К рынку: без оценки");
  }
  if (l.score != null) lines.push(`Скор: ${l.score}/100`);
  if (!opts.demo) {
    const url = safeTelegramUrl(l.url);
    if (url) lines.push(`<a href="${esc(url)}">Открыть объявление</a>`);
  }
  return lines.join("\n");
}

/** Компактная строка о снижении цены для дайджеста. */
export function formatPriceDropDigestLine(
  l: {
    title: string;
    oldPrice: number;
    price: number;
    city: string;
    discountPct: number | null;
    verdict: string;
    url: string;
  },
  opts: { demo?: boolean } = {}
): string {
  const parts: string[] = [];
  if (l.verdict === "suspicious") parts.push("⚠");
  parts.push(
    "▼",
    `<b>${esc(l.title)}</b>`,
    `<s>${formatTengeTelegram(l.oldPrice)}</s> → ${formatTengeTelegram(l.price)} ₸`,
    esc(l.city)
  );
  if (l.discountPct != null) {
    const sign = l.discountPct > 0 ? "+" : "";
    parts.push(`к рынку ${sign}${l.discountPct.toFixed(1)}%`);
  }
  let line = parts.join(" · ");
  if (!opts.demo) {
    const url = safeTelegramUrl(l.url);
    if (url) line += ` · <a href="${esc(url)}">открыть</a>`;
  }
  return line;
}

/** Текст уведомления владельцу о жалобе: лот, причина, комментарий и автор. */
export function formatListingReportOwnerMessage(
  report: ListingReportDTO,
  opts: { created?: boolean } = {}
): string {
  const lines: string[] = [
    opts.created === false
      ? "🚩 <b>Жалоба обновлена</b>"
      : "🚩 <b>Новая жалоба на объявление</b>"
  ];
  const listing = report.listing;
  if (listing) {
    const price = formatTengeTelegram(listing.price);
    const location = listing.city ? ` · ${esc(listing.city)}` : "";
    lines.push(`Лот: <b>${esc(listing.title)}</b> · ${price} ₸${location}`);
    lines.push(`ID лота: ${esc(listing.id)}`);
  } else {
    lines.push(`Лот: ${esc(report.listingId)} (не найден в каталоге)`);
  }
  lines.push(`Причина: ${esc(LISTING_REPORT_REASON_LABELS[report.reason])}`);
  lines.push(`Комментарий: ${report.comment ? esc(report.comment) : "—"}`);
  const name = report.username ? `@${report.username}` : report.firstName ?? "";
  const identity = report.telegramUserId
    ? `ID ${report.telegramUserId}`
    : `профиль ${report.userId}`;
  lines.push(`Автор: ${esc(name ? `${name} (${identity})` : identity)}`);
  lines.push(`Жалоба #${report.id}`);
  return lines.join("\n");
}

function normalizeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function adminUrlFromMeta(db: Db): string | null {
  const base = getMeta(db, K.mini);
  if (!base || !base.startsWith("https://")) return null;
  try {
    return new URL("/admin?tab=reports", base).toString();
  } catch {
    return null;
  }
}

/** Кнопки уведомления владельцу: открыть объявление (olx.kz) и жалобы в админке. */
export function buildListingReportOwnerMarkup(
  report: Pick<ListingReportDTO, "listing">,
  opts: { adminUrl?: string | null; listingUrl?: string | null } = {}
): TelegramInlineKeyboard | null {
  const rows: TelegramInlineButton[][] = [];
  const listingUrl = opts.listingUrl !== undefined
    ? safeTelegramUrl(opts.listingUrl ?? "")
    : safeTelegramUrl(report.listing?.url ?? "");
  if (listingUrl) rows.push([{ text: "🔗 Открыть объявление", url: listingUrl }]);
  const adminUrl = normalizeHttpsUrl(opts.adminUrl);
  if (adminUrl) rows.push([{ text: "🛠 Жалобы в админке", web_app: { url: adminUrl } }]);
  return rows.length ? { inline_keyboard: rows } : null;
}

export interface OwnerListingReportNotificationOptions {
  created?: boolean;
  secretCipher?: SecretCipher;
  fetchImpl?: typeof fetch;
  target?: TelegramTarget | null;
  maxAttempts?: number;
  signal?: AbortSignal;
  adminUrl?: string | null;
  listingUrl?: string | null;
}

/**
 * Уведомляет владельца (@any_desing) о новой или обновлённой жалобе.
 * Не зависит от тарифа владельца; без настроенного Telegram — безопасный no-op.
 * Точка подключения для HTTP-роута после успешного createOrUpdateListingReport.
 */
export async function notifyOwnerListingReport(
  db: Db,
  report: ListingReportDTO,
  opts: OwnerListingReportNotificationOptions = {}
): Promise<TelegramSendResult> {
  const adminUrl = opts.adminUrl !== undefined ? opts.adminUrl : adminUrlFromMeta(db);
  const listingUrl = opts.listingUrl !== undefined
    ? opts.listingUrl
    : report.listing?.url ?? null;
  const text = formatListingReportOwnerMessage(report, { created: opts.created });
  const replyMarkup = buildListingReportOwnerMarkup(report, { adminUrl, listingUrl });
  const target = opts.target === undefined
    ? resolveTelegramTarget(db, "olx", opts.secretCipher, undefined)
    : opts.target;
  return sendTelegramMessage(text, {
    db,
    demo: false,
    target,
    secretCipher: opts.secretCipher,
    fetchImpl: opts.fetchImpl,
    replyMarkup: replyMarkup ?? undefined,
    maxAttempts: opts.maxAttempts ?? 1,
    signal: opts.signal
  });
}

/** Тестовое сообщение из настроек: не содержит данных объявлений и секретов. */
export function formatTestMessage(opts: { demo?: boolean } = {}): string {
  return [
    `${opts.demo ? "<b>DEMO</b> · " : ""}<b>SWEEP (24) · проверка связи</b>`,
    "Канал уведомлений настроен. Это тестовое сообщение отправлено из настроек пульта."
  ].join("\n");
}
