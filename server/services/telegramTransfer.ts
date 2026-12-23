import { DEFAULT_NOTIFICATION_SETTINGS, mergeNotificationSettings } from "../../shared/notifications";
import { TELEGRAM_TRANSFER_MAX_BYTES, type TelegramTransferFile } from "../../shared/telegram";
import { type Db, withTransaction } from "../db";
import { parseQuery } from "../domain/normalize";
import { getNotificationSettings, saveNotificationSettings } from "./notifications";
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

export function exportTelegramTransfer(db: Db, mode: Mode, now = Date.now()): TelegramTransferFile {
  const watchlists = db.prepare(`SELECT query, name, active, notify, min_discount_pct AS minDiscountPct
    FROM watchlists ORDER BY id`).all().map(w => ({ ...w, active: !!w.active, notify: !!w.notify }));
  const listingStates = db.prepare(`SELECT source, external_id AS externalId, favorite, status FROM listings
    WHERE source=? AND (favorite=1 OR status!='new') ORDER BY external_id LIMIT 20000`)
    .all(mode).map(s => ({ ...s, favorite: !!s.favorite }));
  return validateTelegramTransfer({
    format: "sweep-transfer", version: 1, exportedAt: now, mode, watchlists,
    notificationSettings: getNotificationSettings(db), listingStates
  }, mode);
}

function key(query: string) {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

function plan(db: Db, file: TelegramTransferFile) {
  const known = new Set(db.prepare("SELECT query FROM watchlists").all().map(row => key(String(row.query))));
  const additions = file.watchlists.filter(w => {
    const normalized = key(w.query);
    if (known.has(normalized)) return false;
    known.add(normalized);
    return true;
  });
  const count = db.prepare("SELECT count(*) AS total FROM watchlists").get();
  check(Number(count?.total) + additions.length <= MAX_WATCHLISTS);
  const find = db.prepare("SELECT 1 FROM listings WHERE source=? AND external_id=?");
  const states = file.listingStates.filter(s => find.get(s.source, s.externalId));
  const report = {
    watchlistsAdded: additions.length, watchlistsSkipped: file.watchlists.length - additions.length,
    listingStatesApplied: states.length, listingStatesSkipped: file.listingStates.length - states.length
  };
  return { additions, states, report };
}

export function previewTelegramTransfer(db: Db, raw: unknown, mode: Mode) {
  return plan(db, validateTelegramTransfer(raw, mode)).report;
}

export function importTelegramTransfer(db: Db, raw: unknown, mode: Mode, now = Date.now()) {
  const file = validateTelegramTransfer(raw, mode);
  return withTransaction(db, () => {
    const { additions, states, report } = plan(db, file);
    // Прямое создание без ретро-проверки и пополнения очереди.
    const insert = db.prepare(`INSERT INTO watchlists(query,name,parsed_json,active,notify,min_discount_pct,created_at,matches_total)
      VALUES(?,?,?,?,?,?,?,0)`);
    for (const w of additions) {
      insert.run(w.query, w.name, JSON.stringify(parseQuery(w.query)), +w.active, +w.notify, w.minDiscountPct, now);
    }
    const update = db.prepare("UPDATE listings SET favorite=?, status=? WHERE source=? AND external_id=?");
    for (const s of states) update.run(+s.favorite, s.status, s.source, s.externalId);
    saveNotificationSettings(db, file.notificationSettings);
    return report;
  });
}
