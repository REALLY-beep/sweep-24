import type { Db } from "../db";
import { matchListing, type MatchableListing } from "./matcher";
import type { ParsedQuery } from "./normalize";

export interface WatchlistRow {
  id: number;
  query: string;
  parsed_json: string;
  active: number;
  created_at: number;
  matches_total: number;
}

/**
 * Проверяет объявление по активным поискам и создаёт алерты.
 * Если передан opts.watchlistId — проверяется только этот поиск (точечная ретро-проверка).
 */
export function matchAndAlert(
  db: Db,
  listing: MatchableListing & { id: string },
  createdAt: number = Date.now(),
  opts: { watchlistId?: number } = {}
): number[] {
  const rows = (
    opts.watchlistId != null
      ? db.prepare("SELECT * FROM watchlists WHERE active = 1 AND id = ?").all(opts.watchlistId)
      : db.prepare("SELECT * FROM watchlists WHERE active = 1").all()
  ) as unknown as WatchlistRow[];
  const hit: number[] = [];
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
    }
  }
  return hit;
}
