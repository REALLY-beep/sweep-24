/**
 * Необязательные уведомления в Telegram. Без токена работает как no-op.
 *
 * В демо-режиме отправка выключена по умолчанию: синтетические лоты не должны
 * уходить в реальные чаты. Для отладки можно явно включить TELEGRAM_ALLOW_DEMO=1 —
 * тогда каждое сообщение получает префикс DEMO и не содержит внешней ссылки.
 */

export type TelegramMode = "demo" | "olx";

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function telegramConfigured(mode: TelegramMode = "olx"): boolean {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return false;
  if (mode === "demo") {
    const allow = (process.env.TELEGRAM_ALLOW_DEMO ?? "").trim().toLowerCase();
    return allow === "1" || allow === "true";
  }
  return true;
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
  return token ? text.split(token).join("***") : text;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function notifyTelegram(html: string, opts: { demo?: boolean } = {}): Promise<boolean> {
  const demo = Boolean(opts.demo);
  if (!telegramConfigured(demo ? "demo" : "olx")) return false;
  const token = process.env.TELEGRAM_BOT_TOKEN as string;
  const chat = process.env.TELEGRAM_CHAT_ID as string;
  const body = JSON.stringify({
    chat_id: chat,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(8000)
      });
      // Всегда дочитываем тело ответа, чтобы не оставлять соединение висеть
      let raw = "";
      try {
        raw = await res.text();
      } catch {
        // тело недоступно — обработаем статус
      }
      if (res.ok) return true;

      let description = "";
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { description?: unknown };
          if (typeof parsed?.description === "string") description = parsed.description.slice(0, 200);
        } catch {
          // не JSON
        }
      }
      // 429 — ограниченное число повторов с учётом Retry-After
      if (res.status === 429 && attempt < 2) {
        const header = res.headers?.get?.("retry-after") ?? null;
        const seconds = header != null ? Number(header) : Number.NaN;
        const waitMs =
          Number.isFinite(seconds) && seconds >= 0 ? Math.min(10_000, Math.round(seconds * 1000)) : 1000 * (attempt + 1);
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      console.warn(
        `[telegram] отправка отклонена: HTTP ${res.status}${description ? ` — ${sanitize(description, token)}` : ""}`
      );
      return false;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn("[telegram] сетевая ошибка:", sanitize(message, token));
      return false;
    }
  }
  return false;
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
