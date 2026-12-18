import type { ParsedQuery } from "./normalize";
import { hasDamageText } from "./normalize";
import { fuzzyTokenEquals, norm, words } from "./text";

export interface MatchableListing {
  modelKey: string | null;
  modelName: string | null;
  storageGb: number | null;
  price: number;
  city: string;
  title: string;
  description: string;
  condition: string;
}

function keywordPresent(keyword: string, haystackNorm: string, haystackTokens: string[]): boolean {
  const kw = norm(keyword);
  if (kw.length >= 4) {
    const stem = kw.slice(0, Math.max(3, kw.length - 2));
    if (haystackNorm.includes(stem)) return true;
  }
  return haystackTokens.some((t) => fuzzyTokenEquals(t, kw));
}

/** Проверяет, попадает ли объявление под сохранённый поиск */
export function matchListing(filter: ParsedQuery, listing: MatchableListing): boolean {
  if (filter.models.length > 0 && (!listing.modelKey || !filter.models.includes(listing.modelKey))) {
    return false;
  }
  if (filter.storageGb != null) {
    if (listing.storageGb == null || listing.storageGb !== filter.storageGb) return false;
  }
  if (filter.priceMax != null && listing.price > filter.priceMax) return false;
  if (filter.priceMin != null && listing.price < filter.priceMin) return false;
  if (filter.city && listing.city !== filter.city) return false;

  if (filter.excludeDamaged) {
    if (listing.condition === "damaged") return false;
    if (hasDamageText(`${listing.title} ${listing.description}`)) return false;
  }

  if (filter.keywords.length > 0) {
    const hay = norm(`${listing.title} ${listing.description} ${listing.modelName ?? ""}`);
    const toks = words(hay);
    for (const kw of filter.keywords) {
      if (!keywordPresent(kw, hay, toks)) return false;
    }
  }
  return true;
}
