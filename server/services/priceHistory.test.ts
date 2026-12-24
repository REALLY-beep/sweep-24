import { afterEach, describe, expect, it } from "vitest";
import {
  getListingPriceHistory,
  getListingRow,
  insertListing,
  openDb,
  recordListingPriceChange,
  type Db
} from "../db";
import { buildValuation } from "../domain/valuation";
import { seededRnd } from "../domain/demo";
import { seedDemo } from "../domain/seed";
import { applyListingPrice } from "./priceHistory";

const NOW = 1_800_000_000_000;

function addLot(
  db: Db,
  opts: { id?: string; price?: number; caughtAt?: number; modelKey?: string } = {}
): string {
  const id = opts.id ?? "hist-1";
  const price = opts.price ?? 200_000;
  const modelKey = opts.modelKey ?? "iphone-13";
  const title = modelKey === "iphone-13" ? "iPhone 13 128GB" : "Ноутбук ASUS Vivobook 16";
  const valuation = buildValuation(
    {
      modelKey,
      generic: modelKey.startsWith("g:"),
      storageGb: modelKey.startsWith("g:") ? null : 128,
      price,
      city: "Алматы",
      condition: "good",
      title,
      description: "Состояние хорошее, без дефектов",
      hasPhoto: true,
      sellerNew: false,
      sellerRating: 4.8,
      sellerListings: 4,
      latencyMs: 5000
    },
    []
  );
  insertListing(db, {
    id,
    source: "olx",
    externalId: id,
    url: `https://www.olx.kz/d/obyavlenie/${id}.html`,
    title,
    description: "Состояние хорошее, без дефектов",
    price,
    city: "Алматы",
    modelKey,
    modelName: modelKey === "iphone-13" ? "iPhone 13" : "ASUS VivoBook 16",
    brand: modelKey === "iphone-13" ? "Apple" : null,
    storageGb: modelKey.startsWith("g:") ? null : 128,
    ramGb: null,
    condition: "good",
    sellerName: "Продавец",
    sellerRating: 4.8,
    sellerListings: 4,
    sellerNew: false,
    hasPhoto: true,
    postedAt: (opts.caughtAt ?? NOW) - 5000,
    caughtAt: opts.caughtAt ?? NOW,
    latencyMs: 5000,
    valuation
  });
  return id;
}

function history(db: Db, id: string) {
  return getListingPriceHistory(db, id).map((h) => ({
    price: h.price,
    oldPrice: h.old_price,
    observedAt: h.observed_at,
    kind: h.kind
  }));
}

describe("история цен", () => {
  let db: Db | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  it("insertListing пишет начальный замер, а удаление лота и seedDemo чистят историю", () => {
    db = openDb(":memory:");
    addLot(db, { id: "p-1", price: 200_000, caughtAt: NOW - 5000 });
    expect(history(db, "p-1")).toEqual([
      { price: 200_000, oldPrice: null, observedAt: NOW - 5000, kind: "initial" }
    ]);

    db.prepare("DELETE FROM listings WHERE id = ?").run("p-1");
    expect(history(db, "p-1")).toEqual([]);

    seedDemo(db, NOW, seededRnd(7));
    const listings = Number((db.prepare("SELECT COUNT(*) AS n FROM listings").get() as { n: number }).n);
    const historyCount = Number(
      (db.prepare("SELECT COUNT(*) AS n FROM listing_price_history").get() as { n: number }).n
    );
    const orphans = Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM listing_price_history h WHERE NOT EXISTS (SELECT 1 FROM listings l WHERE l.id = h.listing_id)"
          )
          .get() as { n: number }
      ).n
    );
    expect(listings).toBeGreaterThan(0);
    expect(historyCount).toBe(listings);
    expect(orphans).toBe(0);
  });

  it("applyListingPrice записывает снижение и рост, пересчитывает оценку и игнорирует повторы", () => {
    db = openDb(":memory:");
    const id = addLot(db, { id: "p-2", price: 200_000, modelKey: "iphone-13", caughtAt: NOW - 10_000 });
    const before = getListingRow(db, id)!;
    const beforeValuation = JSON.parse(before.valuation_json) as { discountPct: number | null };

    // Снижение: цена и история обновляются, оценка пересчитывается под новую цену.
    expect(applyListingPrice(db, before, 150_000, NOW, { queue: false })).toBe("drop");
    const afterDrop = getListingRow(db, id)!;
    expect(afterDrop.price).toBe(150_000);
    const afterValuation = JSON.parse(afterDrop.valuation_json) as { discountPct: number | null };
    expect(afterValuation.discountPct).not.toBe(beforeValuation.discountPct);
    expect(afterValuation.discountPct).not.toBeNull();
    expect(afterDrop.discount_pct).toBe(afterValuation.discountPct);
    expect(history(db, id)).toEqual([
      { price: 150_000, oldPrice: 200_000, observedAt: NOW, kind: "drop" },
      { price: 200_000, oldPrice: null, observedAt: NOW - 10_000, kind: "initial" }
    ]);

    // Та же цена или невалидная цена — не пишем ни историю, ни изменение лота.
    expect(applyListingPrice(db, afterDrop, 150_000, NOW + 500, { queue: false })).toBeNull();
    for (const bad of [0, -100, Number.NaN]) {
      expect(applyListingPrice(db, afterDrop, bad, NOW + 500, { queue: false })).toBeNull();
    }
    expect(history(db, id)).toHaveLength(2);

    // Рост — отдельная запись kind='rise'.
    expect(applyListingPrice(db, afterDrop, 180_000, NOW + 1000, { queue: false })).toBe("rise");
    expect(getListingRow(db, id)!.price).toBe(180_000);
    expect(history(db, id)[0]).toEqual({
      price: 180_000,
      oldPrice: 150_000,
      observedAt: NOW + 1000,
      kind: "rise"
    });
    // Новые замеры первыми, limit ограничивает выборку.
    expect(history(db, id)).toHaveLength(3);
    expect(history(db, id).map((h) => h.kind)).toEqual(["rise", "drop", "initial"]);
    expect(getListingPriceHistory(db, id, 2)).toHaveLength(2);
    expect(getListingPriceHistory(db, id, 2)[0].kind).toBe("rise");
    expect(getListingPriceHistory(db, id, 1)).toHaveLength(1);
  });

  it("applyListingPrice работает для generic-лота и не падает без модели", () => {
    db = openDb(":memory:");
    const genericId = addLot(db, { id: "p-3", price: 250_000, modelKey: "g:asus-vivobook-16" });
    const generic = getListingRow(db, genericId)!;
    expect(applyListingPrice(db, generic, 230_000, NOW + 100, { queue: false })).toBe("drop");
    const updated = getListingRow(db, genericId)!;
    expect(updated.price).toBe(230_000);
    expect(updated.model_key).toBe("g:asus-vivobook-16");
    expect(updated.verdict).toBeTruthy();
    expect(history(db, genericId)[0].kind).toBe("drop");

    // Без model_key оценка не строится, но цена и история всё равно фиксируются.
    db.prepare("UPDATE listings SET model_key = NULL WHERE id = ?").run(genericId);
    const noModel = getListingRow(db, genericId)!;
    expect(applyListingPrice(db, noModel, 220_000, NOW + 200, { queue: false })).toBe("drop");
    expect(getListingRow(db, genericId)!.price).toBe(220_000);
    expect(history(db, genericId)[0]).toEqual({
      price: 220_000,
      oldPrice: 230_000,
      observedAt: NOW + 200,
      kind: "drop"
    });
  });

  it("recordListingPriceChange игнорирует неизменную и невалидную цену", () => {
    db = openDb(":memory:");
    addLot(db, { id: "p-4", price: 100_000 });
    expect(recordListingPriceChange(db, "p-4", 100_000, 100_000, NOW)).toBeNull();
    expect(recordListingPriceChange(db, "p-4", 100_000, 0, NOW)).toBeNull();
    expect(recordListingPriceChange(db, "p-4", 100_000, Number.NaN, NOW)).toBeNull();
    expect(history(db, "p-4")).toHaveLength(1);
    expect(recordListingPriceChange(db, "p-4", 100_000, 90_000, NOW + 1)).toBe("drop");
    expect(recordListingPriceChange(db, "p-4", 90_000, 95_000, NOW + 2)).toBe("rise");
    expect(history(db, "p-4").map((h) => h.kind)).toEqual(["rise", "drop", "initial"]);
  });
});
