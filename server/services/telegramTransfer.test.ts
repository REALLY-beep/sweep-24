import { describe, expect, it } from "vitest";
import { openDb } from "../db";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../shared/notifications";
import { getNotificationSettings } from "./notifications";
import { importTelegramTransfer, validateTelegramTransfer } from "./telegramTransfer";

function transferFile(settings: Record<string, unknown>) {
  return {
    format: "sweep-transfer",
    version: 1,
    exportedAt: 1,
    mode: "olx",
    watchlists: [{ query: "iphone 13", name: null, active: true, notify: true, minDiscountPct: null }],
    notificationSettings: settings,
    listingStates: []
  };
}

describe("telegramTransfer: совместимость с выбором города", () => {
  it("принимает старый экспорт без city и читает его как «все города»", () => {
    const legacy: Record<string, unknown> = {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      quietHours: { ...DEFAULT_NOTIFICATION_SETTINGS.quietHours },
      filter: "deals"
    };
    delete legacy.city;
    const raw = transferFile(legacy);
    const checked = validateTelegramTransfer(raw, "olx");
    expect(checked.notificationSettings.city).toBeNull();
    expect(checked.notificationSettings.filter).toBe("deals");

    const db = openDb(":memory:");
    try {
      const report = importTelegramTransfer(db, raw, "olx", 123);
      expect(report.watchlistsAdded).toBe(1);
      const saved = getNotificationSettings(db);
      expect(saved.city).toBeNull();
      expect(saved.filter).toBe("deals");
    } finally {
      db.close();
    }
  });

  it("нормализует город по справочнику и отклоняет неизвестный город", () => {
    const raw = transferFile({ ...DEFAULT_NOTIFICATION_SETTINGS, city: "Алма-Ата" });
    expect(validateTelegramTransfer(raw, "olx").notificationSettings.city).toBe("Алматы");

    const bad = transferFile({ ...DEFAULT_NOTIFICATION_SETTINGS, city: "Неизвестный город" });
    expect(() => validateTelegramTransfer(bad, "olx")).toThrow();
  });
});
