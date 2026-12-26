/**
 * SWEEP (24) — нейтральная модель возможностей пульта.
 *
 * Режим доступа (AccessLevel) описывает состав сборки:
 *   beta — публичный релиз (ключ сохранён для совместимости; в интерфейсе — «РЕЛИЗ»);
 *   FREE — базовый набор локальных возможностей;
 *   PRO  — расширенный набор (реализованные + будущие расширенные режимы).
 *
 * Это только контракт состава сборки и политика возможностей. Фактические
 * ограничения тарифа (бесплатный/платный), оплату, синхронизацию и лимит
 * активных поисков задаёт подписка — см. shared/subscription.ts.
 */

export type AccessLevel = "beta" | "free" | "pro";

export type CapabilityStage = "implemented" | "planned";

export type CapabilityId =
  | "core.live-monitor"
  | "core.demo-monitor"
  | "core.valuation"
  | "core.risk-flags"
  | "core.searches"
  | "core.alerts"
  | "core.telegram"
  | "core.coverage"
  | "core.diagnostics"
  | "desktop.window"
  | "desktop.update"
  | "desktop.background"
  | "cloud.monitoring"
  | "cloud.sync"
  | "bot.official"
  | "bot.personal"
  | "mini-app";

export interface CapabilityDefinition {
  id: CapabilityId;
  title: string;
  description: string;
  stage: CapabilityStage;
}

export interface CapabilityDTO {
  id: CapabilityId;
  title: string;
  description: string;
  stage: CapabilityStage;
  /** Включена ли возможность в текущем режиме доступа (запланированные всегда false). */
  enabled: boolean;
}

export interface AccessStateDTO {
  level: AccessLevel;
  /** Короткая метка для интерфейса: РЕЛИЗ / FREE / PRO. */
  label: string;
  title: string;
  description: string;
  beta: boolean;
  channel: string;
  channelLabel: string;
  version: string;
  capabilities: CapabilityDTO[];
}

export const ACCESS_LEVELS: readonly AccessLevel[] = ["beta", "free", "pro"];

export const ACCESS_LEVEL_META: Record<
  AccessLevel,
  { label: string; title: string; description: string }
> = {
  beta: {
    label: "РЕЛИЗ",
    title: "Релиз 1.0",
    description:
      "Публичный релиз 1.0: бесплатный тариф с одним активным поиском и платная подписка SWEEP (24) с безлимитом поисков, синхронизацией, Telegram-уведомлениями, дайджестом и fast-режимом."
  },
  free: {
    label: "FREE",
    title: "Базовый доступ",
    description: "Основные локальные возможности пульта открыты."
  },
  pro: {
    label: "PRO",
    title: "Расширенный доступ",
    description: "Все реализованные возможности и будущие расширенные режимы."
  }
};

export const CAPABILITIES: readonly CapabilityDefinition[] = [
  {
    id: "core.live-monitor",
    title: "Мониторинг OLX.kz",
    description: "Опрос публичной ленты OLX.kz и оценка свежих объявлений.",
    stage: "implemented"
  },
  {
    id: "core.demo-monitor",
    title: "Демо-стенд",
    description: "Синтетический поток для знакомства с пультом без обращений к OLX.kz.",
    stage: "implemented"
  },
  {
    id: "core.valuation",
    title: "Оценка рынка",
    description: "Рыночная оценка лота, диапазон, скидка и скор.",
    stage: "implemented"
  },
  {
    id: "core.risk-flags",
    title: "Риск-флаги",
    description: "Проверка приманок и подозрительных объявлений.",
    stage: "implemented"
  },
  {
    id: "core.searches",
    title: "Сохранённые поиски",
    description: "Поиски на естественном языке и сопоставление с лентой.",
    stage: "implemented"
  },
  {
    id: "core.alerts",
    title: "Журнал сигналов",
    description: "Совпадения с активными поисками в ленте и журнале.",
    stage: "implemented"
  },
  {
    id: "core.telegram",
    title: "Telegram-уведомления",
    description: "Очередь совпадений, тихие часы, дайджест и повторы при настроенном боте.",
    stage: "implemented"
  },
  {
    id: "core.coverage",
    title: "Покрытие и журнал обходов",
    description: "Статистика по городам и журнал обходов источника.",
    stage: "implemented"
  },
  {
    id: "core.diagnostics",
    title: "Самодиагностика",
    description: "Локальные проверки ядра, базы данных и накопителя.",
    stage: "implemented"
  },
  {
    id: "desktop.window",
    title: "Настольное приложение",
    description: "Окно пульта и локальное ядро для Windows.",
    stage: "implemented"
  },
  {
    id: "desktop.update",
    title: "Мягкое автообновление",
    description: "Проверка, загрузка и установка обновлений с откатом.",
    stage: "implemented"
  },
  {
    id: "desktop.background",
    title: "Фоновая работа и трей",
    description: "Работа пульта после закрытия окна, трей и автозапуск.",
    stage: "implemented"
  },
  {
    id: "cloud.monitoring",
    title: "Облачный мониторинг",
    description: "Мониторинг при выключенном компьютере.",
    stage: "planned"
  },
  {
    id: "cloud.sync",
    title: "Синхронизация",
    description: "Облачные поиски, история и синхронизация между устройствами.",
    stage: "planned"
  },
  {
    id: "bot.official",
    title: "Официальный бот",
    description: "Уведомления от официального бота проекта.",
    stage: "planned"
  },
  {
    id: "bot.personal",
    title: "Персональный Telegram-бот",
    description: "Привязка личного чата, команды и перенос данных.",
    stage: "implemented"
  },
  {
    id: "mini-app",
    title: "Мини-приложение",
    description: "Полноценный интерфейс в Mini App.",
    stage: "implemented"
  }
];

export const IMPLEMENTED_CAPABILITY_IDS: readonly CapabilityId[] = CAPABILITIES.filter(
  (c) => c.stage === "implemented"
).map((c) => c.id);

export const PLANNED_CAPABILITY_IDS: readonly CapabilityId[] = CAPABILITIES.filter(
  (c) => c.stage === "planned"
).map((c) => c.id);

/**
 * Какие идентификаторы разрешает режим доступа. Сейчас все реализованные
 * возможности входят в базовый набор (beta и FREE), а PRO дополнительно
 * разрешает будущие расширенные возможности — они начнут работать только
 * после реализации (stage: "implemented"). Тарифные ограничения (лимит
 * поисков, синхронизация, Telegram, fast-режим) проверяет слой подписки.
 */
export const LEVEL_CAPABILITIES: Record<AccessLevel, readonly CapabilityId[]> = {
  beta: IMPLEMENTED_CAPABILITY_IDS,
  free: IMPLEMENTED_CAPABILITY_IDS,
  pro: [...IMPLEMENTED_CAPABILITY_IDS, ...PLANNED_CAPABILITY_IDS]
};

export function parseAccessLevel(raw: unknown): AccessLevel | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return value === "beta" || value === "free" || value === "pro" ? value : null;
}

export function buildChannelLabel(channel: string): string {
  const value = channel.trim().toLowerCase();
  if (value === "public") return "ПУБЛИЧНАЯ СБОРКА";
  if (value === "personal") return "ЛИЧНАЯ СБОРКА";
  return `СБОРКА ${channel.trim().toUpperCase() || "PUBLIC"}`;
}

export function buildAccessState(opts: {
  level: AccessLevel;
  channel: string;
  version: string;
}): AccessStateDTO {
  const { level, channel, version } = opts;
  const meta = ACCESS_LEVEL_META[level];
  const allowed = new Set<CapabilityId>(LEVEL_CAPABILITIES[level]);
  const capabilities: CapabilityDTO[] = CAPABILITIES.map((c) => ({
    id: c.id,
    title: c.title,
    description: c.description,
    stage: c.stage,
    enabled: c.stage === "implemented" && allowed.has(c.id)
  }));
  return {
    level,
    label: meta.label,
    title: meta.title,
    description: meta.description,
    beta: level === "beta",
    channel,
    channelLabel: buildChannelLabel(channel),
    version,
    capabilities
  };
}
