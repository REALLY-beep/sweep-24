import {
  ALL_MODIFIER_TOKENS,
  BRAND_FAMILIES,
  CITIES,
  MODELS,
  MODIFIER_GROUPS,
  modelBrandFamilyId,
  modelByKey,
  type PhoneModel
} from "./ontology";
import { expandTokens, fuzzyTokenEquals, hasAnySynonym, norm, words } from "./text";

/** Небольшой LRU-кэш для чистых функций разбора: телефон перепарсивает те же тексты. */
function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (!cache.has(key) && cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.delete(key);
  cache.set(key, value);
}

export type TokenKind =
  | "model"
  | "storage"
  | "price"
  | "city"
  | "exclude"
  | "keyword"
  | "unrecognized";

export interface ParsedToken {
  kind: TokenKind;
  label: string;
  value: string;
}

export interface ParsedQuery {
  raw: string;
  models: string[];
  modelNames: string[];
  storageGb: number | null;
  priceMin: number | null;
  priceMax: number | null;
  city: string | null;
  excludeDamaged: boolean;
  keywords: string[];
  tokens: ParsedToken[];
  summary: string;
  meaningful: boolean;
}

const STOPWORDS = new Set([
  "до", "от", "за", "в", "во", "на", "с", "со", "и", "или", "а", "но", "не", "без",
  "для", "по", "к", "ко", "у", "о", "об", "около", "примерно", "город", "городе",
  "города", "любой", "любом", "все", "всех", "тг", "тенге", "тыс", "тысяч", "бюджет",
  "цена", "цене", "ценой", "дешевле", "дороже", "пожалуйста", "нужен", "нужна",
  "куплю", "ищу", "рассмотрю", "варианты", "вариант", "можно", "только", "самый",
  "самая", "самое", "недорого", "шт", "гб", "gb", "г", "k", "к", "в", "не", "битый",
  "или", "также", "еще", "ещё", "хочу", "найти", "потолок", "максимум", "минимум",
  "2g", "3g", "4g", "5g", "lte"
]);

const DAMAGE_EXCLUDE_PATTERNS = [
  "не битый", "не битая", "не битое", "не бит", "не крашеный", "не крашенная",
  "не крашен", "не крашеная", "без дефектов", "без сколов", "без трещин",
  "не сломан", "не сломана", "целый", "целая", "исправный", "исправен", "рабочий"
];

/**
 * Корни слов-дефектов для отрицаний («не битый», «без сколов и трещин», «сколов нет»).
 * Токенные шаблоны, а не подстроки: «сколько» и «несколько» не должны считаться дефектом.
 */
const NEGATION_ROOT_RES: RegExp[] = [
  /^(?:раз|по)?бит(?:ый|ая|ое|ые|ого|ому|ым|ом|ую|ой|а|о|ы|у)?$/,
  /^краш(?:еный|еная|еное|еные|ен|ена|ено|ены)?$/,
  /^дефект[а-я]{0,4}$/,
  /^скол(?:ы|ов|а|у|е|ом|ах|ам|ами|ой)?$/,
  /^трещин[а-я]{0,3}$/,
  /^царап[а-я]{0,4}$/,
  /^сломан[а-я]{0,3}$/,
  /^пятн[оаыуе][а-я]{0,3}$/,
  /^залит[а-я]{0,3}$/,
  /^утоплен[а-я]{0,3}$/,
  /^выгорел[а-я]{0,3}$/,
  /^(?:пере)?клеен[а-я]{0,3}$/,
  /^вскры[а-я]{0,4}$/,
  /^потерт[а-я]{0,3}$/
];

/** Слова, которые сами по себе сообщают о дефекте (без отрицания перед ними). */
const DAMAGE_TOKEN_RES: RegExp[] = [
  /^бит(?:ый|ая|ое|ые|ого|ому|ым|ом|ую|ой)$/,
  /^разбит[а-я]{0,3}$/,
  /^трещин[а-я]{0,3}$/,
  /^скол(?:ы|ов|а|у|е|ом|ах|ам|ами|ой)?$/,
  /^дефект[а-я]{0,4}$/,
  /^сломан[а-я]{0,3}$/,
  /^запчаст[а-я]{0,3}$/,
  /^пятн[оаыуе][а-я]{0,3}$/,
  /^выгорел[а-я]{0,3}$/,
  /^утоплен[а-я]{0,3}$/,
  /^залит[а-я]{0,3}$/,
  /^(?:пере)?клеен[а-я]{0,3}$/
];

const NEGATION_CONJUNCTIONS = new Set(["и", "или", "ни"]);

function isNegationRoot(token: string): boolean {
  return NEGATION_ROOT_RES.some((re) => re.test(token));
}

const DAMAGE_TEXT_CACHE = new Map<string, boolean>();
const DAMAGE_TEXT_CACHE_LIMIT = 1024;
const DAMAGE_TEXT_CACHE_MAX_LENGTH = 4096;

function computeDamageText(normalized: string): boolean {
  const tokens = normalized.match(/[a-zа-я0-9]+/g);
  if (!tokens || tokens.length === 0) return false;
  const dead = new Array<boolean>(tokens.length).fill(false);

  // 1. Префиксное отрицание: «не битый», «без дефектов, царапин», «без сколов и трещин»
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "не" && tokens[i] !== "без") continue;
    const first = i + 1;
    if (first >= tokens.length || tokens[first] === "не" || tokens[first] === "без") continue;
    if (!isNegationRoot(tokens[first])) continue;
    dead[i] = true;
    dead[first] = true;
    let j = first + 1;
    while (j + 1 < tokens.length) {
      if (!NEGATION_CONJUNCTIONS.has(tokens[j]) || tokens[j + 1] === "не" || tokens[j + 1] === "без") break;
      if (!isNegationRoot(tokens[j + 1])) break;
      dead[j] = true;
      dead[j + 1] = true;
      j += 2;
    }
    i = j - 1;
  }

  // 2. Постфиксное отрицание: «сколов и трещин нет», «царапин нет»
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "нет" || dead[i]) continue;
    const chain: number[] = [];
    const conjunctions: number[] = [];
    let j = i - 1;
    if (j >= 0 && !dead[j] && isNegationRoot(tokens[j])) {
      chain.push(j);
      j--;
      while (
        j >= 1 &&
        !dead[j] &&
        NEGATION_CONJUNCTIONS.has(tokens[j]) &&
        !dead[j - 1] &&
        isNegationRoot(tokens[j - 1])
      ) {
        conjunctions.push(j);
        chain.push(j - 1);
        j -= 2;
      }
    }
    if (chain.length > 0) {
      dead[i] = true;
      for (const idx of chain) dead[idx] = true;
      for (const idx of conjunctions) dead[idx] = true;
    }
  }

  const kept = tokens.filter((_, idx) => !dead[idx]);
  const keptText = kept.join(" ");
  if (/(?:^| )не работает(?: |$)/.test(keptText)) return true;
  if (/(?:^| )не включается(?: |$)/.test(keptText)) return true;
  if (/(?:^| )не читает(?: |$)/.test(keptText)) return true;
  return kept.some((tok) => DAMAGE_TOKEN_RES.some((re) => re.test(tok)));
}

/**
 * Ищет упоминание дефектов с учётом отрицаний. Работает по токенам за линейное время:
 * «не битый», «без сколов и трещин», «сколов и трещин нет» — не дефект;
 * «сколько стоит» и «несколько царапин» — тоже не дефект.
 */
export function hasDamageText(text: string): boolean {
  const normalized = norm(text);
  // Очень длинные строки не кэшируем, чтобы не раздувать память на слабом устройстве.
  const cacheable = normalized.length <= DAMAGE_TEXT_CACHE_MAX_LENGTH;
  if (cacheable) {
    const cached = lruGet(DAMAGE_TEXT_CACHE, normalized);
    if (cached !== undefined) return cached;
  }
  const result = computeDamageText(normalized);
  if (cacheable) lruSet(DAMAGE_TEXT_CACHE, normalized, result, DAMAGE_TEXT_CACHE_LIMIT);
  return result;
}

const NUM_GROUPED_RE = "\\d{1,3}(?:[ \\u00a0]\\d{3})+";
const NUM_PLAIN_RE = "\\d+";

function parseMoney(numStr: string, unit: string | undefined): number | null {
  const cleaned = numStr.replace(/[\s\u00a0]+/g, "").replace(",", ".");
  const value = Number.parseFloat(cleaned);
  if (!Number.isFinite(value) || value <= 0) return null;
  const u = (unit ?? "").toLowerCase();
  if (u.startsWith("к") || u.startsWith("k") || u.startsWith("тыс")) return Math.round(value * 1000);
  if (u === "тг" || u.startsWith("тенге") || u === "₸") return Math.round(value);
  // «до 250» без единицы измерения трактуем как тысячи
  if (value >= 50 && value <= 1000) return Math.round(value * 1000);
  return Math.round(value);
}

interface PriceResult {
  min: number | null;
  max: number | null;
  rest: string;
}

interface ModelSpan {
  start: number;
  end: number;
}

/** Числовые обозначения найденных моделей («8», «13», «s24», «8a»). */
function modelDigitTokens(models: PhoneModel[]): Set<string> {
  const out = new Set<string>();
  for (const m of models) {
    for (const syn of [...m.required.flat(), ...m.brandGroup]) {
      const t = norm(syn);
      if (/\d/.test(t)) out.add(t);
    }
  }
  return out;
}

interface TextToken {
  raw: string;
  norm: string;
  start: number;
  end: number;
}

function textTokens(text: string): TextToken[] {
  const out: TextToken[] = [];
  const re = /[a-zа-яё0-9]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out.push({
      raw: m[0],
      norm: m[0].toLowerCase().replace(/ё/g, "е"),
      start: m.index,
      end: m.index + m[0].length
    });
  }
  return out;
}

/** Обозначение ёмкости («8gb», «256гб», «1tb», «5g») — не слитное написание модели. */
const CAPACITY_TOKEN_RE = /^\d+(?:gb|гб|g|г|tb|тб|гиг[а-я]*)$/i;

/** Позиции частицы модели внутри токена: «8» → [0,1], «iphone13» → [6,8]; ёмкости не считаются. */
function digitPartSpans(tok: TextToken, digitToken: string): ModelSpan[] {
  if (tok.norm === digitToken) return [{ start: tok.start, end: tok.end }];
  if (!/[a-zа-я]/.test(tok.norm) || !/\d/.test(tok.norm) || CAPACITY_TOKEN_RE.test(tok.raw)) return [];
  const spans: ModelSpan[] = [];
  let offset = 0;
  for (const part of tok.raw.match(/[a-zа-яё]+|\d+/gi) ?? []) {
    const lower = part.toLowerCase().replace(/ё/g, "е");
    if (/\d/.test(lower) && lower === digitToken) {
      spans.push({ start: tok.start + offset, end: tok.start + offset + part.length });
    }
    offset += part.length;
  }
  return spans;
}

/**
 * Позиции числовых обозначений распознанных моделей в тексте («pixel 8», «iphone 13»,
 * «samsung s24», «iphone13»), чтобы номер модели не поглощался ценой или парой «ОЗУ/память».
 * Для каждой модели берётся первое упоминание рядом с брендом, а не все одинаковые числа:
 * в «Pixel 8 8gb/128gb» моделью является только первая восьмёрка.
 */
function modelNumberSpans(text: string, models: PhoneModel[] = detectModels(text)): ModelSpan[] {
  if (models.length === 0) return [];
  const tokens = textTokens(text);
  if (tokens.length === 0) return [];
  const spans: ModelSpan[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    const brandWords = new Set<string>();
    for (const syn of model.brandGroup) for (const w of words(syn)) brandWords.add(w);
    const brandIdx: number[] = [];
    tokens.forEach((t, i) => {
      if (brandWords.has(t.norm)) brandIdx.push(i);
    });
    const digits = modelDigitTokens([model]);
    for (const d of digits) {
      const candidates: { spans: ModelSpan[]; idx: number }[] = [];
      tokens.forEach((t, idx) => {
        for (const sp of digitPartSpans(t, d)) candidates.push({ spans: [sp], idx });
      });
      if (candidates.length === 0) continue;
      // Предпочитаем упоминание сразу после бренда («pixel 8», «samsung galaxy s24», «redmi note 13»).
      let chosen = candidates[0];
      for (const b of brandIdx) {
        const near = candidates.find((c) => c.idx > b && c.idx <= b + 3);
        if (near) {
          chosen = near;
          break;
        }
      }
      for (const sp of chosen.spans) {
        const sig = `${sp.start}:${sp.end}`;
        if (!seen.has(sig)) {
          seen.add(sig);
          spans.push(sp);
        }
      }
    }
  }
  return spans;
}

function startsInsideSpan(index: number, spans: ModelSpan[]): boolean {
  return spans.some((s) => index >= s.start && index < s.end);
}

function extractPrice(input: string): PriceResult {
  let rest = input;
  let min: number | null = null;
  let max: number | null = null;
  const unit = "(к|k|тыс[а-я]*\\.?|тг|тенге|₸)?";
  const afterUnit = "(?![a-zа-я0-9])";
  const modelSpans = modelNumberSpans(input);

  // Диапазон «200-250к», «200 000 - 250 000 тг».
  // Группировка по три цифры допускается, когда обе стороны записаны с пробелами,
  // а смешанная запись («200 000-250000 тг») — только с явной валютой/единицей:
  // иначе «iphone 13 200-250к» или «iphone 13 200 000-250000» поглотили бы номер модели.
  const groupedRangeRe = new RegExp(
    `(?<!\\d)(${NUM_GROUPED_RE})\\s*-\\s*(${NUM_GROUPED_RE})\\s*${unit}${afterUnit}`,
    "i"
  );
  const plainRangeRe = new RegExp(`(?<!\\d)(${NUM_PLAIN_RE})\\s*-\\s*(${NUM_PLAIN_RE})\\s*${unit}${afterUnit}`, "i");
  const explicitUnit = "(к|k|тыс[а-я]*\\.?|тг|тенге|₸)";
  const groupedPlainRe = new RegExp(
    `(?<!\\d)(${NUM_GROUPED_RE})\\s*-\\s*(${NUM_PLAIN_RE})\\s*${explicitUnit}${afterUnit}`,
    "i"
  );
  const plainGroupedRe = new RegExp(
    `(?<!\\d)(${NUM_PLAIN_RE})\\s*-\\s*(${NUM_GROUPED_RE})\\s*${explicitUnit}${afterUnit}`,
    "i"
  );
  const rangeMin = 1_000;
  const rangeMax = 50_000_000;
  // Верхняя граница диапазона не может превышать нижнюю более чем в 20 раз:
  // отсекает склейку номера модели с ценой («13 200 000-250000 тг» → 200 000–250 000 тг).
  const rangeMaxRatio = 20;
  const tryRange = (re: RegExp): RegExpMatchArray | null => {
    // Перебираем все вхождения: «iphone 15 pro max 256 300 000 - 400 000 тг» не должен
    // склеивать память 256 с диапазоном 300 000–400 000 в одно число.
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const g = new RegExp(re.source, flags);
    let m: RegExpExecArray | null;
    while ((m = g.exec(rest))) {
      const rawA = m[1].replace(/[\s\u00a0]+/g, "");
      const rawB = m[2].replace(/[\s\u00a0]+/g, "");
      const a = parseMoney(m[1], m[3]);
      const b = parseMoney(m[2], m[3]);
      const explicit = Boolean(m[3]);
      const lo = a != null && b != null ? Math.min(a, b) : null;
      const hi = a != null && b != null ? Math.max(a, b) : null;
      const plausible =
        !startsInsideSpan(m.index ?? 0, modelSpans) &&
        (explicit || Number(rawA) >= 10000 || Number(rawB) >= 10000) &&
        lo != null &&
        hi != null &&
        lo >= rangeMin &&
        hi <= rangeMax &&
        hi <= lo * rangeMaxRatio;
      if (plausible) return m;
      // Пробуем начать со следующей позиции внутри отклонённого совпадения
      g.lastIndex = (m.index ?? 0) + 1;
    }
    return null;
  };
  const rangeMatch =
    tryRange(groupedRangeRe) ?? tryRange(groupedPlainRe) ?? tryRange(plainGroupedRe) ?? tryRange(plainRangeRe);
  if (rangeMatch && rangeMatch.index != null) {
    const a = parseMoney(rangeMatch[1], rangeMatch[3]);
    const b = parseMoney(rangeMatch[2], rangeMatch[3]);
    if (a && b) {
      min = Math.min(a, b);
      max = Math.max(a, b);
      rest = `${rest.slice(0, rangeMatch.index)} ${rest.slice(rangeMatch.index + rangeMatch[0].length)}`;
    }
  }

  if (max == null) {
    const maxRe = new RegExp(`(?:до|дешевле|бюджет|не дороже|потолок|<=|≤)\\s*(\\d[\\d\\s.,]*)\\s*${unit}`, "i");
    const m = rest.match(maxRe);
    if (m) {
      const v = parseMoney(m[1], m[2]);
      if (v) {
        max = v;
        rest = rest.replace(m[0], " ");
      }
    }
  }

  if (min == null) {
    const minRe = new RegExp(`(?:от|дороже|>=|≥)\\s*(\\d[\\d\\s.,]*)\\s*${unit}`, "i");
    const m = rest.match(minRe);
    if (m) {
      const v = parseMoney(m[1], m[2]);
      if (v) {
        min = v;
        rest = rest.replace(m[0], " ");
      }
    }
  }

  return { min, max, rest };
}

/** Реалистичные объёмы накопителя: отсекает «5G» → 5 ГБ, «8 ГБ ОЗУ» → 8 ГБ памяти и прочие ложные срабатывания. */
export const STORAGE_VALUES = new Set([16, 32, 64, 128, 256, 512, 1024, 2048]);
/** Реалистичные объёмы ОЗУ смартфонов для пар вида «8/128», «6гб/128», «8+256». */
export const RAM_VALUES = new Set([2, 3, 4, 6, 8, 12, 16, 24]);

export interface RamStoragePair {
  ram: number;
  storage: number;
  index: number;
  raw: string;
}

function parseCapacityValue(numStr: string, unit: string | undefined): number | null {
  const value = Number(numStr);
  if (!Number.isFinite(value) || value <= 0) return null;
  return /^(?:тб|tb|тер[а-я]*)$/i.test(unit ?? "") ? value * 1024 : value;
}

const RAM_STORAGE_PAIRS_CACHE = new Map<string, RamStoragePair[]>();
const RAM_STORAGE_PAIRS_CACHE_LIMIT = 1024;

/**
 * Ищет пары «ОЗУ/память»: «8gb/128gb», «8/128», «8+256», «6гб/128».
 * Возвращает все валидные пары с позицией и исходным выражением, чтобы его можно было вырезать целиком.
 */
export function findRamStoragePairs(text: string): RamStoragePair[] {
  const key = String(text ?? "");
  const cached = RAM_STORAGE_PAIRS_CACHE.get(key);
  if (cached) {
    RAM_STORAGE_PAIRS_CACHE.delete(key);
    RAM_STORAGE_PAIRS_CACHE.set(key, cached);
    return cached;
  }
  const s = key.replace(/\u00a0/g, " ");
  const spans = modelNumberSpans(s);
  // Перед ОЗУ не должно быть буквы/цифры: «Samsung S24+ 256GB» — это модель и память,
  // а не пара 24/256; номер модели («iPhone 16/256») дополнительно исключается по spans.
  const re = /(?<![a-zа-яё0-9])(\d{1,2})\s*(?:гб|gb)?\s*[/+]\s*(\d{1,4})\s*(тб|tb|гиг[а-я]*|гб|gb|г|g)?(?![a-zа-я0-9])/gi;
  const out: RamStoragePair[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const ram = Number(m[1]);
    const storage = parseCapacityValue(m[2], m[3]);
    if (
      !startsInsideSpan(m.index, spans) &&
      RAM_VALUES.has(ram) &&
      storage != null &&
      STORAGE_VALUES.has(storage)
    ) {
      out.push({ ram, storage, index: m.index, raw: m[0] });
    } else {
      // Пробуем начать со следующей позиции, чтобы не пропустить валидную пару внутри отклонённой
      re.lastIndex = m.index + 1;
    }
  }
  if (RAM_STORAGE_PAIRS_CACHE.size >= RAM_STORAGE_PAIRS_CACHE_LIMIT) {
    const first = RAM_STORAGE_PAIRS_CACHE.keys().next().value;
    if (first !== undefined) RAM_STORAGE_PAIRS_CACHE.delete(first);
  }
  RAM_STORAGE_PAIRS_CACHE.set(key, out);
  return out;
}

/** Явная метка ОЗУ рядом с ёмкостью: «16 ГБ ОЗУ», «16GB RAM», «ОЗУ 16 ГБ», «оперативная память 16 ГБ». */
const RAM_LABEL_AFTER_RE = /^[\s:=-]*(?:(?:озу|ram)(?![a-zа-яё])|оперативн[а-я]*)/i;
const RAM_LABEL_BEFORE_RE = /(?<![a-zа-яё])(?:(?:озу|ram)(?![a-zа-яё])|оперативн[а-я]*(?:\s+памят[а-я]*)?)\s*[:=]?\s*$/i;
const CAPACITY_BEFORE_LABEL_RE = /\d+\s*(?:гб|gb|г|g|тб|tb|гиг[а-я]*)\s*$/i;

function isRamLabelled(text: string, start: number, end: number): boolean {
  const after = text.slice(end, Math.min(text.length, end + 24));
  if (RAM_LABEL_AFTER_RE.test(after)) return true;
  const before = text.slice(Math.max(0, start - 40), start);
  const m = RAM_LABEL_BEFORE_RE.exec(before);
  if (!m) return false;
  // «16 ГБ ОЗУ 256 ГБ»: «ОЗУ» относится к предыдущей ёмкости, а не к следующей за ней.
  return !CAPACITY_BEFORE_LABEL_RE.test(before.slice(0, m.index));
}

/**
 * Извлекает память накопителя и вырезает её из строки.
 * Сначала ищутся пары «ОЗУ/память» (второе число — накопитель), затем одиночные
 * ёмкости с единицей («256 ГБ», «128gb», «1 ТБ», «256 гиг») и в конце голые числа 64…1024.
 * Ёмкости с явной меткой ОЗУ («16 ГБ ОЗУ») накопителем не считаются.
 */
export function extractStorage(input: string): { storage: number | null; rest: string } {
  let rest = input;
  const spans = modelNumberSpans(rest);
  const pair = findRamStoragePairs(rest)[0];
  if (pair) {
    rest = `${rest.slice(0, pair.index)} ${rest.slice(pair.index + pair.raw.length)}`;
    return { storage: pair.storage, rest };
  }
  const unitRe = /(?<!\d)(\d{1,4})\s*(тб|tb|гиг[а-я]*|гб|gb|г|g)(?![a-zа-я0-9])/gi;
  let m: RegExpExecArray | null;
  while ((m = unitRe.exec(rest))) {
    const v = parseCapacityValue(m[1], m[2]);
    if (v == null || !STORAGE_VALUES.has(v)) continue;
    if (startsInsideSpan(m.index, spans) || isRamLabelled(rest, m.index, m.index + m[0].length)) continue;
    rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
    return { storage: v, rest };
  }
  // Голое число памяти: 64 / 128 / 256 / 512 / 1024
  const tokens = words(rest);
  for (const t of tokens) {
    const v = Number(t);
    if ([64, 128, 256, 512, 1024].includes(v)) {
      rest = rest.replace(new RegExp(`(^|\\s)${t}(?=\\s|$)`), " ");
      return { storage: v, rest };
    }
  }
  return { storage: null, rest };
}

const STORAGE_FROM_TEXT_CACHE = new Map<string, number | null>();
const STORAGE_FROM_TEXT_CACHE_LIMIT = 1024;

/** Ищет память накопителя в произвольном тексте (общая логика для запросов и адаптера OLX). */
export function extractStorageFromText(text: string): number | null {
  const key = String(text ?? "");
  const cached = lruGet(STORAGE_FROM_TEXT_CACHE, key);
  if (cached !== undefined) return cached;
  const storage = extractStorage(key).storage;
  lruSet(STORAGE_FROM_TEXT_CACHE, key, storage, STORAGE_FROM_TEXT_CACHE_LIMIT);
  return storage;
}

/** Ищет объём ОЗУ в паре «ОЗУ/память», если память накопителя совпадает (или ещё не известна). */
export function extractRamFromText(text: string, storageGb: number | null): number | null {
  for (const pair of findRamStoragePairs(String(text ?? ""))) {
    if (storageGb == null || pair.storage === storageGb) return pair.ram;
  }
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type WordPattern = { city: string; re: RegExp };

/** Городские алиасы и фразы-исключения компилируются один раз, а не на каждый parseQuery. */
const CITY_PATTERNS: WordPattern[] = (() => {
  const pairs: { city: string; alias: string }[] = [];
  for (const c of CITIES) for (const a of c.aliases) pairs.push({ city: c.name, alias: norm(a) });
  pairs.sort((a, b) => b.alias.length - a.alias.length);
  return pairs.map(({ city, alias }) => ({
    city,
    re: new RegExp(`(^|[\\s,;(])${escapeRegExp(alias)}(?=$|[\\s,;).!?])`, "i")
  }));
})();

const DAMAGE_EXCLUDE_RES: RegExp[] = [...DAMAGE_EXCLUDE_PATTERNS]
  .sort((a, b) => b.length - a.length)
  .map((phrase) => new RegExp(`(^|[\\s,;(])${escapeRegExp(phrase)}(?=$|[\\s,;).!?])`, "i"));

function extractCity(input: string): { city: string | null; rest: string } {
  let rest = input;
  for (const { city, re } of CITY_PATTERNS) {
    if (re.test(rest)) {
      rest = rest.replace(re, " ");
      return { city, rest };
    }
  }
  return { city: null, rest };
}

function extractExclude(input: string): { exclude: boolean; rest: string } {
  let rest = input;
  let exclude = false;
  for (const re of DAMAGE_EXCLUDE_RES) {
    if (re.test(rest)) {
      exclude = true;
      rest = rest.replace(re, " ");
    }
  }
  return { exclude, rest };
}

const MODEL_REQUIRED_FLAT_CACHE = new Map<PhoneModel, string[]>();
const MODEL_FAMILY_CACHE = new Map<PhoneModel, string>();

function modelRequiredFlat(model: PhoneModel): string[] {
  let flat = MODEL_REQUIRED_FLAT_CACHE.get(model);
  if (!flat) {
    flat = model.required.flat();
    MODEL_REQUIRED_FLAT_CACHE.set(model, flat);
  }
  return flat;
}

function modelFamily(model: PhoneModel): string {
  let family = MODEL_FAMILY_CACHE.get(model);
  if (family === undefined) {
    family = modelBrandFamilyId(model);
    MODEL_FAMILY_CACHE.set(model, family);
  }
  return family;
}

function groupBelongsToModel(group: readonly string[], model: PhoneModel): boolean {
  const modelTokens = modelRequiredFlat(model);
  return group.some((syn) => modelTokens.includes(syn));
}

/**
 * Слова других товарных категорий: если они есть в запросе, «голое» число
 * (например, «16» в «ноутбук ASUS Vivobook 16») не должно трактоваться как iPhone.
 */
const NON_PHONE_CONTEXT_TOKENS = new Set([
  "ноутбук", "ноутбуки", "ноут", "нетбук", "macbook", "макбук", "imac", "моноблок",
  "компьютер", "комп", "пк", "системник", "планшет", "ipad", "айпад",
  "приставка", "консоль", "playstation", "плейстейшен", "xbox", "телевизор", "телек",
  "монитор", "клавиатура", "мышь", "мышка", "наушники", "колонка", "камера", "фотоаппарат",
  "объектив", "роутер", "принтер", "сканер", "часы", "смарт-часы", "watch", "iwatch",
  "airpods", "tv", "homepod", "ipod", "пылесос", "холодильник", "стиральная", "диван", "стол", "кресло",
  "mac", "macmini", "macstudio", "macpro",
  "asus", "vivobook", "zenbook", "lenovo", "ideapad", "thinkpad", "acer", "aspire",
  "dell", "hp", "msi", "toshiba", "pavilion", "envy", "legion", "nitro", "rog"
]);

/** Явные обозначения iPhone: общие алиасы Apple (apple/эпл) не спасают модель при не-телефонном контексте. */
const EXPLICIT_IPHONE_BRAND_SYNONYMS = ["iphone", "айфон", "ифон", "аифон"];

const DETECT_MODELS_CACHE = new Map<string, PhoneModel[]>();
const DETECT_MODELS_CACHE_LIMIT = 512;

function detectModels(text: string): PhoneModel[] {
  const cached = DETECT_MODELS_CACHE.get(text);
  if (cached) {
    DETECT_MODELS_CACHE.delete(text);
    DETECT_MODELS_CACHE.set(text, cached);
    return cached;
  }
  const result = detectModelsUncached(text);
  if (DETECT_MODELS_CACHE.size >= DETECT_MODELS_CACHE_LIMIT) {
    const first = DETECT_MODELS_CACHE.keys().next().value;
    if (first !== undefined) DETECT_MODELS_CACHE.delete(first);
  }
  DETECT_MODELS_CACHE.set(text, result);
  return result;
}

function detectModelsUncached(text: string): PhoneModel[] {
  const tokens = expandTokens(text);
  // Активные модификаторы запроса: pro / max / ultra / plus / mini
  const activeModifiers = MODIFIER_GROUPS.filter((group) => hasAnySynonym(tokens, group));
  // Семейства брендов, явно упомянутые в тексте
  const presentFamilyIds = BRAND_FAMILIES.filter((fam) =>
    fam.groups.some((group) => hasAnySynonym(tokens, group))
  ).map((fam) => fam.id);
  const nonPhoneContext = tokens.some((t) => NON_PHONE_CONTEXT_TOKENS.has(t));
  // Вычисляем один раз на текст, а не для каждой из ~70 моделей.
  const explicitIphoneBrand = tokens.some((t) =>
    EXPLICIT_IPHONE_BRAND_SYNONYMS.some((s) => fuzzyTokenEquals(t, s))
  );

  const matched: { model: PhoneModel; specificity: number }[] = [];
  for (const model of MODELS) {
    let requiredOk = true;
    for (const group of model.required) {
      if (!hasAnySynonym(tokens, group)) {
        requiredOk = false;
        break;
      }
    }
    if (!requiredOk) continue;
    const ownBrand = hasAnySynonym(tokens, model.brandGroup);
    const family = modelFamily(model);
    let otherFamilyPresent = false;
    for (const id of presentFamilyIds) {
      if (id !== family) {
        otherFamilyPresent = true;
        break;
      }
    }
    // Бренд обязателен для всех, кроме iPhone; iPhone можно не указывать,
    // только если в тексте не упомянут другой бренд или другая товарная категория
    // (иначе «ноутбук ASUS Vivobook 16» ложно становится iPhone 16).
    // «Apple MacBook/iPad 13» тоже не iPhone: при не-телефонном контексте
    // общий алиас Apple не заменяет явное слово iPhone/айфон.
    const brandOk =
      model.brandOptional === true && nonPhoneContext
        ? explicitIphoneBrand
        : ownBrand || (model.brandOptional === true && !otherFamilyPresent && !nonPhoneContext);
    if (!brandOk) continue;
    // В запросе не должно быть модификаторов, которых нет у модели
    const extraModifier = activeModifiers.some((group) => !groupBelongsToModel(group, model));
    if (extraModifier) continue;
    matched.push({ model, specificity: model.required.length });
  }
  if (matched.length === 0) return [];
  const maxSpec = Math.max(...matched.map((m) => m.specificity));
  return matched.filter((m) => m.specificity === maxSpec).map((m) => m.model);
}

function extractKeywords(rest: string, models: PhoneModel[]): string[] {
  const modelTokens = new Set<string>();
  for (const m of models) {
    for (const syn of [...m.brandGroup, ...m.required.flat()]) {
      for (const w of words(syn)) modelTokens.add(w);
    }
  }
  for (const mod of ALL_MODIFIER_TOKENS) for (const w of words(mod)) modelTokens.add(w);

  const modelTokenList = [...modelTokens];
  const out: string[] = [];
  for (const tok of words(rest)) {
    const numeric = /^\d+$/.test(tok);
    if (tok.length <= 1 && !numeric) continue;
    if (STOPWORDS.has(tok)) continue;
    if (modelTokens.has(tok)) continue;
    if (modelTokenList.some((mt) => fuzzyTokenEquals(tok, mt))) continue;
    // Слитные написания модели («iphone13pro», «poco x6» → «pocox6pro»): все части — токены модели
    if (/[a-zа-я]/.test(tok) && /\d/.test(tok)) {
      const parts = tok.match(/[a-zа-я]+|\d+/g) ?? [];
      if (
        parts.length > 1 &&
        parts.every(
          (p) =>
            modelTokens.has(p) ||
            STOPWORDS.has(p) ||
            p.length <= 1 ||
            modelTokenList.some((mt) => fuzzyTokenEquals(p, mt))
        )
      ) {
        continue;
      }
    }
    if (out.includes(tok)) continue;
    out.push(tok);
  }
  return out;
}

export function formatTenge(n: number): string {
  return `${Math.round(n).toLocaleString("ru-RU").replace(/\u00a0/g, " ")} ₸`;
}

const PARSED_QUERY_CACHE = new Map<string, ParsedQuery>();
const PARSED_QUERY_CACHE_LIMIT = 256;

function cloneParsedQuery(parsed: ParsedQuery): ParsedQuery {
  return {
    ...parsed,
    models: [...parsed.models],
    modelNames: [...parsed.modelNames],
    keywords: [...parsed.keywords],
    tokens: parsed.tokens.map((t) => ({ ...t }))
  };
}

export function parseQuery(raw: string): ParsedQuery {
  const original = String(raw ?? "").trim();
  const cached = lruGet(PARSED_QUERY_CACHE, original);
  if (cached) return cloneParsedQuery(cached);
  let s = norm(original);
  // Сленговые сокращения «пм» / «pm» = Pro Max
  s = s.replace(/(^|\s)(пм|pm)(?=\s|$)/g, " pro max ").replace(/\s+/g, " ").trim();

  const price = extractPrice(s);
  s = price.rest;
  const storage = extractStorage(s);
  s = storage.rest;
  const city = extractCity(s);
  s = city.rest;
  const exclude = extractExclude(s);
  s = exclude.rest;

  const foundModels = detectModels(norm(original).replace(/(^|\s)(пм|pm)(?=\s|$)/g, " pro max "));
  const keywords = extractKeywords(s, foundModels);

  const tokens: ParsedToken[] = [];
  for (const m of foundModels) tokens.push({ kind: "model", label: "Модель", value: m.name });
  if (storage.storage != null) tokens.push({ kind: "storage", label: "Память", value: `${storage.storage} ГБ` });
  if (price.max != null || price.min != null) {
    let value = "";
    if (price.min != null && price.max != null) value = `${formatTenge(price.min)} – ${formatTenge(price.max)}`;
    else if (price.max != null) value = `до ${formatTenge(price.max)}`;
    else if (price.min != null) value = `от ${formatTenge(price.min)}`;
    tokens.push({ kind: "price", label: "Бюджет", value });
  }
  if (city.city) tokens.push({ kind: "city", label: "Город", value: city.city });
  if (exclude.exclude) tokens.push({ kind: "exclude", label: "Состояние", value: "без дефектов" });
  for (const kw of keywords) tokens.push({ kind: "keyword", label: "Слово", value: kw });

  const meaningful = foundModels.length > 0 || storage.storage != null || keywords.length > 0;
  if (!meaningful) {
    tokens.push({ kind: "unrecognized", label: "Запрос", value: original || "пусто" });
  }

  const parts: string[] = [];
  for (const m of foundModels) parts.push(m.name);
  if (storage.storage != null) parts.push(`${storage.storage} ГБ`);
  if (price.max != null && price.min != null) parts.push(`${formatTenge(price.min)}–${formatTenge(price.max)}`);
  else if (price.max != null) parts.push(`до ${formatTenge(price.max)}`);
  else if (price.min != null) parts.push(`от ${formatTenge(price.min)}`);
  if (city.city) parts.push(city.city);
  if (exclude.exclude) parts.push("без дефектов");
  if (keywords.length) parts.push(keywords.join(", "));

  const result: ParsedQuery = {
    raw: original,
    models: foundModels.map((m) => m.key),
    modelNames: foundModels.map((m) => m.name),
    storageGb: storage.storage,
    priceMin: price.min,
    priceMax: price.max,
    city: city.city,
    excludeDamaged: exclude.exclude,
    keywords,
    tokens,
    summary: parts.join(" · ") || "Не распознано",
    meaningful
  };
  lruSet(PARSED_QUERY_CACHE, original, cloneParsedQuery(result), PARSED_QUERY_CACHE_LIMIT);
  return result;
}

/** Извлечение атрибутов из сырого объявления (для боевого адаптера OLX) */
export interface ExtractedAttributes {
  modelKey: string | null;
  modelName: string | null;
  storageGb: number | null;
  condition: "like_new" | "good" | "used" | "damaged";
  isDamaged: boolean;
}

const EXTRACTED_ATTRIBUTES_CACHE = new Map<string, ExtractedAttributes>();
const EXTRACTED_ATTRIBUTES_CACHE_LIMIT = 1024;

export function extractAttributes(title: string, description = ""): ExtractedAttributes {
  const text = norm(`${title} ${description}`);
  const cached = lruGet(EXTRACTED_ATTRIBUTES_CACHE, text);
  if (cached) return { ...cached };
  const models = detectModels(text);
  const model = models[0] ?? null;
  const stor = extractStorage(text).storage;
  const damaged = hasDamageText(text);
  let condition: ExtractedAttributes["condition"] = "good";
  if (damaged) condition = "damaged";
  else if (/(как нов|идеальн|новый|запечатан|запакован|не использовал)/.test(text)) condition = "like_new";
  else if (/(б\/у|(^|\s)бу(?=\s|,|\.|$)|пользовал|потертост|царапин|акб \d{2}%|износ)/.test(text)) condition = "used";
  // Память не выдумываем: если её нет в тексте, оставляем null (оценка возьмёт ближайший приор)
  const storage = stor ?? null;
  const result: ExtractedAttributes = {
    modelKey: model?.key ?? null,
    modelName: model?.name ?? null,
    storageGb: storage,
    condition,
    isDamaged: damaged
  };
  lruSet(EXTRACTED_ATTRIBUTES_CACHE, text, result, EXTRACTED_ATTRIBUTES_CACHE_LIMIT);
  return { ...result };
}

export { modelByKey };
