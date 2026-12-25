import {
  NOTIFICATION_LIMITS
} from "../../shared/notifications";
import {
  SYNC_MAX_BYTES,
  SYNC_MAX_LISTING_STATES,
  SYNC_MAX_NAME_LENGTH,
  SYNC_MAX_QUERY_LENGTH,
  SYNC_MAX_WATCHLIST_TOMBSTONES,
  SYNC_MAX_WATCHLISTS,
  SYNC_STATUSES,
  canonicalJson,
  compareSyncVersion,
  mergeSyncSnapshots,
  syncListingStateCanonical,
  syncWatchlistCanonical,
  syncWatchlistKey,
  validateSyncSnapshot,
  type SyncListingState,
  type SyncSnapshot,
  type SyncSnapshotResponseDTO,
  type SyncWatchlistRecord
} from "../../shared/sync";
import type { ListingStatus } from "../../shared/types";
import { getMeta, setMeta, withTransaction, type Db } from "../db";
import { parseQuery } from "../domain/normalize";
import {
  getNotificationSettings,
  getNotificationSettingsUpdatedAt,
  saveNotificationSettings
} from "./notifications";
import { DEFAULT_PROFILE_ID, isDefaultUser, resolveUserId } from "./profiles";

export class SyncValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncValidationError";
  }
}

const SYNC_REVISION_META_KEY = "sync_server_revision";

function revisionKey(db: Db, userId?: string | number | null): string {
  const scope = resolveUserId(db, userId);
  return isDefaultUser(db, scope) ? SYNC_REVISION_META_KEY : `${SYNC_REVISION_META_KEY}:${scope}`;
}

export function getSyncRevision(db: Db, userId?: string | number | null): number {
  const raw = Number(getMeta(db, revisionKey(db, userId)));
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

export function bumpSyncRevision(db: Db, userId?: string | number | null): number {
  return withTransaction(db, () => {
    const next = getSyncRevision(db, userId) + 1;
    setMeta(db, revisionKey(db, userId), String(next));
    return next;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Проверяет входящий снимок синхронизации и ограничение размера в байтах. */
export function parseSyncSnapshot(raw: unknown): SyncSnapshot {
  if (!isRecord(raw)) throw new SyncValidationError("Тело запроса должно быть JSON-объектом");
  if (byteLength(raw) > SYNC_MAX_BYTES) {
    throw new SyncValidationError("Снимок синхронизации больше 2 МиБ");
  }
  const checked = validateSyncSnapshot(raw);
  if (!checked.ok) throw new SyncValidationError(checked.error);
  if (byteLength(checked.value) > SYNC_MAX_BYTES) {
    throw new SyncValidationError("Снимок синхронизации больше 2 МиБ");
  }
  return checked.value;
}

function integerTime(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function sanitizeQuery(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const query = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!query) return null;
  return query.slice(0, SYNC_MAX_QUERY_LENGTH);
}

function sanitizeName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean || /^\[object [a-z]+\]$/i.test(clean)) return null;
  return clean.slice(0, SYNC_MAX_NAME_LENGTH);
}

function sanitizeMinDiscount(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < NOTIFICATION_LIMITS.minDiscountMin || raw > NOTIFICATION_LIMITS.minDiscountMax) return null;
  return raw;
}

function sanitizeStatus(raw: unknown): ListingStatus {
  return typeof raw === "string" && (SYNC_STATUSES as readonly string[]).includes(raw)
    ? (raw as ListingStatus)
    : "new";
}

function liveWatchlistRecord(input: {
  query: unknown;
  name: unknown;
  active: unknown;
  notify: unknown;
  minDiscountPct: unknown;
  createdAt: unknown;
  updatedAt: unknown;
}): SyncWatchlistRecord | null {
  const query = sanitizeQuery(input.query);
  if (!query) return null;
  const createdAt = integerTime(input.createdAt);
  let updatedAt = integerTime(input.updatedAt);
  if (!updatedAt) updatedAt = createdAt;
  if (updatedAt < createdAt) updatedAt = createdAt;
  return {
    key: syncWatchlistKey(query),
    query,
    name: sanitizeName(input.name),
    active: Boolean(input.active),
    notify: Number(input.notify) !== 0 && input.notify !== false,
    minDiscountPct: sanitizeMinDiscount(input.minDiscountPct),
    createdAt,
    updatedAt,
    deleted: false
  };
}

function tombstoneRecord(query: unknown, updatedAt: unknown): SyncWatchlistRecord | null {
  const clean = sanitizeQuery(query);
  if (!clean) return null;
  const at = integerTime(updatedAt);
  return {
    key: syncWatchlistKey(clean),
    query: clean,
    name: null,
    active: false,
    notify: false,
    minDiscountPct: null,
    createdAt: at,
    updatedAt: at,
    deleted: true
  };
}

function newerWatchlist(current: SyncWatchlistRecord | undefined, incoming: SyncWatchlistRecord): SyncWatchlistRecord {
  if (!current) return incoming;
  const cmp = compareSyncVersion(
    { updatedAt: current.updatedAt, canonical: syncWatchlistCanonical(current) },
    { updatedAt: incoming.updatedAt, canonical: syncWatchlistCanonical(incoming) }
  );
  return cmp > 0 ? current : incoming;
}

function newerState(current: SyncListingState | undefined, incoming: SyncListingState): SyncListingState {
  if (!current) return incoming;
  const cmp = compareSyncVersion(
    { updatedAt: current.updatedAt, canonical: syncListingStateCanonical(current) },
    { updatedAt: incoming.updatedAt, canonical: syncListingStateCanonical(incoming) }
  );
  return cmp > 0 ? current : incoming;
}

function pruneWatchlistRecords(records: SyncWatchlistRecord[]): SyncWatchlistRecord[] {
  const byFreshness = (
    a: { updatedAt: number; key: string },
    b: { updatedAt: number; key: string }
  ): number => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
  const live = records
    .filter((record) => !record.deleted)
    .sort(byFreshness)
    .slice(0, SYNC_MAX_WATCHLISTS);
  const tombstones = records
    .filter((record) => record.deleted)
    .sort(byFreshness)
    .slice(0, Math.min(SYNC_MAX_WATCHLIST_TOMBSTONES, Math.max(0, SYNC_MAX_WATCHLISTS - live.length)));
  return [...live, ...tombstones].sort((a, b) => a.key.localeCompare(b.key));
}

/** Экспортирует только пользовательские данные выбранного профиля. */
export function exportSyncSnapshot(
  db: Db,
  userId?: string | number | null,
  _now: number = Date.now()
): SyncSnapshot {
  const scope = resolveUserId(db, userId);
  const watchMap = new Map<string, SyncWatchlistRecord>();
  // В снимок попадает не больше SYNC_MAX_WATCHLISTS актуальных поисков (самые свежие);
  // при большем числе локальных поисков старые остаются только в этой базе.
  const rows = db.prepare(
    `SELECT query, name, active, notify, min_discount_pct AS minDiscountPct,
            created_at AS createdAt, updated_at AS updatedAt
     FROM watchlists WHERE user_id = ?
     ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?`
  ).all(scope, SYNC_MAX_WATCHLISTS) as unknown as {
    query: string;
    name: string | null;
    active: number;
    notify: number;
    minDiscountPct: number | null;
    createdAt: number;
    updatedAt: number;
  }[];
  for (const row of rows) {
    const record = liveWatchlistRecord(row);
    if (!record) continue;
    watchMap.set(record.key, newerWatchlist(watchMap.get(record.key), record));
  }
  const tombstones = db.prepare(
    `SELECT query, updated_at AS updatedAt FROM watchlist_tombstones
     WHERE user_id = ? ORDER BY updated_at DESC, key DESC LIMIT ?`
  ).all(scope, SYNC_MAX_WATCHLIST_TOMBSTONES) as unknown as { query: string; updatedAt: number }[];
  for (const row of tombstones) {
    const record = tombstoneRecord(row.query, row.updatedAt);
    if (!record) continue;
    watchMap.set(record.key, newerWatchlist(watchMap.get(record.key), record));
  }
  const watchlists = pruneWatchlistRecords([...watchMap.values()]);

  const stateMap = new Map<string, SyncListingState>();
  const stateRows = scope === DEFAULT_PROFILE_ID
    ? db.prepare(
        `SELECT source, external_id AS externalId, favorite, status, state_updated_at AS updatedAt
         FROM listings
         WHERE state_updated_at IS NOT NULL AND source IN ('demo', 'olx')
         ORDER BY source, external_id LIMIT ?`
      ).all(SYNC_MAX_LISTING_STATES)
    : db.prepare(
        `SELECT l.source, l.external_id AS externalId, s.favorite, s.status, s.updated_at AS updatedAt
         FROM user_listing_states s JOIN listings l ON l.id = s.listing_id
         WHERE s.user_id = ? AND l.source IN ('demo', 'olx')
         ORDER BY l.source, l.external_id LIMIT ?`
      ).all(scope, SYNC_MAX_LISTING_STATES);
  for (const row of stateRows as unknown as {
    source: string;
    externalId: string;
    favorite: number;
    status: string;
    updatedAt: number;
  }[]) {
    if ((row.source !== "demo" && row.source !== "olx") ||
        typeof row.externalId !== "string" || !row.externalId.trim() || row.externalId.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(row.externalId)) {
      continue;
    }
    const state: SyncListingState = {
      source: row.source,
      externalId: row.externalId,
      favorite: Number(row.favorite) !== 0,
      status: sanitizeStatus(row.status),
      updatedAt: integerTime(row.updatedAt)
    };
    const stateKey = `${state.source}\u0000${state.externalId}`;
    stateMap.set(stateKey, newerState(stateMap.get(stateKey), state));
  }
  const listingStates = [...stateMap.values()].sort(
    (a, b) => a.source.localeCompare(b.source) || a.externalId.localeCompare(b.externalId)
  );

  const settings = getNotificationSettings(db, scope);
  const snapshot: SyncSnapshot = {
    version: 1,
    watchlists,
    notificationSettings: {
      settings,
      updatedAt: getNotificationSettingsUpdatedAt(db, scope)
    },
    listingStates
  };
  const checked = validateSyncSnapshot(snapshot);
  if (!checked.ok) throw new SyncValidationError(checked.error);
  return checked.value;
}

interface LiveRow {
  id: number;
  record: SyncWatchlistRecord;
}

/**
 * Применяет снимок к базе профиля по LWW: более старая версия не перезаписывает
 * более новую локальную запись. Отметки для отсутствующих объявлений пропускаются.
 */
export function applySyncSnapshot(
  db: Db,
  snapshot: SyncSnapshot,
  userId?: string | number | null,
  _now: number = Date.now()
): void {
  const scope = resolveUserId(db, userId);
  withTransaction(db, () => {
    const liveMap = new Map<string, LiveRow[]>();
    const rows = db.prepare(
      `SELECT id, query, name, active, notify, min_discount_pct AS minDiscountPct,
              created_at AS createdAt, updated_at AS updatedAt
       FROM watchlists WHERE user_id = ? ORDER BY id`
    ).all(scope) as unknown as {
      id: number;
      query: string;
      name: string | null;
      active: number;
      notify: number;
      minDiscountPct: number | null;
      createdAt: number;
      updatedAt: number;
    }[];
    for (const row of rows) {
      const record = liveWatchlistRecord(row);
      if (!record) continue;
      const list = liveMap.get(record.key) ?? [];
      list.push({ id: Number(row.id), record });
      liveMap.set(record.key, list);
    }
    const tombMap = new Map<string, SyncWatchlistRecord>();
    const tombRows = db.prepare(
      "SELECT key, query, updated_at AS updatedAt FROM watchlist_tombstones WHERE user_id = ?"
    ).all(scope) as unknown as { key: string; query: string; updatedAt: number }[];
    for (const row of tombRows) {
      const record = tombstoneRecord(row.query, row.updatedAt);
      if (!record) continue;
      tombMap.set(syncWatchlistKey(row.key), record);
    }

    const deleteAlerts = db.prepare("DELETE FROM alerts WHERE watchlist_id = ?");
    const deleteWatchlist = db.prepare("DELETE FROM watchlists WHERE id = ? AND user_id = ?");
    const deleteTombstone = db.prepare("DELETE FROM watchlist_tombstones WHERE user_id = ? AND key = ?");
    const updateWatchlistStmt = db.prepare(
      `UPDATE watchlists
       SET query = ?, name = ?, parsed_json = ?, active = ?, notify = ?, min_discount_pct = ?,
           created_at = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`
    );
    const insertWatchlistStmt = db.prepare(
      `INSERT INTO watchlists(user_id, query, name, parsed_json, active, notify, min_discount_pct,
                              created_at, matches_total, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    );
    const upsertTombstone = db.prepare(
      `INSERT INTO watchlist_tombstones(user_id, key, query, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, key) DO UPDATE SET query = excluded.query, updated_at = excluded.updated_at`
    );

    for (const incoming of snapshot.watchlists) {
      const entries = liveMap.get(incoming.key) ?? [];
      let current: SyncWatchlistRecord | undefined;
      for (const entry of entries) current = current ? newerWatchlist(current, entry.record) : entry.record;
      const tomb = tombMap.get(incoming.key);
      if (tomb) current = current ? newerWatchlist(current, tomb) : tomb;
      if (current) {
        const cmp = compareSyncVersion(
          { updatedAt: current.updatedAt, canonical: syncWatchlistCanonical(current) },
          { updatedAt: incoming.updatedAt, canonical: syncWatchlistCanonical(incoming) }
        );
        if (cmp > 0) continue;
      }
      if (incoming.deleted) {
        for (const entry of entries) {
          deleteAlerts.run(entry.id);
          deleteWatchlist.run(entry.id, scope);
        }
        liveMap.delete(incoming.key);
        upsertTombstone.run(scope, incoming.key, incoming.query, incoming.updatedAt);
        tombMap.set(incoming.key, { ...incoming });
      } else {
        const parsedJson = JSON.stringify(parseQuery(incoming.query));
        if (entries.length > 0) {
          let keep = entries[0];
          for (const entry of entries) {
            if (newerWatchlist(keep.record, entry.record) === entry.record) keep = entry;
          }
          updateWatchlistStmt.run(
            incoming.query,
            incoming.name,
            parsedJson,
            incoming.active ? 1 : 0,
            incoming.notify ? 1 : 0,
            incoming.minDiscountPct,
            incoming.createdAt,
            incoming.updatedAt,
            keep.id,
            scope
          );
          for (const entry of entries) {
            if (entry.id === keep.id) continue;
            deleteAlerts.run(entry.id);
            deleteWatchlist.run(entry.id, scope);
          }
          liveMap.set(incoming.key, [{ id: keep.id, record: { ...incoming } }]);
        } else {
          const res = insertWatchlistStmt.run(
            scope,
            incoming.query,
            incoming.name,
            parsedJson,
            incoming.active ? 1 : 0,
            incoming.notify ? 1 : 0,
            incoming.minDiscountPct,
            incoming.createdAt,
            incoming.updatedAt
          );
          liveMap.set(incoming.key, [{ id: Number(res.lastInsertRowid), record: { ...incoming } }]);
        }
        if (tombMap.has(incoming.key)) {
          deleteTombstone.run(scope, incoming.key);
          tombMap.delete(incoming.key);
        }
      }
    }
    // Держим число tombstone в пределах лимита и общего бюджета записей.
    const liveCount = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE user_id = ?").get(scope) as { n: number }).n
    );
    const tombLimit = Math.min(SYNC_MAX_WATCHLIST_TOMBSTONES, Math.max(0, SYNC_MAX_WATCHLISTS - liveCount));
    if (tombLimit <= 0) {
      db.prepare("DELETE FROM watchlist_tombstones WHERE user_id = ?").run(scope);
    } else {
      db.prepare(
        `DELETE FROM watchlist_tombstones WHERE user_id = ? AND key NOT IN (
           SELECT key FROM watchlist_tombstones WHERE user_id = ?
           ORDER BY updated_at DESC, key DESC LIMIT ?
         )`
      ).run(scope, scope, tombLimit);
    }

    const findListing = db.prepare(
      "SELECT id, favorite, status, state_updated_at AS updatedAt FROM listings WHERE source = ? AND external_id = ?"
    );
    const updateLegacyState = db.prepare(
      "UPDATE listings SET favorite = ?, status = ?, state_updated_at = ? WHERE id = ?"
    );
    const findPersonalState = db.prepare(
      `SELECT l.id AS listingId, s.favorite, s.status, s.updated_at AS updatedAt
       FROM listings l LEFT JOIN user_listing_states s
         ON s.listing_id = l.id AND s.user_id = ?
       WHERE l.source = ? AND l.external_id = ?`
    );
    const upsertPersonalState = db.prepare(
      `INSERT INTO user_listing_states(user_id, listing_id, favorite, status, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, listing_id) DO UPDATE SET
         favorite = excluded.favorite, status = excluded.status, updated_at = excluded.updated_at`
    );
    for (const incoming of snapshot.listingStates) {
      if (scope === DEFAULT_PROFILE_ID) {
        const row = findListing.get(incoming.source, incoming.externalId) as
          | { id: string; favorite: number; status: string; updatedAt: number | null }
          | undefined;
        if (!row) continue;
        if (row.updatedAt != null) {
          const current: SyncListingState = {
            source: incoming.source,
            externalId: incoming.externalId,
            favorite: Number(row.favorite) !== 0,
            status: sanitizeStatus(row.status),
            updatedAt: integerTime(row.updatedAt)
          };
          const cmp = compareSyncVersion(
            { updatedAt: current.updatedAt, canonical: syncListingStateCanonical(current) },
            { updatedAt: incoming.updatedAt, canonical: syncListingStateCanonical(incoming) }
          );
          if (cmp > 0) continue;
        }
        updateLegacyState.run(incoming.favorite ? 1 : 0, incoming.status, incoming.updatedAt, row.id);
      } else {
        const row = findPersonalState.get(scope, incoming.source, incoming.externalId) as
          | { listingId: string; favorite: number | null; status: string | null; updatedAt: number | null }
          | undefined;
        if (!row) continue;
        if (row.updatedAt != null) {
          const current: SyncListingState = {
            source: incoming.source,
            externalId: incoming.externalId,
            favorite: Number(row.favorite) === 1,
            status: sanitizeStatus(row.status),
            updatedAt: integerTime(row.updatedAt)
          };
          const cmp = compareSyncVersion(
            { updatedAt: current.updatedAt, canonical: syncListingStateCanonical(current) },
            { updatedAt: incoming.updatedAt, canonical: syncListingStateCanonical(incoming) }
          );
          if (cmp > 0) continue;
        }
        upsertPersonalState.run(
          scope,
          row.listingId,
          incoming.favorite ? 1 : 0,
          incoming.status,
          incoming.updatedAt
        );
      }
    }

    const currentSettings = getNotificationSettings(db, scope);
    const currentSettingsUpdatedAt = getNotificationSettingsUpdatedAt(db, scope);
    const settingsCompare = compareSyncVersion(
      {
        updatedAt: snapshot.notificationSettings.updatedAt,
        canonical: canonicalJson(snapshot.notificationSettings.settings)
      },
      { updatedAt: currentSettingsUpdatedAt, canonical: canonicalJson(currentSettings) }
    );
    if (settingsCompare >= 0) {
      saveNotificationSettings(
        db,
        snapshot.notificationSettings.settings,
        scope,
        snapshot.notificationSettings.updatedAt
      );
    }
  });
}

/** Сливает входящий снимок с текущим состоянием профиля, применяет и поднимает ревизию. */
export function mergeAndApplySyncSnapshot(
  db: Db,
  incoming: SyncSnapshot,
  userId?: string | number | null,
  now: number = Date.now()
): SyncSnapshotResponseDTO {
  const scope = resolveUserId(db, userId);
  return withTransaction(db, () => {
    const local = exportSyncSnapshot(db, scope, now);
    const merged = mergeSyncSnapshots(local, incoming);
    applySyncSnapshot(db, merged, scope, now);
    const revision = bumpSyncRevision(db, scope);
    const fresh = exportSyncSnapshot(db, scope, now);
    return { revision, snapshot: fresh };
  });
}

