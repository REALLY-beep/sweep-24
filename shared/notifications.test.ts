import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  isQuietHours,
  mergeNotificationSettings,
  nextQuietEnd,
  notificationPriority,
  parseNotificationSettings,
  passesCity,
  passesDiscountThreshold,
  passesNotificationFilter,
  passesPriceRange
} from "./notifications";

describe("настройки уведомлений: валидация и правила", () => {
  it("дефолты: включено, мгновенно, дайджест 60 минут, тихие часы выключены", () => {
    const s = parseNotificationSettings(null);
    expect(s).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
    expect(s.enabled).toBe(true);
    expect(s.mode).toBe("instant");
    expect(s.digestMinutes).toBe(60);
    expect(s.quietHours).toEqual({ enabled: false, start: "23:00", end: "08:00" });
    expect(s.filter).toBe("all");
    expect(s.minPrice).toBeNull();
    expect(s.maxPrice).toBeNull();
    expect(s.minDiscountPct).toBeNull();
    expect(s.city).toBeNull();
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
      filter: "deals",
      minPrice: 50_000,
      maxPrice: 200_000,
      minDiscountPct: -5
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.settings.mode).toBe("digest");
      expect(ok.settings.digestMinutes).toBe(15);
      expect(ok.settings.quietHours).toEqual({ enabled: true, start: "22:30", end: "07:00" });
      expect(ok.settings.filter).toBe("deals");
      expect(ok.settings.minPrice).toBe(50_000);
      expect(ok.settings.maxPrice).toBe(200_000);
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
      { filter: "cheap" },
      { filter: 1 },
      { minPrice: -1 },
      { minPrice: "100" },
      { minPrice: 1.5 },
      { minPrice: 1_000_000_000_001 },
      { maxPrice: Number.NaN },
      { maxPrice: Infinity },
      { minPrice: 200_000, maxPrice: 100_000 },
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

  it("старые настройки без city читаются как «все города», а город принимает только справочник", () => {
    const legacy = parseNotificationSettings({
      enabled: false,
      mode: "digest",
      digestMinutes: 30,
      quietHours: { enabled: false, start: "23:00", end: "08:00" },
      filter: "deals",
      minPrice: null,
      maxPrice: null,
      minDiscountPct: null
    });
    expect(legacy.city).toBeNull();
    expect(legacy.enabled).toBe(false);

    const base = parseNotificationSettings(null);
    const almaty = mergeNotificationSettings(base, { city: "Алматы" });
    expect(almaty.ok).toBe(true);
    if (almaty.ok) expect(almaty.settings.city).toBe("Алматы");

    const lower = mergeNotificationSettings(base, { city: "алматы" });
    expect(lower.ok).toBe(true);
    if (lower.ok) expect(lower.settings.city).toBe("Алматы");

    const alias = mergeNotificationSettings(base, { city: "Алма-Ата" });
    expect(alias.ok).toBe(true);
    if (alias.ok) expect(alias.settings.city).toBe("Алматы");

    const slug = mergeNotificationSettings(base, { city: "ust-kamenogorsk" });
    expect(slug.ok).toBe(true);
    if (slug.ok) expect(slug.settings.city).toBe("Усть-Каменогорск");

    const reset = mergeNotificationSettings(almaty.ok ? almaty.settings : base, { city: null });
    expect(reset.ok).toBe(true);
    if (reset.ok) expect(reset.settings.city).toBeNull();

    for (const bad of ["", "   ", "Неизвестный город", 42, {}, true]) {
      const res = mergeNotificationSettings(base, { city: bad });
      expect(res.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("passesCity сравнивает с учётом алиасов и пропускает все города при null", () => {
    expect(passesCity("Алматы", null)).toBe(true);
    expect(passesCity("Астана", null)).toBe(true);
    expect(passesCity(null, null)).toBe(true);
    expect(passesCity("Алматы", "")).toBe(true);

    expect(passesCity("Алматы", "Алматы")).toBe(true);
    expect(passesCity("Алма-Ата", "Алматы")).toBe(true);
    expect(passesCity("Алматы", "алматы")).toBe(true);
    expect(passesCity("Астана", "Алматы")).toBe(false);
    expect(passesCity("", "Алматы")).toBe(false);
    expect(passesCity(null, "Алматы")).toBe(false);
    expect(passesCity("Казахстан", "Алматы")).toBe(false);
    expect(passesCity("Казахстан", null)).toBe(true);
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

  it("фильтр уведомлений: все или только выгодные (и предупреждения «проверь»)", () => {
    expect(passesNotificationFilter("fair", "all")).toBe(true);
    expect(passesNotificationFilter("unknown", null)).toBe(true);
    expect(passesNotificationFilter("deal", "deals")).toBe(true);
    expect(passesNotificationFilter("suspicious", "deals")).toBe(true);
    expect(passesNotificationFilter("fair", "deals")).toBe(false);
    expect(passesNotificationFilter("overpriced", "deals")).toBe(false);
    expect(passesNotificationFilter("unknown", "deals")).toBe(false);
    expect(passesNotificationFilter(null, "deals")).toBe(false);
  });

  it("диапазон цены включительно, null — без границы", () => {
    expect(passesPriceRange(100, null, null)).toBe(true);
    expect(passesPriceRange(100, 100, 100)).toBe(true);
    expect(passesPriceRange(99, 100, null)).toBe(false);
    expect(passesPriceRange(101, null, 100)).toBe(false);
    expect(passesPriceRange(0, 0, 0)).toBe(true);
    expect(passesPriceRange(150_000, 50_000, 200_000)).toBe(true);
    expect(passesPriceRange(200_001, 50_000, 200_000)).toBe(false);
  });

  it("цены можно сбросить в null и задать только одну границу", () => {
    const withRange = mergeNotificationSettings(parseNotificationSettings(null), { minPrice: 5000, maxPrice: 10000 });
    expect(withRange.ok).toBe(true);
    if (!withRange.ok) return;
    const resetMin = mergeNotificationSettings(withRange.settings, { minPrice: null });
    expect(resetMin.ok).toBe(true);
    if (resetMin.ok) {
      expect(resetMin.settings.minPrice).toBeNull();
      expect(resetMin.settings.maxPrice).toBe(10000);
    }
    const resetMax = mergeNotificationSettings(withRange.settings, { maxPrice: null, minPrice: 50_000 });
    expect(resetMax.ok).toBe(true);
    if (resetMax.ok) {
      expect(resetMax.settings.minPrice).toBe(50_000);
      expect(resetMax.settings.maxPrice).toBeNull();
    }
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
