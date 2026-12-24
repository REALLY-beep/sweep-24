import { describe, expect, it } from "vitest";
import { getMeta, openDb } from "../db";
import {
  FAST_MODE_META_KEY,
  envFastModeDefault,
  getFastModeState,
  isFastModeEnabled,
  setFastModeEnabled
} from "./fastMode";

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
      expect(getFastModeState(db, { OLX_FAST_MODE: "1" })).toEqual({ enabled: true });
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
      expect(getFastModeState(db, { OLX_FAST_MODE: "1" })).toEqual({ enabled: false });
    } finally {
      db.close();
    }
  });
});
