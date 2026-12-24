import type { Db } from "../db";
import {
  enqueueListingNotification,
  enqueuePriceDropNotification,
  type ListingNotificationSnapshot
} from "../services/notifications";
import { matchListing, type MatchableListing } from "./matcher";
import type { ParsedQuery } from "./normalize";

export interface WatchlistRow {
  id: number;
  user_id: string;
  query: string;
  parsed_json: string;
  active: number;
  created_at: number;
  matches_total: number;
  notify: number;
  min_discount_pct: number | null;
}

/**
 * Проверяет объявление по активным поискам и создаёт алерты.
 * Если передан opts.watchlistId — проверяется только этот поиск (точечная ретро-проверка).
 * opts.queue включает постановку в очередь Telegram; ретро-матчинг и seed её не включают,
 * чтобы создание поиска не спамило старыми лотами.
 */
export function matchAndAlert(
  db: Db,
  listing: MatchableListing & { id: string },
  createdAt: number = Date.now(),
  opts: { watchlistId?: number; queue?: boolean } = {}
): number[] {
  const rows = (
    opts.watchlistId != null
      ? db.prepare("SELECT * FROM watchlists WHERE active = 1 AND id = ?").all(opts.watchlistId)
      : db.prepare("SELECT * FROM watchlists WHERE active = 1").all()
  ) as unknown as WatchlistRow[];
  const hit: number[] = [];
  const hitsByUser = new Map<string, number[]>();
  for (const w of rows) {
    let parsed: ParsedQuery;
    try {
      parsed = JSON.parse(w.parsed_json) as ParsedQuery;
    } catch {
      continue;
    }
    if (!matchListing(parsed, listing)) continue;
    const res = db
      .prepare("INSERT OR IGNORE INTO alerts(listing_id, watchlist_id, created_at, channel) VALUES (?, ?, ?, 'in_app')")
      .run(listing.id, w.id, createdAt);
    if (Number(res.changes) > 0) {
      db.prepare("UPDATE watchlists SET matches_total = matches_total + 1 WHERE id = ?").run(w.id);
      hit.push(w.id);
      const ids = hitsByUser.get(w.user_id) ?? [];
      ids.push(w.id);
      hitsByUser.set(w.user_id, ids);
    }
  }

  if (opts.queue && hit.length > 0) {
    const row = db
      .prepare("SELECT id, title, price, city, discount_pct, verdict, score, url, source FROM listings WHERE id = ?")
      .get(listing.id) as
      | {
          id: string;
          title: string;
          price: number;
          city: string;
          discount_pct: number | null;
          verdict: string | null;
          score: number | null;
          url: string;
          source: string;
        }
      | undefined;
    if (!row) return hit;
    for (const [userId, ids] of hitsByUser) {
      try {
        enqueueListingNotification(
          db,
          {
            id: row.id,
            title: row.title,
            price: row.price,
            city: row.city,
            discountPct: row.discount_pct,
            verdict: row.verdict ?? "unknown",
            score: row.score,
            url: row.url,
            source: row.source
          },
          ids,
          createdAt,
          undefined,
          userId
        );
      } catch (err) {
        // Сбой очереди не должен отменять уже созданные in-app алерты и запись лота.
        console.warn(`[notifications] не удалось поставить лот ${listing.id} в очередь:`, err);
      }
    }
  }

  return hit;
}

/**
 * Ставит снижение цены в очередь Telegram пользователям, у которых есть
 * активный поиск с алертом на этот лот. Ошибки очереди не отменяют обновление лота.
 */
export function notifyPriceDrop(
  db: Db,
  listing: ListingNotificationSnapshot,
  oldPrice: number,
  now: number = Date.now()
): number {
  if (!(oldPrice > listing.price)) return 0;
  const rows = db
    .prepare(
      `SELECT w.id AS id, w.user_id AS user_id
       FROM alerts a JOIN watchlists w ON w.id = a.watchlist_id
       WHERE a.listing_id = ? AND w.active = 1`
    )
    .all(listing.id) as unknown as { id: number; user_id: string }[];
  if (rows.length === 0) return 0;
  const byUser = new Map<string, number[]>();
  for (const row of rows) {
    const ids = byUser.get(row.user_id) ?? [];
    ids.push(row.id);
    byUser.set(row.user_id, ids);
  }
  let queued = 0;
  for (const [userId, ids] of byUser) {
    try {
      if (enqueuePriceDropNotification(db, listing, oldPrice, ids, now, undefined, userId)) queued++;
    } catch (err) {
      // Сбой очереди не должен отменять запись новой цены и истории.
      console.warn(`[notifications] не удалось поставить снижение цены лота ${listing.id} в очередь:`, err);
    }
  }
  return queued;
}
