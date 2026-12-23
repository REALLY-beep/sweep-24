/** Сохранённые настройки панели ленты: город, сортировка и «По моим поискам». */

export type FeedSortKey = "caught" | "discount" | "score" | "price_asc" | "price_desc";

export interface FeedPreferences {
  city: string;
  sort: FeedSortKey;
  alerted: boolean;
}

const STORAGE_KEY = "sweep-24-feed-prefs";
const SORT_KEYS: readonly FeedSortKey[] = ["caught", "discount", "score", "price_asc", "price_desc"];

/** «По моим поискам» включено по умолчанию, пока пользователь сам не выключил его. */
export const DEFAULT_FEED_PREFERENCES: FeedPreferences = {
  city: "",
  sort: "caught",
  alerted: true
};

export function loadFeedPreferences(): FeedPreferences {
  if (typeof window === "undefined") return { ...DEFAULT_FEED_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_FEED_PREFERENCES };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULT_FEED_PREFERENCES };
    const data = parsed as Record<string, unknown>;
    const sort =
      typeof data.sort === "string" && (SORT_KEYS as readonly string[]).includes(data.sort)
        ? (data.sort as FeedSortKey)
        : DEFAULT_FEED_PREFERENCES.sort;
    return {
      city: typeof data.city === "string" ? data.city : DEFAULT_FEED_PREFERENCES.city,
      sort,
      alerted: typeof data.alerted === "boolean" ? data.alerted : DEFAULT_FEED_PREFERENCES.alerted
    };
  } catch {
    // localStorage может быть недоступен или повреждён — возвращаем значения по умолчанию
    return { ...DEFAULT_FEED_PREFERENCES };
  }
}

export function saveFeedPreferences(prefs: FeedPreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ city: prefs.city, sort: prefs.sort, alerted: prefs.alerted })
    );
  } catch {
    // ignore
  }
}
