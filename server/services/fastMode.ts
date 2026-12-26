/**
 * Fast-режим SWEEP (24): ускоренный опрос ленты и текстовых поисков,
 * более частый первый проход и быстрая отправка очереди уведомлений.
 *
 * Глобальная настройка хранится в meta (`fast_mode`) и переключается на лету.
 * Пока ключа нет, действует значение по умолчанию из переменной OLX_FAST_MODE.
 * Сама настройка (`isFastModeEnabled`) — «сырая»; фактически ускорение работает
 * только при активной платной подписке профиля (`isFastModeEffective`).
 * Fast-режим не обходит защиту OLX: Retry-After, бэкофф и дедупликация остаются.
 */
import { getMeta, setMeta, type Db } from "../db";
import type { FastModeDTO } from "../../shared/types";
import { isPaidActive } from "./subscriptions";

export const FAST_MODE_META_KEY = "fast_mode";

/** Интервал опроса телефонной ленты в fast-режиме (обычный — OLX_POLL_MS, 25 с). */
export const FAST_OLX_POLL_MS = 12_000;
/** Интервал лёгкого прохода текстовых поисков (только первая страница) в fast-режиме. */
export const FAST_QUERY_POLL_MS = 15_000;
/** Интервал полного глубокого обхода текстовых поисков в fast-режиме. */
export const FAST_QUERY_FULL_MS = 10 * 60_000;
/** Интервал тика диспетчера уведомлений в fast-режиме (обычный — 30 с). */
export const FAST_NOTIFICATION_POLL_MS = 2_000;

/** Значение по умолчанию из окружения (OLX_FAST_MODE=1/true/yes/on). */
export function envFastModeDefault(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OLX_FAST_MODE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** Включена ли fast-настройка для этой базы (meta важнее переменной окружения). */
export function isFastModeEnabled(db: Db, env: NodeJS.ProcessEnv = process.env): boolean {
  const stored = getMeta(db, FAST_MODE_META_KEY);
  if (stored === "1") return true;
  if (stored === "0") return false;
  return envFastModeDefault(env);
}

export function setFastModeEnabled(db: Db, enabled: boolean): void {
  setMeta(db, FAST_MODE_META_KEY, enabled ? "1" : "0");
}

/**
 * Фактически доступен ли fast-режим профилю: настройка включена и есть активная
 * платная подписка (для runtime без userId — профиль владельца `default`).
 */
export function isFastModeEffective(
  db: Db,
  userId?: string | number | null,
  opts: { env?: NodeJS.ProcessEnv; now?: number } = {}
): boolean {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  return isFastModeEnabled(db, env) && isPaidActive(db, userId, now);
}

/** Эффективное состояние fast-режима для профиля (free всегда получает enabled:false). */
export function getFastModeState(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
  userId?: string | number | null,
  now: number = Date.now()
): FastModeDTO {
  return { enabled: isFastModeEffective(db, userId, { env, now }) };
}
