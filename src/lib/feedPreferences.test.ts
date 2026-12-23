import { afterEach, describe, expect, it, vi } from "vitest";
import { loadFeedPreferences, saveFeedPreferences } from "./feedPreferences";

function withStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    }
  };
  vi.stubGlobal("window", { localStorage });
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("настройки панели ленты", () => {
  it("по умолчанию «По моим поискам» включено, все города и свежая сортировка", () => {
    withStorage();
    expect(loadFeedPreferences()).toEqual({ city: "", sort: "caught", alerted: true });
  });

  it("запоминает город, сортировку и положение «По моим поискам»", () => {
    const store = withStorage();
    saveFeedPreferences({ city: "Алматы", sort: "discount", alerted: false });
    expect(store.size).toBe(1);
    expect(loadFeedPreferences()).toEqual({ city: "Алматы", sort: "discount", alerted: false });
  });

  it("игнорирует повреждённые данные и неизвестную сортировку", () => {
    withStorage({ "sweep-24-feed-prefs": "{не json" });
    expect(loadFeedPreferences()).toEqual({ city: "", sort: "caught", alerted: true });

    withStorage({
      "sweep-24-feed-prefs": JSON.stringify({ city: 42, sort: "unknown", alerted: "no" })
    });
    expect(loadFeedPreferences()).toEqual({ city: "", sort: "caught", alerted: true });

    withStorage({
      "sweep-24-feed-prefs": JSON.stringify({ city: "Шымкент", sort: "price_asc", alerted: false })
    });
    expect(loadFeedPreferences()).toEqual({ city: "Шымкент", sort: "price_asc", alerted: false });
  });
});
