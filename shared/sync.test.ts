import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATION_SETTINGS, type NotificationSettings } from "./notifications";
import {
  SYNC_MAX_LISTING_STATES,
  SYNC_MAX_WATCHLIST_TOMBSTONES,
  SYNC_MAX_WATCHLISTS,
  SYNC_SNAPSHOT_VERSION,
  canonicalJson,
  compareSyncVersion,
  emptySyncSnapshot,
  mergeSyncSnapshots,
  syncListingStateCanonical,
  syncWatchlistCanonical,
  syncWatchlistKey,
  validateSyncSnapshot,
  type SyncListingState,
  type SyncNotificationSettings,
  type SyncSnapshot,
  type SyncWatchlistRecord
} from "./sync";

const T = 1_800_000_000_000;

function watchlist(overrides: Partial<SyncWatchlistRecord> = {}): SyncWatchlistRecord {
  const query = overrides.query ?? "iphone 13";
  return {
    key: syncWatchlistKey(query),
    query,
    name: null,
    active: true,
    notify: true,
    minDiscountPct: null,
    createdAt: T,
    updatedAt: T,
    deleted: false,
    ...overrides
  };
}

function tombstone(query: string, updatedAt: number): SyncWatchlistRecord {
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

function state(overrides: Partial<SyncListingState> = {}): SyncListingState {
  return {
    source: "olx",
    externalId: "lot-1",
    favorite: false,
    status: "new",
    updatedAt: T,
    ...overrides
  };
}

function settings(
  patch: Partial<NotificationSettings> = {},
  updatedAt = T
): SyncNotificationSettings {
  return {
    settings: {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours },
      ...patch
    },
    updatedAt
  };
}

function snapshot(overrides: Partial<SyncSnapshot> = {}): SyncSnapshot {
  return {
    version: SYNC_SNAPSHOT_VERSION,
    watchlists: [],
    notificationSettings: settings(),
    listingStates: [],
    ...overrides
  };
}

describe("syncWatchlistKey и канонический JSON", () => {
  it("схлопывает пробелы и регистр в один ключ поиска", () => {
    expect(syncWatchlistKey("  iPhone   13 Pro ")).toBe("iphone 13 pro");
    expect(syncWatchlistKey("IPHONE 13 PRO")).toBe(syncWatchlistKey("iphone 13 pro"));
    expect(syncWatchlistKey("айфон\t13")).toBe("айфон 13");
  });

  it("сортирует ключи объектов рекурсивно и детерминированно", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}'
    );
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson([undefined])).toBe("[null]");
  });

  it("compareSyncVersion сравнивает время, затем каноническую запись", () => {
    const old = { updatedAt: 1, canonical: "zzz" };
    const fresh = { updatedAt: 2, canonical: "aaa" };
    expect(compareSyncVersion(fresh, old)).toBeGreaterThan(0);
    expect(compareSyncVersion(old, fresh)).toBeLessThan(0);
    expect(compareSyncVersion({ updatedAt: 2, canonical: "b" }, { updatedAt: 2, canonical: "a" })).toBeGreaterThan(0);
    expect(compareSyncVersion({ updatedAt: 2, canonical: "a" }, { updatedAt: 2, canonical: "a" })).toBe(0);
  });
});

describe("validateSyncSnapshot", () => {
  it("принимает пустой снимок и нормализует пробелы/регистр поиска", () => {
    const checked = validateSyncSnapshot(emptySyncSnapshot(0));
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.version).toBe(1);
    expect(checked.value.notificationSettings.settings).toEqual(DEFAULT_NOTIFICATION_SETTINGS);

    const withWatchlist = validateSyncSnapshot(
      snapshot({
        watchlists: [watchlist({ query: "  iPhone  13 ", name: "  мой  ", createdAt: 5, updatedAt: 9 })]
      })
    );
    expect(withWatchlist.ok).toBe(true);
    if (!withWatchlist.ok) return;
    expect(withWatchlist.value.watchlists[0]).toMatchObject({
      key: "iphone 13",
      query: "iPhone 13",
      name: "мой",
      createdAt: 5,
      updatedAt: 9
    });
  });

  it("отклоняет лишние поля, неверную версию и повторяющиеся ключи", () => {
    expect(validateSyncSnapshot({ ...snapshot(), extra: 1 }).ok).toBe(false);
    expect(validateSyncSnapshot({ ...snapshot(), version: 2 }).ok).toBe(false);
    expect(validateSyncSnapshot(null).ok).toBe(false);
    const badKey = validateSyncSnapshot(
      snapshot({ watchlists: [watchlist({ query: "iphone 13", key: "iphone 14" })] })
    );
    expect(badKey.ok).toBe(false);
    const duplicate = validateSyncSnapshot(
      snapshot({
        watchlists: [watchlist({ query: "iPhone 13" }), watchlist({ query: "  iphone   13 " })]
      })
    );
    expect(duplicate).toMatchObject({ ok: false });
    const badStatus = validateSyncSnapshot(
      snapshot({ listingStates: [{ ...state(), status: "unknown" } as unknown as SyncListingState] })
    );
    expect(badStatus.ok).toBe(false);
    const duplicateState = validateSyncSnapshot(
      snapshot({ listingStates: [state(), state({ favorite: true })] })
    );
    expect(duplicateState.ok).toBe(false);
  });

  it("требует стандартизированный tombstone и корректные границы полей", () => {
    expect(validateSyncSnapshot(snapshot({ watchlists: [tombstone("iphone 13", T)] })).ok).toBe(true);
    expect(
      validateSyncSnapshot(snapshot({ watchlists: [{ ...tombstone("iphone 13", T), name: "старое" }] })).ok
    ).toBe(false);
    expect(
      validateSyncSnapshot(snapshot({ watchlists: [{ ...tombstone("iphone 13", T), active: true }] })).ok
    ).toBe(false);
    expect(
      validateSyncSnapshot(snapshot({ watchlists: [watchlist({ updatedAt: T - 1, createdAt: T })] })).ok
    ).toBe(false);
    expect(validateSyncSnapshot(snapshot({ watchlists: [watchlist({ name: "[object Object]" })] })).ok).toBe(false);
    expect(validateSyncSnapshot(snapshot({ watchlists: [watchlist({ query: "a".repeat(241) })] })).ok).toBe(false);
    expect(validateSyncSnapshot(snapshot({ watchlists: [watchlist({ minDiscountPct: 101 })] })).ok).toBe(false);
    expect(validateSyncSnapshot(snapshot({ watchlists: [watchlist({ createdAt: -1 })] })).ok).toBe(false);
    expect(validateSyncSnapshot(snapshot({ listingStates: [state({ externalId: "" })] })).ok).toBe(false);
    expect(validateSyncSnapshot(snapshot({ listingStates: [state({ source: "other" as "olx" })] })).ok).toBe(false);
  });

  it("проверяет вложенные настройки уведомлений", () => {
    const good = validateSyncSnapshot(snapshot({ notificationSettings: settings({ filter: "deals" }) }));
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value.notificationSettings.settings.filter).toBe("deals");

    const extra = snapshot();
    (extra.notificationSettings.settings as unknown as Record<string, unknown>).extra = true;
    expect(validateSyncSnapshot(extra).ok).toBe(false);

    const badQuiet = snapshot();
    (badQuiet.notificationSettings.settings.quietHours as unknown as Record<string, unknown>).extra = true;
    expect(validateSyncSnapshot(badQuiet).ok).toBe(false);

    const badRange = snapshot({ notificationSettings: settings({ digestMinutes: 0 }) });
    expect(validateSyncSnapshot(badRange).ok).toBe(false);

    expect(validateSyncSnapshot(snapshot({ notificationSettings: { ...settings(), updatedAt: -5 } })).ok).toBe(false);
  });

  it("принимает старый снимок настроек без city и нормализует город", () => {
    const legacySettings: Record<string, unknown> = {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours },
      filter: "deals"
    };
    delete legacySettings.city;
    const legacy = validateSyncSnapshot(snapshot({
      notificationSettings: { settings: legacySettings as unknown as NotificationSettings, updatedAt: T }
    }));
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.value.notificationSettings.settings.city).toBeNull();
      expect(legacy.value.notificationSettings.settings.filter).toBe("deals");
    }

    const withCity = validateSyncSnapshot(snapshot({
      notificationSettings: settings({ city: "Алма-Ата" })
    }));
    expect(withCity.ok).toBe(true);
    if (withCity.ok) expect(withCity.value.notificationSettings.settings.city).toBe("Алматы");

    const badCity = validateSyncSnapshot(snapshot({
      notificationSettings: settings({ city: "Неизвестный город" })
    }));
    expect(badCity.ok).toBe(false);

    const extraWithCity = snapshot();
    (extraWithCity.notificationSettings.settings as unknown as Record<string, unknown>).extra = true;
    expect(validateSyncSnapshot(extraWithCity).ok).toBe(false);
  });

  it("соблюдает лимиты записей: поиски, удаления, отметки объявлений", () => {
    const tooManyWatchlists = Array.from({ length: SYNC_MAX_WATCHLISTS + 1 }, (_, i) =>
      watchlist({ query: `поиск ${i}` })
    );
    expect(validateSyncSnapshot(snapshot({ watchlists: tooManyWatchlists })).ok).toBe(false);

    const tooManyTombstones = Array.from({ length: SYNC_MAX_WATCHLIST_TOMBSTONES + 1 }, (_, i) =>
      tombstone(`удалённый ${i}`, T)
    );
    expect(validateSyncSnapshot(snapshot({ watchlists: tooManyTombstones })).ok).toBe(false);

    const tooManyStates = Array.from({ length: SYNC_MAX_LISTING_STATES + 1 }, (_, i) =>
      state({ externalId: `lot-${i}` })
    );
    expect(validateSyncSnapshot(snapshot({ listingStates: tooManyStates })).ok).toBe(false);
  });
});

describe("mergeSyncSnapshots", () => {
  it("выбирает более свежую запись по updatedAt и не зависит от порядка аргументов", () => {
    const oldRecord = watchlist({ query: "iphone 13", name: "старое", updatedAt: T });
    const newRecord = watchlist({ query: "iphone 13", name: "новое", updatedAt: T + 100 });
    const a = snapshot({ watchlists: [oldRecord] });
    const b = snapshot({ watchlists: [newRecord] });

    for (const merged of [mergeSyncSnapshots(a, b), mergeSyncSnapshots(b, a)]) {
      expect(merged.watchlists).toHaveLength(1);
      expect(merged.watchlists[0]).toMatchObject({ name: "новое", updatedAt: T + 100 });
    }
  });

  it("разрешает ничью по канонической записи детерминированно", () => {
    const first = watchlist({ query: "iphone 13", name: "Альфа", updatedAt: T });
    const second = watchlist({ query: "iphone 13", name: "Бета", updatedAt: T });
    const expected = syncWatchlistCanonical(first) >= syncWatchlistCanonical(second) ? first : second;

    const a = snapshot({ watchlists: [first] });
    const b = snapshot({ watchlists: [second] });
    const m1 = mergeSyncSnapshots(a, b);
    const m2 = mergeSyncSnapshots(b, a);
    expect(m1.watchlists).toEqual(m2.watchlists);
    expect(m1.watchlists[0].name).toBe(expected.name);

    const settingsA = snapshot({ notificationSettings: settings({ filter: "deals" }, T) });
    const settingsB = snapshot({ notificationSettings: settings({ filter: "all" }, T) });
    const mergedSettings1 = mergeSyncSnapshots(settingsA, settingsB);
    const mergedSettings2 = mergeSyncSnapshots(settingsB, settingsA);
    expect(mergedSettings1.notificationSettings).toEqual(mergedSettings2.notificationSettings);
  });

  it("удаление побеждает более старую живую запись, а новое создание воскрешает поиск", () => {
    const live = watchlist({ query: "ноутбук", updatedAt: T });
    const removed = tombstone("ноутбук", T + 10);
    expect(mergeSyncSnapshots(snapshot({ watchlists: [live] }), snapshot({ watchlists: [removed] })).watchlists)
      .toEqual([removed]);

    const recreated = watchlist({ query: "ноутбук", name: "снова", updatedAt: T + 20 });
    const merged = mergeSyncSnapshots(snapshot({ watchlists: [removed] }), snapshot({ watchlists: [recreated] }));
    expect(merged.watchlists).toEqual([recreated]);
  });

  it("сливает отметки объявлений по (source, externalId) и настройки по времени", () => {
    const local = snapshot({
      watchlists: [watchlist({ query: "iphone 13" })],
      listingStates: [state({ favorite: true, updatedAt: T })],
      notificationSettings: settings({ enabled: false }, T + 50)
    });
    const remote = snapshot({
      watchlists: [watchlist({ query: "ноутбук" })],
      listingStates: [
        state({ favorite: false, status: "contacted", updatedAt: T + 5 }),
        state({ source: "demo", externalId: "demo-1", favorite: true, updatedAt: T })
      ],
      notificationSettings: settings({ enabled: true, filter: "deals" }, T)
    });
    const merged = mergeSyncSnapshots(local, remote);
    expect(merged.watchlists.map((w) => w.query).sort()).toEqual(["iphone 13", "ноутбук"]);
    expect(merged.listingStates).toEqual([
      { source: "demo", externalId: "demo-1", favorite: true, status: "new", updatedAt: T },
      { source: "olx", externalId: "lot-1", favorite: false, status: "contacted", updatedAt: T + 5 }
    ]);
    expect(merged.notificationSettings.updatedAt).toBe(T + 50);
    expect(merged.notificationSettings.settings.enabled).toBe(false);

    // Ничья по времени у отметок решается канонической записью.
    const tieA = snapshot({ listingStates: [state({ source: "olx", externalId: "lot-1", favorite: true, updatedAt: T })] });
    const tieB = snapshot({ listingStates: [state({ source: "olx", externalId: "lot-1", favorite: false, updatedAt: T })] });
    const canonicalA = syncListingStateCanonical(tieA.listingStates[0]);
    const canonicalB = syncListingStateCanonical(tieB.listingStates[0]);
    const expectedFavorite = canonicalA >= canonicalB ? true : false;
    expect(mergeSyncSnapshots(tieA, tieB).listingStates[0].favorite).toBe(expectedFavorite);
    expect(mergeSyncSnapshots(tieB, tieA).listingStates[0].favorite).toBe(expectedFavorite);
  });

  it("ограничивает число записей после слияния и оставляет самые свежие tombstone", () => {
    const localWatchlists = Array.from({ length: 150 }, (_, i) =>
      watchlist({ query: `поиск ${i}`, updatedAt: T + i })
    );
    const remoteTombstones = Array.from({ length: 70 }, (_, i) => tombstone(`удалённый ${i}`, T + i));
    const merged = mergeSyncSnapshots(
      snapshot({ watchlists: localWatchlists }),
      snapshot({ watchlists: remoteTombstones })
    );
    expect(merged.watchlists).toHaveLength(SYNC_MAX_WATCHLISTS);
    const deleted = merged.watchlists.filter((w) => w.deleted);
    expect(deleted).toHaveLength(SYNC_MAX_WATCHLISTS - 150);
    expect(deleted.every((w) => w.updatedAt >= T + 20)).toBe(true);

    const moreWatchlists = Array.from({ length: 210 }, (_, i) =>
      watchlist({ query: `поиск ${i}`, updatedAt: T + i })
    );
    const pruned = mergeSyncSnapshots(snapshot({ watchlists: moreWatchlists }), emptySyncSnapshot());
    expect(pruned.watchlists).toHaveLength(SYNC_MAX_WATCHLISTS);
    // Внутренние лимиты не дают вернуть невалидный снимок.
    expect(validateSyncSnapshot(pruned).ok).toBe(true);
  });
});
