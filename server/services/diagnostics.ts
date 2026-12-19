import fs from "node:fs";
import path from "node:path";
import type { DiagnosticCheckDTO, DiagnosticsDTO } from "../../shared/types";
import type { Db } from "../db";
import { getAccessState, type AccessOptions } from "./capabilities";
import { getNotificationStatus } from "./notifications";
import { getCoverage } from "./queries";

export interface DiagnosticsOptions {
  mode: "demo" | "olx";
  version: string;
  startedAt: number;
  /** Канал сборки (public/personal); по умолчанию из package.json. */
  channel?: AccessOptions["channel"];
  /** Режим доступа (beta/free/pro); по умолчанию beta. */
  accessLevel?: AccessOptions["level"];
  dbPath?: string;
  now?: number;
}

const MIN_FREE_BYTES = 200 * 1024 * 1024;
/** Если обходов ещё нет, сколько ждать первого тика, прежде чем считать это замечанием. */
const FIRST_SWEEP_GRACE_MS = 90_000;
/** Сколько молчания после успешного обхода считаем замечанием (OLX опрашивается каждые 25 с). */
const STALE_SWEEP_MS = 5 * 60_000;

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} с`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} мин`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} ч ${min % 60} мин`;
  return `${Math.floor(hours / 24)} д ${hours % 24} ч`;
}

function formatAgo(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} с назад`;
  if (ms < 3600_000) return `${Math.floor(ms / 60_000)} мин назад`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3600_000)} ч назад`;
  return `${Math.floor(ms / 86_400_000)} д назад`;
}

function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)} МБ`;
}

function formatCheckedAt(ts: number): string {
  // Локальное время в формате ДД.ММ.ГГГГ ЧЧ:ММ:СС без зависимости от локали ICU
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function sqliteQuickCheck(db: Db): { ok: boolean; details: string } {
  try {
    const rows = db.prepare("PRAGMA quick_check").all() as Record<string, unknown>[];
    const values = rows.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean);
    if (values.length === 1 && values[0].toLowerCase() === "ok") return { ok: true, details: "ok" };
    return { ok: false, details: values.slice(0, 3).join("; ") || "неизвестный ответ quick_check" };
  } catch (err) {
    return { ok: false, details: err instanceof Error ? err.message : String(err) };
  }
}

/** Собирает локальную самодиагностику пульта. Никаких запросов к OLX.kz не делает. */
export function getDiagnostics(db: Db, opts: DiagnosticsOptions): DiagnosticsDTO {
  const now = opts.now ?? Date.now();
  const checks: DiagnosticCheckDTO[] = [];
  const version = opts.version || "0.0.0";
  const mode = opts.mode;
  const access = getAccessState({ level: opts.accessLevel, channel: opts.channel, version });

  // 1. Ядро API — раз этот обработчик выполняется, HTTP-ядро отвечает.
  checks.push({
    id: "api",
    title: "Ядро пульта и API",
    status: "ok",
    summary: "API отвечает",
    detail: `Версия ${version} · ${mode === "olx" ? "боевой режим OLX.kz" : "демо-стенд (синтетические данные)"} · работает ${formatDuration(now - opts.startedAt)}`
  });

  // 2. Целостность базы и её наполнение.
  const integrity = sqliteQuickCheck(db);
  let listings = 0;
  let watchlists = 0;
  let watchlistsActive = 0;
  try {
    listings = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number } | undefined)?.n ?? 0);
    const wl = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS active FROM watchlists").get() as
      | { n: number; active: number }
      | undefined;
    watchlists = Number(wl?.n ?? 0);
    watchlistsActive = Number(wl?.active ?? 0);
  } catch (err) {
    if (integrity.ok) {
      integrity.ok = false;
      integrity.details = `не удалось прочитать таблицы: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  let dbSizeBytes: number | null = null;
  if (opts.dbPath && opts.dbPath !== ":memory:") {
    try {
      dbSizeBytes = fs.statSync(opts.dbPath).size;
    } catch {
      dbSizeBytes = null;
    }
  }
  checks.push({
    id: "database",
    title: "База данных SQLite",
    status: integrity.ok ? "ok" : "error",
    summary: integrity.ok ? "Проверка целостности пройдена" : "Обнаружена проблема с базой данных",
    detail: integrity.ok
      ? `Объявлений: ${listings} · поисков: ${watchlists} (активных ${watchlistsActive})${dbSizeBytes != null ? ` · размер файла ${formatMb(dbSizeBytes)}` : " · база в памяти"}`
      : `PRAGMA quick_check: ${integrity.details}. Не продолжайте обходы; сохраните копию файла базы и проверьте журнал.`
  });

  // 3. Папка данных: запись и свободное место.
  if (!opts.dbPath || opts.dbPath === ":memory:") {
    checks.push({
      id: "storage",
      title: "Папка данных",
      status: "info",
      summary: "База в памяти",
      detail: "Файл базы данных не используется, проверка накопителя пропущена."
    });
  } else {
    const dir = path.dirname(opts.dbPath);
    let writable = false;
    let writeError: string | null = null;
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      writable = true;
    } catch (err) {
      writeError = err instanceof Error ? err.message : String(err);
    }
    let freeBytes: number | null = null;
    if (writable) {
      try {
        const st = fs.statfsSync(dir);
        freeBytes = Number(st.bavail) * Number(st.bsize);
      } catch {
        freeBytes = null;
      }
    }
    if (!writable) {
      checks.push({
        id: "storage",
        title: "Папка данных",
        status: "error",
        summary: "Нет доступа на запись",
        detail: `Не удалось подтвердить запись в папку данных${writeError ? `: ${writeError}` : ""}. Проверьте права и свободное место.`
      });
    } else if (freeBytes != null && freeBytes < MIN_FREE_BYTES) {
      checks.push({
        id: "storage",
        title: "Папка данных",
        status: "warn",
        summary: "Мало свободного места на диске",
        detail: `Свободно ${formatMb(freeBytes)}. Для стабильной работы и обновлений рекомендуется не меньше ${formatMb(MIN_FREE_BYTES)}.`
      });
    } else {
      checks.push({
        id: "storage",
        title: "Папка данных",
        status: "ok",
        summary: "Запись доступна",
        detail: freeBytes != null ? `Свободно ${(freeBytes / 1024 / 1024 / 1024).toFixed(1)} ГБ на диске с базой данных.` : "Папка данных доступна для записи."
      });
    }
  }

  // 4. Обход источника: последний результат, блокировки и давность успеха.
  let coverage: ReturnType<typeof getCoverage> | null = null;
  try {
    coverage = getCoverage(db, mode, now);
  } catch (err) {
    checks.push({
      id: "ingest",
      title: "Обход источника",
      status: "error",
      summary: "Не удалось прочитать журнал обходов",
      detail: err instanceof Error ? err.message : String(err)
    });
  }
  if (coverage) {
    const latest = coverage.runs[0];
    const blocked24 = coverage.totals.blocked24h;
    const runs24 = coverage.totals.runs24h;
    const okRate = coverage.totals.okRatePct;
    const statsTail = runs24 > 0 ? ` За 24 ч: обходов ${runs24}${okRate != null ? `, успешных ${okRate}%` : ""}${blocked24 > 0 ? `, блокировок ${blocked24}` : ""}.` : "";
    const lastRunNote = latest?.note ? ` ${latest.note}` : "";
    if (!latest) {
      const withinGrace = now - opts.startedAt < FIRST_SWEEP_GRACE_MS;
      checks.push({
        id: "ingest",
        title: "Обход источника",
        status: withinGrace ? "info" : "warn",
        summary: withinGrace ? "Первый обход ещё выполняется" : "Обходов ещё не было",
        detail: withinGrace
          ? "Пульт только что запустился и ждёт первого ответа источника. Это нормально в первые секунды после старта."
          : "Ни одного обхода в журнале. Проверьте связь с источником и раздел «Покрытие»."
      });
    } else if (latest.status === "blocked") {
      checks.push({
        id: "ingest",
        title: "Обход источника",
        status: "error",
        summary: "Источник временно блокирует запросы (403/429)",
        detail: `Последний обход ${formatAgo(now - latest.startedAt)}.${lastRunNote} Пульт сделает паузу и повторит попытку автоматически — капча не обходится.${statsTail}`
      });
    } else if (latest.status === "error") {
      checks.push({
        id: "ingest",
        title: "Обход источника",
        status: "error",
        summary: "Последний обход завершился ошибкой",
        detail: `Последний обход ${formatAgo(now - latest.startedAt)}.${lastRunNote} Следующая попытка произойдёт автоматически.${statsTail}`
      });
    } else if (coverage.lastSweepAt == null) {
      checks.push({
        id: "ingest",
        title: "Обход источника",
        status: "warn",
        summary: "Успешных обходов пока не было",
        detail: `В журнале есть записи, но ни одна не завершилась успешно.${statsTail}`
      });
    } else if (now - coverage.lastSweepAt > STALE_SWEEP_MS) {
      checks.push({
        id: "ingest",
        title: "Обход источника",
        status: "warn",
        summary: "Давно не было успешных обходов",
        detail: `Последний успешный обход был ${formatAgo(now - coverage.lastSweepAt)}. Последняя запись журнала: ${latest.status}.${lastRunNote}${statsTail}`
      });
    } else {
      checks.push({
        id: "ingest",
        title: "Обход источника",
        status: "ok",
        summary: mode === "olx" ? "Лента OLX.kz опрашивается штатно" : "Демо-поток работает штатно",
        detail: `Последний успешный обход ${formatAgo(now - coverage.lastSweepAt)}.${statsTail}`
      });
    }
  }

  // 5. Telegram — необязательный канал; статус единый с /api/stats и /api/coverage.
  const ns = getNotificationStatus(db, mode, now);
  if (!ns.configured) {
    checks.push({
      id: "telegram",
      title: "Telegram-уведомления",
      status: "info",
      summary: "Не подключён — сигналы только в пульте",
      detail: "Это необязательно: уведомления включаются переменными TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID в .env."
    });
  } else if (!ns.enabled) {
    checks.push({
      id: "telegram",
      title: "Telegram-уведомления",
      status: "info",
      summary: "Настроен, но внешние уведомления выключены",
      detail: `Бот настроен, однако выключатель в настройках уведомлений снят. В очереди: ${ns.pending}. Включите уведомления в разделе «Настройки» пульта.`
    });
  } else {
    const modeNote = ns.mode === "digest" ? "дайджестом" : "сразу";
    const quietNote = ns.quietNow ? "; сейчас действуют тихие часы" : "";
    checks.push({
      id: "telegram",
      title: "Telegram-уведомления",
      status: "ok",
      summary: "Бот подключён",
      detail:
        `Совпадения с активными поисками отправляются ${modeNote}${quietNote}. ` +
        `В очереди: ${ns.pending}, отправлено за 24 ч: ${ns.sent24h}, ошибок за 24 ч: ${ns.failed24h}.`
    });
  }

  // 6. Режим работы — информационная строка, чтобы отчёт не путал демо и боевой запуск.
  checks.push({
    id: "mode",
    title: "Режим источника",
    status: "info",
    summary: mode === "olx" ? "Боевой режим: реальные объявления OLX.kz" : "Демо-стенд: синтетические объявления",
    detail:
      mode === "olx"
        ? "Запросы идут в публичную JSON-ленту OLX.kz; демо-режим включается строкой INGEST_MODE=demo в .env."
        : "К OLX.kz запросы не отправляются. Боевой режим включается в настольном приложении или строкой INGEST_MODE=olx в .env."
  });

  // 7. Режим доступа и сборка — нейтральная информация о канале и открытых возможностях.
  const enabledCapabilities = access.capabilities.filter((c) => c.enabled).length;
  const plannedCapabilities = access.capabilities.filter((c) => c.stage === "planned").length;
  checks.push({
    id: "access",
    title: "Режим доступа и сборка",
    status: "info",
    summary: `${access.label} · ${access.channelLabel}`,
    detail:
      `${access.title}: ${access.description} Версия ${version}, канал ${access.channel}. ` +
      `Включено возможностей: ${enabledCapabilities} из ${access.capabilities.length}` +
      `${plannedCapabilities > 0 ? ` (запланировано: ${plannedCapabilities})` : ""}.`
  });

  const errors = checks.filter((c) => c.status === "error");
  const warnings = checks.filter((c) => c.status === "warn");
  const status: DiagnosticsDTO["status"] = errors.length > 0 ? "error" : warnings.length > 0 ? "warn" : "ok";
  const summary =
    status === "error"
      ? `Есть проблемы: ${errors.length}${warnings.length ? `, замечаний: ${warnings.length}` : ""}. Подробности ниже.`
      : status === "warn"
        ? `Серьёзных ошибок нет, но есть замечания: ${warnings.length}.`
        : "Все основные проверки пройдены.";

  const reportLines = [
    `SWEEP (24) — статус работы`,
    `Проверено: ${formatCheckedAt(now)}`,
    `Версия: ${version}`,
    `Канал сборки: ${access.channel} (${access.channelLabel})`,
    `Доступ: ${access.label} — ${access.title}. ${access.description}`,
    `Режим: ${mode === "olx" ? "OLX.kz (боевой)" : "demo (синтетический стенд)"}`,
    `Итог: ${status === "ok" ? "ВСЁ РАБОТАЕТ" : status === "warn" ? "ЕСТЬ ЗАМЕЧАНИЯ" : "ЕСТЬ ПРОБЛЕМЫ"} — ${summary}`,
    "",
    ...checks.map((c) => {
      const label = c.status === "ok" ? "[OK]" : c.status === "warn" ? "[ЗАМЕЧАНИЕ]" : c.status === "error" ? "[ОШИБКА]" : "[ИНФО]";
      return `${label} ${c.title}: ${c.summary}${c.detail ? `\n    ${c.detail}` : ""}`;
    })
  ];

  return {
    status,
    ok: errors.length === 0,
    checkedAt: now,
    mode,
    version,
    channel: access.channel,
    access,
    uptimeSec: Math.max(0, Math.round((now - opts.startedAt) / 1000)),
    summary,
    checks,
    report: reportLines.join("\n")
  };
}
