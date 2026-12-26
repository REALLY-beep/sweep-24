/**
 * Контракты синхронизации пользовательских данных SWEEP (24).
 *
 * Синхронизируются только поиски, настройки уведомлений и отметки объявлений
 * (избранное/статусы). Общий каталог объявлений, история цен и очередь
 * уведомлений остаются локальными для каждого сервера.
 */

import type { ListingStatus } from "./types";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  NOTIFICATION_LIMITS,
  mergeNotificationSettings,
  type NotificationSettings
} from "./notifications";
import type { DevicePlatform } from "./devices";

export type { DevicePlatform };

export const SYNC_SNAPSHOT_VERSION = 1 as const;
export const SYNC_MAX_BYTES = 2 * 1024 * 1024;
export const SYNC_MAX_WATCHLISTS = 200;
export const SYNC_MAX_WATCHLIST_TOMBSTONES = 100;
export const SYNC_MAX_LISTING_STATES = 20000;
export const SYNC_INTERVAL_MS = 30_000;
export const SYNC_MAX_QUERY_LENGTH = 240;
export const SYNC_MAX_NAME_LENGTH = 80;
export const SYNC_MAX_EXTERNAL_ID_LENGTH = 256;

export interface SyncWatchlistRecord {
  key: string;
  query: string;
  name: string | null;
  active: boolean;
  notify: boolean;
  minDiscountPct: number | null;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
}

export interface SyncListingState {
  source: "demo" | "olx";
  externalId: string;
  favorite: boolean;
  status: ListingStatus;
  updatedAt: number;
}

export interface SyncNotificationSettings {
  settings: NotificationSettings;
  updatedAt: number;
}

export interface SyncSnapshot {
  version: typeof SYNC_SNAPSHOT_VERSION;
  watchlists: SyncWatchlistRecord[];
  notificationSettings: SyncNotificationSettings;
  listingStates: SyncListingState[];
}

export interface SyncReportDTO {
  revision: number;
  watchlistCount: number;
  listingStateCount: number;
  syncedAt: number;
}

export interface SyncRunResponseDTO {
  status: "ok";
  report: SyncReportDTO;
}

export interface SyncSnapshotResponseDTO {
  revision: number;
  snapshot: SyncSnapshot;
}

export interface SyncLocalStatusDTO {
  serverUrl: string | null;
  linked: boolean;
  deviceId: string | null;
  deviceName: string | null;
  platform: DevicePlatform | null;
  accountName: string | null;
  accountUsername: string | null;
  linkedAt: number | null;
  lastSyncAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  revision: number;
  pending: { url: string; expiresAt: number } | null;
}

export interface SyncLinkStartDTO {
  url: string;
  expiresAt: number;
}

export type SyncLocalLinkState = "pending" | "expired" | "denied" | "linked";

export interface SyncLinkPollDTO {
  status: SyncLocalLinkState;
  local: SyncLocalStatusDTO;
}

export interface SyncServerSettingsDTO {
  local: SyncLocalStatusDTO;
}

/** Ответ локального пульта после обмена кода из бота на device-токен. */
export interface SyncPairResultDTO {
  status: "linked";
  local: SyncLocalStatusDTO;
}

/** Канонический ключ поиска: регистр и лишние пробелы не создают дубликатов. */
export function syncWatchlistKey(query: string): string {
  return query.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Детерминированная сериализация JSON: ключи объектов отсортированы рекурсивно. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/**
 * Сравнение версий записей по LWW: сначала updatedAt, затем канонический JSON.
 * Возвращает > 0, если a новее b, < 0 — если старше, 0 — если версии совпадают.
 */
export function compareSyncVersion(
  a: { updatedAt: number; canonical: string },
  b: { updatedAt: number; canonical: string }
): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? 1 : -1;
  if (a.canonical === b.canonical) return 0;
  return a.canonical > b.canonical ? 1 : -1;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Настройки уведомлений: все поля обязательны, кроме нового city (старые снимки без него). */
function hasNotificationSettingKeys(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (!keys.every((key) => (SYNC_NOTIFICATION_SETTING_KEYS as readonly string[]).includes(key))) return false;
  return SYNC_NOTIFICATION_LEGACY_KEYS.every((key) => Object.hasOwn(value, key));
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export const SYNC_WATCHLIST_KEYS = [
  "key",
  "query",
  "name",
  "active",
  "notify",
  "minDiscountPct",
  "createdAt",
  "updatedAt",
  "deleted"
] as const;
export const SYNC_LISTING_STATE_KEYS = ["source", "externalId", "favorite", "status", "updatedAt"] as const;
export const SYNC_SNAPSHOT_KEYS = ["version", "watchlists", "notificationSettings", "listingStates"] as const;
export const SYNC_SETTINGS_KEYS = ["settings", "updatedAt"] as const;
export const SYNC_NOTIFICATION_SETTING_KEYS = [
  "enabled",
  "mode",
  "digestMinutes",
  "quietHours",
  "filter",
  "minPrice",
  "maxPrice",
  "minDiscountPct",
  "city"
] as const;
/** Поля, которые были в настройках до появления выбора города (для старых снимков). */
const SYNC_NOTIFICATION_LEGACY_KEYS = SYNC_NOTIFICATION_SETTING_KEYS.filter((key) => key !== "city");
export const SYNC_QUIET_HOURS_KEYS = ["enabled", "start", "end"] as const;
export const SYNC_STATUSES: readonly ListingStatus[] = ["new", "contacted", "bought", "declined"];

export type SyncValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

function normalizeSyncName(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  if (clean.length > SYNC_MAX_NAME_LENGTH) return undefined;
  if (/^\[object [a-z]+\]$/i.test(clean)) return undefined;
  return clean;
}

function validateWatchlistRecord(raw: unknown, index: number): SyncValidationResult<SyncWatchlistRecord> {
  if (!hasExactKeys(raw, SYNC_WATCHLIST_KEYS)) {
    return { ok: false, error: `watchlists[${index}]: неожиданный набор полей` };
  }
  if (typeof raw.query !== "string") {
    return { ok: false, error: `watchlists[${index}].query должен быть строкой` };
  }
  if (/[\u0000-\u001f\u007f]/.test(raw.query)) {
    return { ok: false, error: `watchlists[${index}].query содержит недопустимые символы` };
  }
  const query = raw.query.replace(/\s+/g, " ").trim();
  if (!query || query.length > SYNC_MAX_QUERY_LENGTH) {
    return { ok: false, error: `watchlists[${index}].query вне допустимой длины` };
  }
  const key = syncWatchlistKey(query);
  if (typeof raw.key !== "string" || raw.key !== key) {
    return { ok: false, error: `watchlists[${index}].key не соответствует запросу` };
  }
  if (typeof raw.deleted !== "boolean") {
    return { ok: false, error: `watchlists[${index}].deleted должен быть boolean` };
  }
  if (!isTimestamp(raw.updatedAt) || !isTimestamp(raw.createdAt)) {
    return { ok: false, error: `watchlists[${index}]: некорректные временные метки` };
  }
  if (raw.deleted) {
    // Tombstone не хранит пользовательских полей: они всегда стандартизированы.
    if (
      raw.name !== null ||
      raw.active !== false ||
      raw.notify !== false ||
      raw.minDiscountPct !== null ||
      raw.createdAt !== raw.updatedAt
    ) {
      return { ok: false, error: `watchlists[${index}]: некорректная запись удаления` };
    }
    return {
      ok: true,
      value: {
        key,
        query,
        name: null,
        active: false,
        notify: false,
        minDiscountPct: null,
        createdAt: raw.updatedAt,
        updatedAt: raw.updatedAt,
        deleted: true
      }
    };
  }
  const name = normalizeSyncName(raw.name);
  if (name === undefined) return { ok: false, error: `watchlists[${index}].name некорректно` };
  if (typeof raw.active !== "boolean" || typeof raw.notify !== "boolean") {
    return { ok: false, error: `watchlists[${index}]: active и notify должны быть boolean` };
  }
  let minDiscountPct: number | null = null;
  if (raw.minDiscountPct !== null) {
    if (
      typeof raw.minDiscountPct !== "number" ||
      !Number.isFinite(raw.minDiscountPct) ||
      raw.minDiscountPct < NOTIFICATION_LIMITS.minDiscountMin ||
      raw.minDiscountPct > NOTIFICATION_LIMITS.minDiscountMax
    ) {
      return { ok: false, error: `watchlists[${index}].minDiscountPct вне допустимого диапазона` };
    }
    minDiscountPct = raw.minDiscountPct;
  }
  if (raw.updatedAt < raw.createdAt) {
    return { ok: false, error: `watchlists[${index}]: updatedAt раньше createdAt` };
  }
  return {
    ok: true,
    value: {
      key,
      query,
      name,
      active: raw.active,
      notify: raw.notify,
      minDiscountPct,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      deleted: false
    }
  };
}

function validateListingState(raw: unknown, index: number): SyncValidationResult<SyncListingState> {
  if (!hasExactKeys(raw, SYNC_LISTING_STATE_KEYS)) {
    return { ok: false, error: `listingStates[${index}]: неожиданный набор полей` };
  }
  if (raw.source !== "demo" && raw.source !== "olx") {
    return { ok: false, error: `listingStates[${index}].source должен быть demo или olx` };
  }
  if (
    typeof raw.externalId !== "string" ||
    !raw.externalId.trim() ||
    raw.externalId.length > SYNC_MAX_EXTERNAL_ID_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(raw.externalId)
  ) {
    return { ok: false, error: `listingStates[${index}].externalId некорректен` };
  }
  if (typeof raw.favorite !== "boolean") {
    return { ok: false, error: `listingStates[${index}].favorite должен быть boolean` };
  }
  if (typeof raw.status !== "string" || !(SYNC_STATUSES as readonly string[]).includes(raw.status)) {
    return { ok: false, error: `listingStates[${index}].status некорректен` };
  }
  if (!isTimestamp(raw.updatedAt)) {
    return { ok: false, error: `listingStates[${index}].updatedAt некорректен` };
  }
  return {
    ok: true,
    value: {
      source: raw.source,
      externalId: raw.externalId,
      favorite: raw.favorite,
      status: raw.status as ListingStatus,
      updatedAt: raw.updatedAt
    }
  };
}

function validateSettings(raw: unknown): SyncValidationResult<SyncNotificationSettings> {
  if (!hasExactKeys(raw, SYNC_SETTINGS_KEYS)) {
    return { ok: false, error: "notificationSettings: неожиданный набор полей" };
  }
  if (!isTimestamp(raw.updatedAt)) {
    return { ok: false, error: "notificationSettings.updatedAt некорректен" };
  }
  if (!hasNotificationSettingKeys(raw.settings)) {
    return { ok: false, error: "notificationSettings.settings: неожиданный набор полей" };
  }
  const settings = raw.settings;
  if (!hasExactKeys(settings.quietHours, SYNC_QUIET_HOURS_KEYS)) {
    return { ok: false, error: "notificationSettings.settings.quietHours: неожиданный набор полей" };
  }
  const merged = mergeNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS, settings);
  if (!merged.ok) return { ok: false, error: `notificationSettings.settings: ${merged.error}` };
  return { ok: true, value: { settings: merged.settings, updatedAt: raw.updatedAt } };
}

/**
 * Строгая проверка снимка синхронизации: точные поля, лимиты, уникальные ключи.
 * Возвращает нормализованную копию без ссылок на исходный объект.
 */
export function validateSyncSnapshot(raw: unknown): SyncValidationResult<SyncSnapshot> {
  if (!hasExactKeys(raw, SYNC_SNAPSHOT_KEYS)) {
    return { ok: false, error: "Некорректный формат снимка синхронизации" };
  }
  if (raw.version !== SYNC_SNAPSHOT_VERSION) {
    return { ok: false, error: "Неподдерживаемая версия снимка синхронизации" };
  }
  if (!Array.isArray(raw.watchlists) || !Array.isArray(raw.listingStates)) {
    return { ok: false, error: "Списки снимка синхронизации должны быть массивами" };
  }
  if (raw.watchlists.length > SYNC_MAX_WATCHLISTS) {
    return { ok: false, error: `Слишком много поисков в снимке (лимит ${SYNC_MAX_WATCHLISTS})` };
  }
  if (raw.listingStates.length > SYNC_MAX_LISTING_STATES) {
    return { ok: false, error: `Слишком много отметок объявлений (лимит ${SYNC_MAX_LISTING_STATES})` };
  }
  const watchlists: SyncWatchlistRecord[] = [];
  const keys = new Set<string>();
  let tombstones = 0;
  for (let i = 0; i < raw.watchlists.length; i++) {
    const res = validateWatchlistRecord(raw.watchlists[i], i);
    if (!res.ok) return res;
    if (keys.has(res.value.key)) {
      return { ok: false, error: `watchlists[${i}]: повторяющийся ключ поиска` };
    }
    keys.add(res.value.key);
    if (res.value.deleted) tombstones++;
    watchlists.push(res.value);
  }
  if (tombstones > SYNC_MAX_WATCHLIST_TOMBSTONES) {
    return { ok: false, error: `Слишком много записей удаления (лимит ${SYNC_MAX_WATCHLIST_TOMBSTONES})` };
  }
  const listingStates: SyncListingState[] = [];
  const stateKeys = new Set<string>();
  for (let i = 0; i < raw.listingStates.length; i++) {
    const res = validateListingState(raw.listingStates[i], i);
    if (!res.ok) return res;
    const stateKey = `${res.value.source}\u0000${res.value.externalId}`;
    if (stateKeys.has(stateKey)) {
      return { ok: false, error: `listingStates[${i}]: повторяющаяся отметка объявления` };
    }
    stateKeys.add(stateKey);
    listingStates.push(res.value);
  }
  const settings = validateSettings(raw.notificationSettings);
  if (!settings.ok) return settings;
  return {
    ok: true,
    value: {
      version: SYNC_SNAPSHOT_VERSION,
      watchlists,
      notificationSettings: settings.value,
      listingStates
    }
  };
}

export function syncWatchlistCanonical(record: SyncWatchlistRecord): string {
  return canonicalJson({
    query: record.query,
    name: record.name,
    active: record.active,
    notify: record.notify,
    minDiscountPct: record.minDiscountPct,
    createdAt: record.createdAt,
    deleted: record.deleted
  });
}

export function syncListingStateCanonical(record: SyncListingState): string {
  return canonicalJson({
    favorite: record.favorite,
    status: record.status
  });
}

function watchlistCanonical(record: SyncWatchlistRecord): string {
  return syncWatchlistCanonical(record);
}

function listingStateCanonical(record: SyncListingState): string {
  return syncListingStateCanonical(record);
}

function pickNewer<T extends { updatedAt: number }>(
  left: T,
  right: T,
  canonical: (value: T) => string
): T {
  const compared = compareSyncVersion(
    { updatedAt: left.updatedAt, canonical: canonical(left) },
    { updatedAt: right.updatedAt, canonical: canonical(right) }
  );
  return compared >= 0 ? left : right;
}

function byFreshness(a: { updatedAt: number; key: string }, b: { updatedAt: number; key: string }): number {
  return b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
}

function pruneWatchlists(records: SyncWatchlistRecord[]): SyncWatchlistRecord[] {
  // В снимке не больше SYNC_MAX_WATCHLISTS записей всего: сначала самые свежие
  // актуальные поиски, затем (в пределах остатка и лимита) свежие tombstone.
  const live = records
    .filter((record) => !record.deleted)
    .sort(byFreshness)
    .slice(0, SYNC_MAX_WATCHLISTS);
  const tombLimit = Math.min(SYNC_MAX_WATCHLIST_TOMBSTONES, Math.max(0, SYNC_MAX_WATCHLISTS - live.length));
  const tombstones = records
    .filter((record) => record.deleted)
    .sort(byFreshness)
    .slice(0, tombLimit);
  return [...live, ...tombstones].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Детерминированное слияние двух снимков по правилу last-writer-wins.
 * Одинаковый вход всегда даёт одинаковый результат независимо от порядка аргументов.
 */
export function mergeSyncSnapshots(local: SyncSnapshot, remote: SyncSnapshot): SyncSnapshot {
  const watchlists = new Map<string, SyncWatchlistRecord>();
  for (const record of [...local.watchlists, ...remote.watchlists]) {
    const current = watchlists.get(record.key);
    watchlists.set(record.key, current ? pickNewer(current, record, watchlistCanonical) : { ...record });
  }
  const states = new Map<string, SyncListingState>();
  for (const state of [...local.listingStates, ...remote.listingStates]) {
    const key = `${state.source}\u0000${state.externalId}`;
    const current = states.get(key);
    states.set(key, current ? pickNewer(current, state, listingStateCanonical) : { ...state });
  }
  const settings = pickNewer(
    local.notificationSettings,
    remote.notificationSettings,
    (value) => canonicalJson(value.settings)
  );
  return {
    version: SYNC_SNAPSHOT_VERSION,
    watchlists: pruneWatchlists([...watchlists.values()]),
    notificationSettings: { settings: { ...settings.settings, quietHours: { ...settings.settings.quietHours } }, updatedAt: settings.updatedAt },
    listingStates: [...states.values()].sort(
      (a, b) => a.source.localeCompare(b.source) || a.externalId.localeCompare(b.externalId)
    )
  };
}

/** Пустой снимок с дефолтными настройками (для фабрик и тестов). */
export function emptySyncSnapshot(updatedAt = 0): SyncSnapshot {
  return {
    version: SYNC_SNAPSHOT_VERSION,
    watchlists: [],
    notificationSettings: {
      settings: { ...DEFAULT_NOTIFICATION_SETTINGS, quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours } },
      updatedAt
    },
    listingStates: []
  };
}
