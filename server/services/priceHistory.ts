/**
 * Применение новой цены существующего лота: пересчёт оценки, запись истории
 * и (при снижении и включённой очереди) алерты пользователям с активными поисками.
 */
import type { PriceHistoryKind } from "../../shared/types";
import type { Db, ListingRow } from "../db";
import {
  getComps,
  recordListingPriceChange,
  updateListingValuation,
  withTransaction
} from "../db";
import { notifyPriceDrop } from "../domain/alerts";
import { buildValuation, type Valuation } from "../domain/valuation";
import { COMPS_RETRO_MS } from "./queries";

export interface ApplyListingPriceOptions {
  /** Ставить ли снижение цены в очередь Telegram. */
  queue?: boolean;
}

/**
 * Обновляет цену лота, если она изменилась: пересчитывает рыночную оценку
 * по актуальным компам, пишет историю и шлёт price-drop при снижении.
 * Возвращает вид изменения или null, если цена не изменилась/невалидна.
 */
export function applyListingPrice(
  db: Db,
  row: ListingRow,
  newPrice: number,
  observedAt: number,
  opts: ApplyListingPriceOptions = {}
): PriceHistoryKind | null {
  if (!Number.isFinite(newPrice) || newPrice <= 0 || newPrice === row.price) return null;
  const oldPrice = row.price;
  const kind: PriceHistoryKind = newPrice < oldPrice ? "drop" : "rise";
  const generic = row.model_key?.startsWith("g:") ?? false;
  const comps = row.model_key
    ? getComps(db, row.model_key, row.id, observedAt - COMPS_RETRO_MS, row.source === "demo" ? "demo" : "olx")
    : [];
  let valuation: Valuation | null = null;
  try {
    valuation = buildValuation(
      {
        modelKey: row.model_key,
        generic,
        storageGb: row.storage_gb,
        price: newPrice,
        city: row.city,
        condition: row.condition,
        title: row.title,
        description: row.description,
        hasPhoto: Boolean(row.has_photo),
        sellerNew: Boolean(row.seller_new),
        sellerRating: row.seller_rating,
        sellerListings: row.seller_listings,
        latencyMs: row.latency_ms
      },
      comps
    );
  } catch (err) {
    console.warn(`[price-history] не удалось пересчитать оценку лота ${row.id}:`, err);
  }

  withTransaction(db, () => {
    if (valuation) {
      updateListingValuation(db, row.id, newPrice, valuation);
    } else {
      db.prepare("UPDATE listings SET price = ? WHERE id = ?").run(newPrice, row.id);
    }
    recordListingPriceChange(db, row.id, oldPrice, newPrice, observedAt);
    if (kind === "drop" && opts.queue) {
      notifyPriceDrop(
        db,
        {
          id: row.id,
          title: row.title,
          price: newPrice,
          city: row.city,
          discountPct: valuation ? valuation.discountPct : row.discount_pct,
          verdict: valuation ? valuation.verdict : row.verdict ?? "unknown",
          score: valuation ? valuation.score : row.score,
          url: row.url,
          source: row.source
        },
        oldPrice,
        observedAt
      );
    }
  });
  return kind;
}
