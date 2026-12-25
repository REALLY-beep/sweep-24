import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATION_SETTINGS, type NotificationSettings } from "../../shared/notifications";
import {
  SYNC_MAX_BYTES,
  SYNC_MAX_WATCHLIST_TOMBSTONES,
  SYNC_MAX_WATCHLISTS,
  SYNC_SNAPSHOT_VERSION,
  emptySyncSnapshot,
  mergeSyncSnapshots,
  syncWatchlistKey,
  type SyncListingState,
  type SyncSnapshot,
  type SyncWatchlistRecord
} from "../../shared/sync";
import { getMeta, openDb, type Db } from "../db";
import {
  getNotificationSettings,
  getNotificationSettingsUpdatedAt,
  patchNotificationSettings,
  saveNotificationSettings
} from "./notifications";
import { DEFAULT_PROFILE_ID } from "./profiles";
import { createWatchlist, deleteWatchlist, updateWatchlist } from "./queries";
import {
  SyncValidationError,
  applySyncSnapshot,
  bumpSyncRevision,
  exportSyncSnapshot,
  getSyncRevision,
  mergeAndApplySyncSnapshot,
  parseSyncSnapshot
} from "./sync";

const NOW = 1_800_000_000_000;

function insertListing(db: Db, id: string, opts: { source?: "demo" | "olx"; externalId?: string } = {}) {
  const source = opts.source ?? "olx";
  const externalId = opts.externalId ?? id;
  db.prepare(
    `INSERT INTO listings(id, source, external_id, url, title, description, price, city, condition,
       seller_name, posted_at, caught_at, latency_ms, valuation_json, created_at, favorite)
     VALUES (?, ?, ?, ?, ?, '', ?, 'Алматы', 'good', 'Продавец', ?, ?, 0, '{}', ?, 0)`
  ).run(
    id, source, externalId, `https://www.olx.kz/d/${externalId}`, `Товар ${id}`, 150_000,
    NOW - 5000, NOW - 1000, NOW
  );
}

function liveRecord(overrides: Partial<SyncWatchlistRecord> = {}): SyncWatchlistRecord {
  const query = overrides.query ?? "iphone 13";
  return {
    key: syncWatchlistKey(query),
    query,
    name: null,
    active: true,
    notify: true,
    minDiscountPct: null,
    createdAt: NOW,
    updatedAt: NOW,
    deleted: false,
    ...overrides
  };
}

function tombstoneRecord(query: string, updatedAt: number): SyncWatchlistRecord {
  return {
    key: syncWatchlistKey(query),
    query,
    name: null,
    active: false,
    notify: false,
    minDiscountPct: null,
    createdAt: updatedAt,
    updatedAt,
    deleted: true
  };
}

function snapshot(overrides: Partial<SyncSnapshot> = {}): SyncSnapshot {
  return { ...emptySyncSnapshot(NOW), ...overrides };
}

function settingsWith(patch: Partial<NotificationSettings>, updatedAt: number) {
  return {
    settings: { ...DEFAULT_NOTIFICATION_SETTINGS, quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours }, ...patch },
    updatedAt
  };
}

function insertRawWatchlist(
  db: Db,
  query: string,
  opts: { userId?: string; updatedAt: number; createdAt?: number; name?: string | null }
) {
  db.prepare(
    `INSERT INTO watchlists(user_id, query, name, parsed_json, active, notify, min_discount_pct,
       created_at, matches_total, updated_at)
     VALUES (?, ?, ?, '{}', 1, 1, NULL, ?, 0, ?)`
  ).run(opts.userId ?? DEFAULT_PROFILE_ID, query, opts.name ?? null, opts.createdAt ?? opts.updatedAt, opts.updatedAt);
}

describe("Экспорт снимка синхронизации", () => {
  it("экспортирует поиски, настройки и отметки объявлений выбранного профиля", () => {
    const db = openDb(":memory:");
    const created = createWatchlist(db, "iphone 13", NOW, { name: "Айфон" });
    if (!created.ok) throw new Error(created.error);
    patchNotificationSettings(db, { filter: "deals", minPrice: 50_000 }, undefined, NOW + 10);
    insertListing(db, "lot-1");
    db.prepare(
      "UPDATE listings SET favorite = 1, status = 'contacted', state_updated_at = ? WHERE id = 'lot-1'"
    ).run(NOW + 20);

    // Второй пользователь со своими данными не должен попасть в снимок владельца.
    createWatchlist(db, "ноутбук", NOW, {}, "43");
    patchNotificationSettings(db, { enabled: false }, "43", NOW + 30);
    insertListing(db, "lot-2");
    db.prepare(
      `INSERT INTO user_listing_states(user_id, listing_id, favorite, status, updated_at)
       VALUES ('43', 'lot-2', 1, 'bought', ?)`
    ).run(NOW + 40);

    const owner = exportSyncSnapshot(db, undefined);
    expect(owner.watchlists).toEqual([
      {
        key: "iphone 13",
        query: "iphone 13",
        name: "Айфон",
        active: true,
        notify: true,
        minDiscountPct: null,
        createdAt: NOW,
        updatedAt: NOW,
        deleted: false
      }
    ]);
    expect(owner.notificationSettings).toEqual(settingsWith({ filter: "deals", minPrice: 50_000 }, NOW + 10));
    expect(owner.listingStates).toEqual([
      { source: "olx", externalId: "lot-1", favorite: true, status: "contacted", updatedAt: NOW + 20 }
    ]);
    expect(JSON.stringify(owner)).not.toContain("ноутбук");

    const friend = exportSyncSnapshot(db, "43");
    expect(friend.watchlists.map((w) => w.query)).toEqual(["ноутбук"]);
    expect(friend.notificationSettings.settings.enabled).toBe(false);
    expect(friend.notificationSettings.updatedAt).toBe(NOW + 30);
    expect(friend.listingStates).toEqual([
      { source: "olx", externalId: "lot-2", favorite: true, status: "bought", updatedAt: NOW + 40 }
    ]);
  });

  it("отражает удаление поиска как tombstone и снимает его при повторном создании/изменении", () => {
    const db = openDb(":memory:");
    const created = createWatchlist(db, "iPhone 13", NOW);
    if (!created.ok) throw new Error(created.error);
    const id = created.data.watchlist.id;

    expect(deleteWatchlist(db, id, undefined, NOW + 100)).toBe(true);
    const afterDelete = exportSyncSnapshot(db, undefined);
    expect(afterDelete.watchlists).toEqual([tombstoneRecord("iPhone 13", NOW + 100)]);
    const tombstone = db.prepare("SELECT query, updated_at AS updatedAt FROM watchlist_tombstones").get();
    expect(tombstone).toEqual({ query: "iPhone 13", updatedAt: NOW + 100 });

    const recreated = createWatchlist(db, "iphone 13", NOW + 200);
    if (!recreated.ok) throw new Error(recreated.error);
    const afterCreate = exportSyncSnapshot(db, undefined);
    expect(afterCreate.watchlists).toMatchObject([{ query: "iphone 13", deleted: false, updatedAt: NOW + 200 }]);

    deleteWatchlist(db, recreated.data.watchlist.id, undefined, NOW + 300);
    expect(updateWatchlist(db, recreated.data.watchlist.id, { name: "нечего" }, undefined, NOW + 400)).toBe(false);
    const alive = createWatchlist(db, "ноутбук", NOW + 500);
    if (!alive.ok) throw new Error(alive.error);
    expect(db.prepare("SELECT COUNT(*) AS n FROM watchlist_tombstones").get()).toEqual({ n: 1 });
    expect(updateWatchlist(db, alive.data.watchlist.id, { name: "Ноут" }, undefined, NOW + 600)).toBe(true);
    const exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists.find((w) => w.query === "ноутбук")).toMatchObject({
      name: "Ноут",
      deleted: false,
      updatedAt: NOW + 600
    });
    expect(exported.watchlists.find((w) => w.query === "iphone 13")).toMatchObject({
      deleted: true,
      updatedAt: NOW + 300
    });
  });

  it("не экспортирует больше 200 поисков: остаются самые свежие", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < SYNC_MAX_WATCHLISTS + 5; i++) {
      insertRawWatchlist(db, `поиск ${i}`, { updatedAt: NOW + i, createdAt: NOW });
    }
    const exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists).toHaveLength(SYNC_MAX_WATCHLISTS);
    const queries = new Set(exported.watchlists.map((w) => w.query));
    expect(queries.has("поиск 204")).toBe(true);
    expect(queries.has("поиск 5")).toBe(true);
    expect(queries.has("поиск 4")).toBe(false);
    expect(queries.has("поиск 0")).toBe(false);
  });

  it("делит лимит 200 между поисками и tombstone, оставляя свежие удаления", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 190; i++) {
      insertRawWatchlist(db, `живой ${i}`, { updatedAt: NOW + i });
    }
    for (let i = 0; i < 60; i++) {
      db.prepare(
        "INSERT INTO watchlist_tombstones(user_id, key, query, updated_at) VALUES (?, ?, ?, ?)"
      ).run(DEFAULT_PROFILE_ID, `удалённый ${i}`, `удалённый ${i}`, NOW + i);
    }
    const exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists).toHaveLength(SYNC_MAX_WATCHLISTS);
    const deleted = exported.watchlists.filter((w) => w.deleted);
    expect(deleted).toHaveLength(10);
    expect(deleted.map((w) => w.updatedAt).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 10 }, (_, i) => NOW + 50 + i)
    );
  });

  it("не даёт устаревшему tombstone скрыть более свежий поиск", () => {
    const db = openDb(":memory:");
    const created = createWatchlist(db, "iphone 13", NOW + 100);
    if (!created.ok) throw new Error(created.error);
    db.prepare("INSERT INTO watchlist_tombstones(user_id, key, query, updated_at) VALUES (?, ?, ?, ?)")
      .run(DEFAULT_PROFILE_ID, syncWatchlistKey("iphone 13"), "iphone 13", NOW);
    const exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists).toMatchObject([{ deleted: false, updatedAt: NOW + 100 }]);
  });

  it("не включает в снимок отметки объявлений, у которых не задано время изменения", () => {
    const db = openDb(":memory:");
    insertListing(db, "lot-untouched");
    db.prepare("INSERT INTO listings(id, source, external_id, url, title, description, price, city, condition, seller_name, posted_at, caught_at, latency_ms, valuation_json, created_at) VALUES ('lot-demo', 'demo', 'demo-1', 'https://example.test/demo-1', 'Демо', '', 100, 'Алматы', 'good', 'Продавец', ?, ?, 0, '{}', ?)")
      .run(NOW - 5000, NOW - 1000, NOW);
    db.prepare("UPDATE listings SET favorite = 1, state_updated_at = ? WHERE id = 'lot-demo'").run(NOW + 5);
    const exported = exportSyncSnapshot(db, undefined);
    expect(exported.listingStates).toEqual([
      { source: "demo", externalId: "demo-1", favorite: true, status: "new", updatedAt: NOW + 5 }
    ]);
  });
});

describe("Применение снимка синхронизации (LWW)", () => {
  it("более новая запись поиска побеждает, а более старая не перезаписывает локальную", () => {
    const db = openDb(":memory:");
    const created = createWatchlist(db, "iphone 13", NOW, { name: "Старое" });
    if (!created.ok) throw new Error(created.error);

    applySyncSnapshot(
      db,
      snapshot({ watchlists: [liveRecord({ query: "iphone 13", name: "Свежее", updatedAt: NOW + 100 })] }),
      undefined,
      NOW + 100
    );
    let exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists).toMatchObject([{ query: "iphone 13", name: "Свежее", updatedAt: NOW + 100 }]);

    applySyncSnapshot(
      db,
      snapshot({ watchlists: [liveRecord({ query: "iphone 13", name: "Устаревшее", updatedAt: NOW + 50 })] }),
      undefined,
      NOW + 200
    );
    exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists).toHaveLength(1);
    expect(exported.watchlists[0]).toMatchObject({ name: "Свежее", updatedAt: NOW + 100 });
  });

  it("создаёт новые поиски и удаляет их по более свежему tombstone, не воскрешая старым снимком", () => {
    const db = openDb(":memory:");
    const created = createWatchlist(db, "ноутбук", NOW);
    if (!created.ok) throw new Error(created.error);
    const watchlistId = created.data.watchlist.id;
    insertListing(db, "lot-1");
    db.prepare("INSERT INTO alerts(listing_id, watchlist_id, created_at) VALUES ('lot-1', ?, ?)")
      .run(watchlistId, NOW);

    applySyncSnapshot(
      db,
      snapshot({
        watchlists: [
          liveRecord({ query: "playstation 5", name: "PS5", updatedAt: NOW + 10 }),
          tombstoneRecord("ноутбук", NOW + 100)
        ]
      }),
      undefined,
      NOW + 100
    );
    let exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists.map((w) => `${w.query}:${w.deleted}`).sort()).toEqual([
      "playstation 5:false",
      "ноутбук:true"
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM watchlists WHERE id = ?").get(watchlistId)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM alerts").get()).toEqual({ n: 0 });

    // Старая живая версия не воскрешает удалённый поиск.
    applySyncSnapshot(
      db,
      snapshot({ watchlists: [liveRecord({ query: "ноутбук", updatedAt: NOW + 50 })] }),
      undefined,
      NOW + 150
    );
    exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists.find((w) => w.query === "ноутбук")).toMatchObject({ deleted: true, updatedAt: NOW + 100 });

    // Новая живая версия воскрешает поиск и убирает tombstone.
    applySyncSnapshot(
      db,
      snapshot({ watchlists: [liveRecord({ query: "ноутбук", name: "Возврат", updatedAt: NOW + 200 })] }),
      undefined,
      NOW + 200
    );
    exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists.find((w) => w.query === "ноутбук")).toMatchObject({
      name: "Возврат",
      deleted: false,
      updatedAt: NOW + 200
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM watchlist_tombstones").get()).toEqual({ n: 0 });
  });

  it("настройки уведомлений применяются только если входящие не старше локальных", () => {
    const db = openDb(":memory:");
    saveNotificationSettings(
      db,
      { ...DEFAULT_NOTIFICATION_SETTINGS, filter: "deals" },
      undefined,
      NOW + 100
    );
    applySyncSnapshot(
      db,
      snapshot({ notificationSettings: settingsWith({ enabled: false, filter: "all" }, NOW + 50) }),
      undefined,
      NOW + 150
    );
    expect(getNotificationSettings(db)).toMatchObject({ enabled: true, filter: "deals" });
    expect(getNotificationSettingsUpdatedAt(db)).toBe(NOW + 100);

    applySyncSnapshot(
      db,
      snapshot({ notificationSettings: settingsWith({ enabled: false, filter: "all" }, NOW + 200) }),
      undefined,
      NOW + 200
    );
    expect(getNotificationSettings(db)).toMatchObject({ enabled: false, filter: "all" });
    expect(getNotificationSettingsUpdatedAt(db)).toBe(NOW + 200);
  });

  it("применяет отметки объявлений владельца и персонального пользователя независимо", () => {
    const db = openDb(":memory:");
    insertListing(db, "lot-1");
    insertListing(db, "lot-2");

    const ownerStates: SyncListingState[] = [
      { source: "olx", externalId: "lot-1", favorite: true, status: "contacted", updatedAt: NOW + 10 },
      { source: "olx", externalId: "missing", favorite: true, status: "bought", updatedAt: NOW + 20 }
    ];
    applySyncSnapshot(db, snapshot({ listingStates: ownerStates }), undefined, NOW + 10);
    let row = db.prepare("SELECT favorite, status, state_updated_at AS updatedAt FROM listings WHERE id = 'lot-1'")
      .get() as { favorite: number; status: string; updatedAt: number | null };
    expect(row).toEqual({ favorite: 1, status: "contacted", updatedAt: NOW + 10 });

    // Более старая отметка не откатывает состояние.
    applySyncSnapshot(
      db,
      snapshot({
        listingStates: [
          { source: "olx", externalId: "lot-1", favorite: false, status: "new", updatedAt: NOW + 5 }
        ]
      }),
      undefined,
      NOW + 20
    );
    row = db.prepare("SELECT favorite, status, state_updated_at AS updatedAt FROM listings WHERE id = 'lot-1'")
      .get() as { favorite: number; status: string; updatedAt: number | null };
    expect(row).toEqual({ favorite: 1, status: "contacted", updatedAt: NOW + 10 });

    // Персональный пользователь: состояние пишется в user_listing_states только для существующего лота.
    applySyncSnapshot(
      db,
      snapshot({
        listingStates: [
          { source: "olx", externalId: "lot-2", favorite: true, status: "bought", updatedAt: NOW + 30 },
          { source: "olx", externalId: "missing", favorite: true, status: "bought", updatedAt: NOW + 30 }
        ]
      }),
      "43",
      NOW + 30
    );
    const personal = db.prepare(
      "SELECT listing_id AS listingId, favorite, status, updated_at AS updatedAt FROM user_listing_states WHERE user_id = '43'"
    ).all();
    expect(personal).toEqual([{ listingId: "lot-2", favorite: 1, status: "bought", updatedAt: NOW + 30 }]);

    // Более старая персональная отметка не перезаписывает.
    applySyncSnapshot(
      db,
      snapshot({
        listingStates: [
          { source: "olx", externalId: "lot-2", favorite: false, status: "new", updatedAt: NOW + 20 }
        ]
      }),
      "43",
      NOW + 40
    );
    const stillPersonal = db.prepare(
      "SELECT favorite, status, updated_at AS updatedAt FROM user_listing_states WHERE user_id = '43'"
    ).get();
    expect(stillPersonal).toEqual({ favorite: 1, status: "bought", updatedAt: NOW + 30 });

    // Владелец не видит персональную отметку и наоборот.
    expect(exportSyncSnapshot(db, undefined).listingStates.map((s) => s.externalId)).toEqual(["lot-1"]);
    expect(exportSyncSnapshot(db, "43").listingStates.map((s) => s.externalId)).toEqual(["lot-2"]);
    // И отметки владельца не попали в персональную таблицу.
    expect(db.prepare("SELECT COUNT(*) AS n FROM user_listing_states").get()).toEqual({ n: 1 });
  });

  it("ограничивает число сохраняемых tombstone после применения снимка", () => {
    const db = openDb(":memory:");
    const tombstones = Array.from({ length: SYNC_MAX_WATCHLIST_TOMBSTONES + 10 }, (_, i) =>
      tombstoneRecord(`удалённый ${i}`, NOW + i)
    );
    applySyncSnapshot(db, snapshot({ watchlists: tombstones }), undefined, NOW);
    const count = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM watchlist_tombstones").get() as { n: number }).n
    );
    expect(count).toBe(SYNC_MAX_WATCHLIST_TOMBSTONES);
    const exported = exportSyncSnapshot(db, undefined);
    expect(exported.watchlists).toHaveLength(SYNC_MAX_WATCHLIST_TOMBSTONES);
    expect(exported.watchlists.some((w) => w.query === "удалённый 0")).toBe(false);
    expect(exported.watchlists.some((w) => w.query === `удалённый ${SYNC_MAX_WATCHLIST_TOMBSTONES + 9}`)).toBe(true);
  });
});

describe("mergeAndApplySyncSnapshot, ревизии и разбор входящего снимка", () => {
  it("сливает локальные и входящие данные, поднимает ревизию только своего профиля", () => {
    const db = openDb(":memory:");
    const local = createWatchlist(db, "iphone 13", NOW);
    if (!local.ok) throw new Error(local.error);
    const friendWatchlist = createWatchlist(db, "наушники", NOW, {}, "43");
    if (!friendWatchlist.ok) throw new Error(friendWatchlist.error);

    expect(getSyncRevision(db)).toBe(0);
    expect(getSyncRevision(db, "43")).toBe(0);

    const incoming = snapshot({
      watchlists: [liveRecord({ query: "ноутбук", name: "Ноут", updatedAt: NOW + 50 })],
      notificationSettings: settingsWith({ filter: "deals" }, NOW + 50)
    });
    const first = mergeAndApplySyncSnapshot(db, incoming, undefined, NOW + 60);
    expect(first.revision).toBe(1);
    expect(first.snapshot.watchlists.map((w) => w.query).sort()).toEqual(["iphone 13", "ноутбук"]);
    expect(first.snapshot.notificationSettings.settings.filter).toBe("deals");
    expect(first.snapshot.notificationSettings.updatedAt).toBe(NOW + 50);
    expect(getSyncRevision(db)).toBe(1);
    expect(getSyncRevision(db, "43")).toBe(0);

    // Остальные пользователи не затронуты.
    expect(exportSyncSnapshot(db, "43").watchlists.map((w) => w.query)).toEqual(["наушники"]);
    expect(getNotificationSettings(db, "43").filter).toBe("all");

    const second = mergeAndApplySyncSnapshot(db, snapshot({ watchlists: [] }), "43", NOW + 70);
    expect(second.revision).toBe(1);
    expect(getSyncRevision(db, "43")).toBe(1);
    expect(getSyncRevision(db)).toBe(1);

    expect(bumpSyncRevision(db, "43")).toBe(2);
    expect(getMeta(db, "sync_server_revision")).toBe("1");
    expect(getMeta(db, "sync_server_revision:43")).toBe("2");
  });

  it("слияние идемпотентно: повторный тот же снимок не меняет набор данных", () => {
    const db = openDb(":memory:");
    const incoming = snapshot({
      watchlists: [
        liveRecord({ query: "iphone 13", updatedAt: NOW + 10 }),
        tombstoneRecord("старый поиск", NOW + 20)
      ],
      listingStates: [{ source: "olx", externalId: "lot-1", favorite: true, status: "new", updatedAt: NOW + 30 }]
    });
    insertListing(db, "lot-1");
    mergeAndApplySyncSnapshot(db, incoming, undefined, NOW + 40);
    const before = exportSyncSnapshot(db, undefined);
    const again = mergeAndApplySyncSnapshot(db, incoming, undefined, NOW + 50);
    expect(again.revision).toBe(2);
    expect(exportSyncSnapshot(db, undefined)).toEqual(before);
    expect(again.snapshot).toEqual(mergeSyncSnapshots(before, incoming));
  });

  it("parseSyncSnapshot проверяет формат и байтовый лимит 2 МиБ", () => {
    const parsed = parseSyncSnapshot(emptySyncSnapshot(0));
    expect(parsed.version).toBe(SYNC_SNAPSHOT_VERSION);

    for (const bad of [null, [], "text", 42]) {
      expect(() => parseSyncSnapshot(bad)).toThrowError(SyncValidationError);
    }
    const tooBig = { version: 1, padding: "x".repeat(SYNC_MAX_BYTES + 10) };
    let error: unknown;
    try {
      parseSyncSnapshot(tooBig);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SyncValidationError);
    expect((error as Error).message).toContain("2 МиБ");

    expect(() => parseSyncSnapshot({ version: 1, watchlists: [], listingStates: [] })).toThrowError(
      SyncValidationError
    );
    // После нормализации кириллица/пробелы не должны превышать лимит незаметно.
    expect(parseSyncSnapshot(exportSyncSnapshot(openDb(":memory:"), undefined)).version).toBe(1);
  });
});
