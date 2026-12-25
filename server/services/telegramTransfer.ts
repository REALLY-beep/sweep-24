import { DEFAULT_NOTIFICATION_SETTINGS, mergeNotificationSettings } from "../../shared/notifications";
import { TELEGRAM_TRANSFER_MAX_BYTES, type TelegramTransferFile } from "../../shared/telegram";
import { type Db, withTransaction } from "../db";
import { syncWatchlistKey } from "../../shared/sync";
import { parseQuery } from "../domain/normalize";
import { getNotificationSettings, saveNotificationSettings } from "./notifications";
import { DEFAULT_PROFILE_ID, resolveUserId } from "./profiles";
import { MAX_WATCHLISTS, validateWatchlistName, validateWatchlistQuery } from "./queries";

type Mode = TelegramTransferFile["mode"];
export const TRANSFER_FILENAME = "sweep-transfer-v1.json";

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Некорректный файл переноса SWEEP или превышен лимит");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function exact(value: unknown, keys: string[]) {
  check(isRecord(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}

/** Объект настроек может не содержать новые поля из старых экспортов, но не должен содержать чужих. */
function knownKeys(value: unknown, keys: string[]) {
  check(isRecord(value) && Object.keys(value).every(k => keys.includes(k)));
}

export function validateTelegramTransfer(raw: unknown, mode: Mode): TelegramTransferFile {
  if (typeof raw === "string") {
    check(Buffer.byteLength(raw) <= TELEGRAM_TRANSFER_MAX_BYTES);
    try { raw = JSON.parse(raw); } catch { throw new Error("Повреждённый JSON"); }
  }
  exact(raw, ["format", "version", "exportedAt", "mode", "watchlists", "notificationSettings", "listingStates"]);
  const file = raw as TelegramTransferFile;
  check(Buffer.byteLength(JSON.stringify(file)) <= TELEGRAM_TRANSFER_MAX_BYTES);
  check(file.format === "sweep-transfer" && file.version === 1 && file.mode === mode &&
    Number.isSafeInteger(file.exportedAt) && file.exportedAt >= 0);
  check(Array.isArray(file.watchlists) && file.watchlists.length <= MAX_WATCHLISTS && Array.isArray(file.listingStates));
  knownKeys(file.notificationSettings, Object.keys(DEFAULT_NOTIFICATION_SETTINGS));
  if (isRecord(file.notificationSettings) && "quietHours" in file.notificationSettings) {
    knownKeys(file.notificationSettings.quietHours, Object.keys(DEFAULT_NOTIFICATION_SETTINGS.quietHours));
  }
  const settings = mergeNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS, file.notificationSettings);
  check(settings.ok);
  const watchlists = file.watchlists.map(w => {
    exact(w, ["query", "name", "active", "notify", "minDiscountPct"]);
    const query = validateWatchlistQuery(w.query, { minLength: 3 });
    const name = validateWatchlistName(w.name);
    check(query.ok && name.ok && parseQuery(query.clean).meaningful);
    check(typeof w.active === "boolean" && typeof w.notify === "boolean");
    check(w.minDiscountPct === null || (Number.isFinite(w.minDiscountPct) && Math.abs(w.minDiscountPct) <= 100));
    return { ...w, query: query.clean, name: name.clean };
  });
  const ids = new Set<string>();
  for (const s of file.listingStates) {
    exact(s, ["source", "externalId", "favorite", "status"]);
    check(s.source === mode && typeof s.externalId === "string" && s.externalId.trim() && s.externalId.length <= 256);
    check(typeof s.favorite === "boolean" && ["new", "contacted", "bought", "declined"].includes(s.status));
    check(!ids.has(s.externalId));
    ids.add(s.externalId);
  }
  return { ...file, watchlists, notificationSettings: settings.settings };
}

export function exportTelegramTransfer(db: Db, mode: Mode, now = Date.now(), userId?: string): TelegramTransferFile {
  const scope = resolveUserId(db, userId);
  const watchlists = db.prepare(`SELECT query, name, active, notify, min_discount_pct AS minDiscountPct
    FROM watchlists WHERE user_id = ? ORDER BY id`).all(scope).map(w => ({ ...w, active: !!w.active, notify: !!w.notify }));
  const rows = scope === DEFAULT_PROFILE_ID
    ? db.prepare(`SELECT source, external_id AS externalId, favorite, status FROM listings
        WHERE source = ? AND (favorite = 1 OR status != 'new') ORDER BY external_id LIMIT 20000`).all(mode)
    : db.prepare(`SELECT l.source, l.external_id AS externalId, s.favorite, s.status
        FROM user_listing_states s JOIN listings l ON l.id = s.listing_id
        WHERE l.source = ? AND s.user_id = ? AND (s.favorite = 1 OR s.status != 'new')
        ORDER BY l.external_id LIMIT 20000`).all(mode, scope);
  const listingStates = rows.map(s => ({ ...s, favorite: !!s.favorite }));
  return validateTelegramTransfer({
    format: "sweep-transfer", version: 1, exportedAt: now, mode, watchlists,
    notificationSettings: getNotificationSettings(db, scope), listingStates
  }, mode);
}

function key(query: string) {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

function plan(db: Db, file: TelegramTransferFile, scope: string) {
  const existing = db.prepare("SELECT query FROM watchlists WHERE user_id = ?").all(scope);
  const known = new Set(existing.map(row => key(String(row.query))));
  const additions = file.watchlists.filter(w => {
    const normalized = key(w.query);
    if (known.has(normalized)) return false;
    known.add(normalized);
    return true;
  });
  check(existing.length + additions.length <= MAX_WATCHLISTS);
  const find = db.prepare("SELECT 1 FROM listings WHERE source=? AND external_id=?");
  const states = file.listingStates.filter(s => find.get(s.source, s.externalId));
  const report = {
    watchlistsAdded: additions.length, watchlistsSkipped: file.watchlists.length - additions.length,
    listingStatesApplied: states.length, listingStatesSkipped: file.listingStates.length - states.length
  };
  return { additions, states, report };
}

export function previewTelegramTransfer(db: Db, raw: unknown, mode: Mode, userId?: string) {
  return plan(db, validateTelegramTransfer(raw, mode), resolveUserId(db, userId)).report;
}

export function importTelegramTransfer(db: Db, raw: unknown, mode: Mode, now = Date.now(), userId?: string) {
  const file = validateTelegramTransfer(raw, mode);
  const scope = resolveUserId(db, userId);
  return withTransaction(db, () => {
    const { additions, states, report } = plan(db, file, scope);
    // Прямое создание без ретро-проверки и пополнения очереди.
    const insert = db.prepare(`INSERT INTO watchlists(user_id,query,name,parsed_json,active,notify,min_discount_pct,created_at,matches_total,updated_at)
      VALUES(?,?,?,?,?,?,?,?,0,?)`);
    const clearTombstone = db.prepare("DELETE FROM watchlist_tombstones WHERE user_id = ? AND key = ?");
    for (const w of additions) {
      insert.run(scope, w.query, w.name, JSON.stringify(parseQuery(w.query)), +w.active, +w.notify, w.minDiscountPct, now, now);
      clearTombstone.run(scope, syncWatchlistKey(w.query));
    }
    if (scope === DEFAULT_PROFILE_ID) {
      const update = db.prepare(
        "UPDATE listings SET favorite=?, status=?, state_updated_at=? WHERE source=? AND external_id=?"
      );
      for (const s of states) update.run(+s.favorite, s.status, now, s.source, s.externalId);
    } else {
      const upsert = db.prepare(`INSERT INTO user_listing_states(user_id, listing_id, favorite, status, updated_at)
        SELECT ?, id, ?, ?, ? FROM listings WHERE source = ? AND external_id = ?
        ON CONFLICT(user_id, listing_id) DO UPDATE SET favorite = excluded.favorite,
          status = excluded.status, updated_at = excluded.updated_at`);
      for (const s of states) upsert.run(scope, +s.favorite, s.status, now, s.source, s.externalId);
    }
    saveNotificationSettings(db, file.notificationSettings, scope, now);
    return report;
  });
}
