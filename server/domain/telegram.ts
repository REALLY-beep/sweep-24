/**
 * Необязательные уведомления в Telegram. Без токена работает как no-op.
 *
 * В демо-режиме отправка выключена по умолчанию: синтетические лоты не должны
 * уходить в реальные чаты. Для отладки можно явно включить TELEGRAM_ALLOW_DEMO=1 —
 * тогда каждое сообщение получает префикс DEMO и не содержит внешней ссылки.
 */

import { getMeta, type Db } from "../db";
import { TELEGRAM_META as K } from "../../shared/telegram";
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
    secretCipher?: SecretCipher; fetchImpl?: typeof fetch; userId?: string | null } = {}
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
  const body = JSON.stringify({
    chat_id: chat,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });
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

/** Тестовое сообщение из настроек: не содержит данных объявлений и секретов. */
export function formatTestMessage(opts: { demo?: boolean } = {}): string {
  return [
    `${opts.demo ? "<b>DEMO</b> · " : ""}<b>SWEEP (24) · проверка связи</b>`,
    "Канал уведомлений настроен. Это тестовое сообщение отправлено из настроек пульта."
  ].join("\n");
}
