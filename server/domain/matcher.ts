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

/** Токены для проверки ключевых слов: «playstation5» → playstation + 5, но «16gb» остаётся ёмкостью. */
function keywordTokens(text: string): string[] {
  const base = words(text);
  const out = new Set<string>(base);
  for (const tok of base) {
    const m = /^([a-zа-я]+)(\d+)$/.exec(tok);
    if (m && tok.length > 2) {
      out.add(m[1]);
      out.add(m[2]);
    }
  }
  return [...out];
}

/** Есть ли в тексте объявления указанная ёмкость: «16 ГБ», «16GB», «16ГБ», «1 ТБ» → 1024 и т. п. */
function hasStorageNumber(text: string, wanted: number): boolean {
  const s = norm(text);
  const re = /(\d{1,4})\s*(тб|tb|гиг[а-я]*|гб|gb|г|g)(?![a-zа-я0-9])/gi;
  let m: RegExpExecArray | null;
  let sawExplicitCapacity = false;
  while ((m = re.exec(s))) {
    sawExplicitCapacity = true;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const value = /^(?:тб|tb)/i.test(m[2]) ? n * 1024 : n;
    if (value === wanted) return true;
  }
  // Голое число как запасной вариант — только если в тексте вообще нет ёмкостей с единицей,
  // иначе «Vivobook 16 512GB» ложно совпал бы с поиском «16 ГБ» по номеру модели.
  if (sawExplicitCapacity) return false;
  return words(s).some((tok) => /^\d+$/.test(tok) && Number(tok) === wanted);
}

function keywordPresent(keyword: string, haystackNorm: string, haystackTokens: string[]): boolean {
  const kw = norm(keyword);
  if (/^\d+$/.test(kw)) return haystackTokens.includes(kw);
  // Слитное «playstation5» / «vivobook16»: буквенная часть и число проверяются обе,
  // иначе «PlayStation 4» проходил бы по общему префиксу.
  const glued = /^([a-zа-я]+)(\d+)$/.exec(kw);
  if (glued) {
    if (!haystackTokens.includes(glued[2])) return false;
    return keywordPresent(glued[1], haystackNorm, haystackTokens);
  }
  if (kw.length >= 4) {
    const stem = kw.slice(0, Math.max(3, kw.length - 2));
    if (haystackNorm.includes(stem)) return true;
  }
  return haystackTokens.some((t) => fuzzyTokenEquals(t, kw));
}

function normalizePlayStation(text: string): string {
  return text.replace(
    /(^|[^a-zа-я0-9])(?:play\s*station|ps|пс|плейсте[й]?ш[еи]?н)\s*[- ]?\s*([45])(?=$|[^0-9])/gi,
    "$1playstation $2"
  );
}

/** Проверяет, попадает ли объявление под сохранённый поиск */
export function matchListing(filter: ParsedQuery, listing: MatchableListing): boolean {
  if (filter.models.length > 0 && (!listing.modelKey || !filter.models.includes(listing.modelKey))) {
    return false;
  }
  if (filter.storageGb != null) {
    if (listing.storageGb != null) {
      if (listing.storageGb !== filter.storageGb) return false;
    } else if (listing.modelKey == null) {
      // У обычных (не телефонных) объявлений память не хранится — проверяем ёмкость в тексте.
      if (!hasStorageNumber(`${listing.title} ${listing.description}`, filter.storageGb)) return false;
    } else {
      return false;
    }
  }
  if (filter.priceMax != null && listing.price > filter.priceMax) return false;
  if (filter.priceMin != null && listing.price < filter.priceMin) return false;
  if (filter.city && listing.city !== filter.city) return false;

  if (filter.excludeDamaged) {
    if (listing.condition === "damaged") return false;
    if (hasDamageText(`${listing.title} ${listing.description}`)) return false;
  }

  if (filter.keywords.length > 0) {
    const hay = normalizePlayStation(norm(`${listing.title} ${listing.description} ${listing.modelName ?? ""}`));
    const query = normalizePlayStation(filter.keywords.join(" "));
    const consoleModel = query.match(/(?:^| )playstation [45](?= |$)/)?.[0].trim();
    if (consoleModel && !hay.includes(consoleModel)) return false;
    const toks = keywordTokens(hay);
    for (const kw of query.split(" ")) {
      if (!keywordPresent(kw, hay, toks)) return false;
    }
  }
  return true;
}
