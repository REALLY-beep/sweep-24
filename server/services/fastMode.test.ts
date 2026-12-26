import { describe, expect, it } from "vitest";
import { getMeta, openDb } from "../db";
import {
  FAST_MODE_META_KEY,
  envFastModeDefault,
  getFastModeState,
  isFastModeEffective,
  isFastModeEnabled,
  setFastModeEnabled
} from "./fastMode";
import { activateSubscription, expireSubscriptionNow } from "./subscriptions";

const NOW = 1_800_000_000_000;

describe("fast-режим: настройка", () => {
  it("по умолчанию выключен, переменная OLX_FAST_MODE включает его", () => {
    const db = openDb(":memory:");
    try {
      expect(envFastModeDefault({})).toBe(false);
      for (const raw of ["1", "true", "YES", "on", " On "]) {
        expect(envFastModeDefault({ OLX_FAST_MODE: raw })).toBe(true);
      }
      for (const raw of ["0", "false", "no", "off", ""]) {
        expect(envFastModeDefault({ OLX_FAST_MODE: raw })).toBe(false);
      }
      expect(isFastModeEnabled(db, {})).toBe(false);
      expect(isFastModeEnabled(db, { OLX_FAST_MODE: "1" })).toBe(true);
      // Сырая настройка включена, но без активной подписки fast-режим не эффективен.
      expect(getFastModeState(db, { OLX_FAST_MODE: "1" }, undefined, NOW)).toEqual({ enabled: false });
    } finally {
      db.close();
    }
  });

  it("сохранённое значение в meta важнее переменной окружения", () => {
    const db = openDb(":memory:");
    try {
      setFastModeEnabled(db, true);
      expect(getMeta(db, FAST_MODE_META_KEY)).toBe("1");
      expect(isFastModeEnabled(db, { OLX_FAST_MODE: "0" })).toBe(true);

      setFastModeEnabled(db, false);
      expect(getMeta(db, FAST_MODE_META_KEY)).toBe("0");
      expect(isFastModeEnabled(db, { OLX_FAST_MODE: "1" })).toBe(false);
      expect(getFastModeState(db, { OLX_FAST_MODE: "1" }, undefined, NOW)).toEqual({ enabled: false });
    } finally {
      db.close();
    }
  });

  it("эффективный fast-режим доступен только на активной платной подписке профиля", () => {
    const db = openDb(":memory:");
    try {
      const env = { OLX_FAST_MODE: "1" };
      setFastModeEnabled(db, true);
      // Сырая настройка включена, но подписки нет.
      expect(isFastModeEffective(db, undefined, { env, now: NOW })).toBe(false);
      expect(getFastModeState(db, env, undefined, NOW)).toEqual({ enabled: false });

      // Подписка владельца (default) действует для владельца, но не для друга.
      activateSubscription(db, undefined, 30, { now: NOW - 1000 });
      expect(isFastModeEffective(db, undefined, { env, now: NOW })).toBe(true);
      expect(getFastModeState(db, env, undefined, NOW)).toEqual({ enabled: true });
      expect(isFastModeEffective(db, "202", { env, now: NOW })).toBe(false);
      expect(getFastModeState(db, env, "202", NOW)).toEqual({ enabled: false });

      // У друга своя подписка — fast-режим эффективен и у него.
      activateSubscription(db, "202", 30, { now: NOW - 1000 });
      expect(isFastModeEffective(db, "202", { env, now: NOW })).toBe(true);
      expect(getFastModeState(db, env, "202", NOW)).toEqual({ enabled: true });

      // После окончания подписки у друга fast-режим снова выключен, у владельца — работает.
      expireSubscriptionNow(db, "202", NOW + 1);
      expect(isFastModeEffective(db, "202", { env, now: NOW + 2 })).toBe(false);
      expect(getFastModeState(db, env, "202", NOW + 2)).toEqual({ enabled: false });
      expect(getFastModeState(db, env, undefined, NOW + 2)).toEqual({ enabled: true });

      // Выключенная сырая настройка не даёт fast-режим даже с подпиской.
      setFastModeEnabled(db, false);
      expect(isFastModeEffective(db, undefined, { env, now: NOW + 2 })).toBe(false);
      expect(getFastModeState(db, env, undefined, NOW + 2)).toEqual({ enabled: false });
    } finally {
      db.close();
    }
  });
});
