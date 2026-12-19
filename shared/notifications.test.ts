import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  isQuietHours,
  mergeNotificationSettings,
  nextQuietEnd,
  notificationPriority,
  parseNotificationSettings,
  passesDiscountThreshold
} from "./notifications";

describe("настройки уведомлений: валидация и правила", () => {
  it("дефолты: включено, мгновенно, дайджест 60 минут, тихие часы выключены", () => {
    const s = parseNotificationSettings(null);
    expect(s).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(s.enabled).toBe(true);
    expect(s.mode).toBe("instant");
    expect(s.digestMinutes).toBe(60);
    expect(s.quietHours).toEqual({ enabled: false, start: "23:00", end: "08:00" });
    expect(s.minDiscountPct).toBeNull();
    // Возвращённый объект не разделяет вложенный quietHours с константой
    s.quietHours.start = "01:00";
    expect(DEFAULT_NOTIFICATION_SETTINGS.quietHours.start).toBe("23:00");
  });

  it("применяет частичный патч и отклоняет мусор", () => {
    const base = parseNotificationSettings(null);
    const ok = mergeNotificationSettings(base, {
      mode: "digest",
      digestMinutes: 15,
      quietHours: { enabled: true, start: "22:30", end: "07:00" },
      minDiscountPct: -5
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.settings.mode).toBe("digest");
      expect(ok.settings.digestMinutes).toBe(15);
      expect(ok.settings.quietHours).toEqual({ enabled: true, start: "22:30", end: "07:00" });
      expect(ok.settings.minDiscountPct).toBe(-5);
      expect(ok.settings.enabled).toBe(true);
    }

    const badPatches: unknown[] = [
      null,
      [],
      "x",
      { unknown: 1 },
      { enabled: "yes" },
      { mode: "hourly" },
      { digestMinutes: 14 },
      { digestMinutes: 1441 },
      { digestMinutes: 60.5 },
      { digestMinutes: "60" },
      { minDiscountPct: -101 },
      { minDiscountPct: 101 },
      { minDiscountPct: Number.NaN },
      { quietHours: null },
      { quietHours: { enabled: 1 } },
      { quietHours: { start: "24:00" } },
      { quietHours: { end: "8:00" } },
      { quietHours: { start: "10:00", end: "10:00", enabled: true } }
    ];
    for (const patch of badPatches) {
      const res = mergeNotificationSettings(base, patch);
      expect(res.ok, JSON.stringify(patch)).toBe(false);
    }

    // Совпадающие start/end допустимы, пока тихие часы выключены
    const disabled = mergeNotificationSettings(base, { quietHours: { enabled: false, start: "10:00", end: "10:00" } });
    expect(disabled.ok).toBe(true);
  });

  it("повреждённый сохранённый JSON заменяется дефолтами", () => {
    expect(parseNotificationSettings({ enabled: false, mode: "digest" })).toMatchObject({
      enabled: false,
      mode: "digest",
      digestMinutes: 60
    });
    expect(parseNotificationSettings({ mode: "nope" })).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(parseNotificationSettings("garbage")).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
  });

  it("тихие часы через полночь и внутри дня", () => {
    const night = { enabled: true, start: "23:00", end: "08:00" };
    const at = (h: number, m: number) => new Date(2026, 0, 10, h, m, 0, 0).getTime();
    expect(isQuietHours(night, at(23, 0))).toBe(true);
    expect(isQuietHours(night, at(2, 30))).toBe(true);
    expect(isQuietHours(night, at(7, 59))).toBe(true);
    expect(isQuietHours(night, at(8, 0))).toBe(false);
    expect(isQuietHours(night, at(15, 0))).toBe(false);
    expect(isQuietHours(night, at(22, 59))).toBe(false);

    const day = { enabled: true, start: "13:00", end: "15:00" };
    expect(isQuietHours(day, at(12, 59))).toBe(false);
    expect(isQuietHours(day, at(13, 0))).toBe(true);
    expect(isQuietHours(day, at(14, 59))).toBe(true);
    expect(isQuietHours(day, at(15, 0))).toBe(false);

    expect(isQuietHours({ ...night, enabled: false }, at(2, 0))).toBe(false);
  });

  it("nextQuietEnd возвращает ближайшее окончание тихих часов", () => {
    const night = { enabled: true, start: "23:00", end: "08:00" };
    const late = new Date(2026, 0, 10, 23, 30, 0, 0).getTime();
    const end = nextQuietEnd(night, late);
    const d = new Date(end);
    expect(d.getDate()).toBe(11);
    expect(d.getHours()).toBe(8);
    expect(d.getMinutes()).toBe(0);
    const morning = new Date(2026, 0, 10, 6, 0, 0, 0).getTime();
    expect(new Date(nextQuietEnd(night, morning)).getHours()).toBe(8);
    expect(nextQuietEnd(night, new Date(2026, 0, 10, 12, 0).getTime())).toBe(new Date(2026, 0, 10, 12, 0).getTime());
    expect(nextQuietEnd({ ...night, enabled: false }, late)).toBe(late);
  });

  it("порог скидки: подозрительные обходят порог, null-скидка не проходит", () => {
    expect(passesDiscountThreshold(5, null, "deal")).toBe(true);
    expect(passesDiscountThreshold(null, null, "unknown")).toBe(true);
    expect(passesDiscountThreshold(15, 10, "deal")).toBe(true);
    expect(passesDiscountThreshold(10, 10, "fair")).toBe(true);
    expect(passesDiscountThreshold(9.9, 10, "deal")).toBe(false);
    expect(passesDiscountThreshold(null, 10, "deal")).toBe(false);
    expect(passesDiscountThreshold(-5, 10, "suspicious")).toBe(true);
    expect(passesDiscountThreshold(null, 10, "suspicious")).toBe(true);
    expect(passesDiscountThreshold(0, 0, "fair")).toBe(true);
  });

  it("приоритеты: риск и сильная скидка — 1, заметная — 2, остальное — 3", () => {
    expect(notificationPriority({ verdict: "suspicious", discountPct: -50, score: 0 })).toBe(1);
    expect(notificationPriority({ verdict: "deal", discountPct: 20, score: 50 })).toBe(1);
    expect(notificationPriority({ verdict: "deal", discountPct: 5, score: 80 })).toBe(1);
    expect(notificationPriority({ verdict: "deal", discountPct: 10, score: 79 })).toBe(2);
    expect(notificationPriority({ verdict: "deal", discountPct: 19.9, score: 79 })).toBe(2);
    expect(notificationPriority({ verdict: "fair", discountPct: 9.9, score: 79 })).toBe(3);
    expect(notificationPriority({ verdict: "unknown", discountPct: null, score: null })).toBe(3);
  });
});
